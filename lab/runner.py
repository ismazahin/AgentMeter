"""Phase 2 lab runner: one lab run in, four artifacts out.

A run captures the lab bridge while normal traffic runs the whole time and the chosen attacks
run one after another in their own time windows. It writes, under lab/out/runs/<lab_run_id>/:

    capture.pcap        every packet on the lab bridge
    nginx_access.json   the Nginx JSON access log lines from the run
    eve.json            the Suricata events from the run
    manifest.json       the ground truth: hosts, windows (real start and end), capture facts,
                        laptop CPU load, packet drops, tool versions and per-window counts

All times in the manifest come from the Docker VM's clock, the same clock that stamps the
packets, the Nginx log and the Suricata events, so labels line up with flows exactly.

The pure parts (planning, pcap reading, counting, slicing) have no Docker dependency and are
tested in tests/test_lab_runner.py. The Docker parts reuse the helpers in labctl.py.
"""
from __future__ import annotations

import hashlib
import ipaddress
import json
import re
import secrets
import shlex
import socket
import struct
import subprocess
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Iterable, Iterator

LAB = Path(__file__).resolve().parent
SCENARIOS = LAB / "scenarios.yaml"
OUT = LAB / "out"
RUNS = OUT / "runs"
STOP_FILE = OUT / "STOP"
LAB_VERSION = "1"
MANIFEST_VERSION = 1
CLASSES = {"Benign", "Port Scan", "Brute Force", "HTTP Flood", "Slow DoS", "Web Attack"}
SERVICES = {"benign", "attacker"}
LAB_SUBNET = ipaddress.ip_network("10.77.0.0/24")
GENERATOR_PATTERN = "[n]map|[h]ydra|[s]qlmap|[s]lowloris|[f]lood.py"  # [x] keeps pkill off itself
WINDOW_GRACE_S = 5.0  # a window's packets may trail its end by this much (FIN, RST, retries)
OK_EXIT_CODES = {0, 124}  # 124: `timeout` ended a tool at the end of its window, as planned


class PlanError(ValueError):
    """A lab run that cannot be scheduled with the fixed scenario limits."""


class ScenarioError(ValueError):
    """scenarios.yaml breaks one of the lab's rules."""


# ------------------------------------------------------------------ scenarios

def load_scenarios(path: Path = SCENARIOS) -> dict:
    try:
        import yaml
    except ImportError as exc:  # pragma: no cover - PyYAML is in requirements.txt
        raise SystemExit("PyYAML is needed: pip install pyyaml") from exc
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    validate_scenarios(data)
    return data


def _in_lab(ip: str) -> bool:
    try:
        return ipaddress.ip_address(ip) in LAB_SUBNET
    except ValueError:
        return False


def validate_scenarios(d: dict) -> None:
    hosts = d.get("hosts") or {}
    if set(hosts) != {"nginx", "juice", "ssh", "benign", "attacker"}:
        raise ScenarioError("hosts must name nginx, juice, ssh, benign and attacker")
    if not all(_in_lab(ip) for ip in hosts.values()):
        raise ScenarioError("every host must be inside 10.77.0.0/24")
    s = d.get("schedule") or {}
    for key in ("lengths_min", "warmup_s", "cooldown_s", "min_gap_s", "max_attacks"):
        if key not in s:
            raise ScenarioError(f"schedule.{key} is missing")
    entries = [d["benign"]] + list(d.get("attacks") or [])
    ids = [e.get("id") for e in entries]
    if len(set(ids)) != len(ids):
        raise ScenarioError("scenario ids must be unique")
    for e in entries:
        sid = e.get("id")
        if e.get("class") not in CLASSES:
            raise ScenarioError(f"{sid}: unknown class {e.get('class')!r}")
        if e.get("service") not in SERVICES:
            raise ScenarioError(f"{sid}: service must be benign or attacker")
        if e.get("src") != hosts[e["service"]]:
            raise ScenarioError(f"{sid}: src must be the {e['service']} host")
        if not e.get("dst") or not all(_in_lab(ip) for ip in e["dst"]):
            raise ScenarioError(f"{sid}: every dst must be a lab host")
        cmd = e.get("command")
        if not cmd or not all(isinstance(x, str) for x in cmd):
            raise ScenarioError(f"{sid}: command must be a list of strings")
        holes = {m for x in cmd for m in re.findall(r"\{(\w*)\}", x)}
        allowed = {"length_s", "seed"} if e is d["benign"] else set()
        if holes - allowed:
            raise ScenarioError(f"{sid}: placeholders {sorted(holes - allowed)} are not allowed")
    if d["benign"]["class"] != "Benign" or d["benign"]["service"] != "benign":
        raise ScenarioError("the benign scenario must be class Benign on the benign host")
    for a in d.get("attacks") or []:
        if a["class"] == "Benign" or a["service"] != "attacker":
            raise ScenarioError(f"{a['id']}: attacks run on the attacker host and are not Benign")
        if not isinstance(a.get("window_s"), int) or not 10 <= a["window_s"] <= 120:
            raise ScenarioError(f"{a['id']}: window_s must be a whole number from 10 to 120")


def scenarios_sha256(path: Path = SCENARIOS) -> str:
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


# ------------------------------------------------------------------ planning

@dataclass(frozen=True)
class PlannedWindow:
    scenario: str
    start_s: float  # seconds after the capture starts
    end_s: float


def plan(sc: dict, attacks: Iterable[str], length_min: int, _hint: bool = True) -> list[PlannedWindow]:
    """Place the chosen attacks in fixed windows inside a run of ``length_min`` minutes.

    Attacks keep the order of scenarios.yaml. The first starts after the warm-up and the last
    ends before the cool-down, with equal idle gaps between them (one attack sits in the middle).
    """
    s = sc["schedule"]
    chosen = list(attacks)
    if length_min not in s["lengths_min"]:
        raise PlanError(f"length must be one of {s['lengths_min']} minutes")
    known = {a["id"]: a for a in sc["attacks"]}
    unknown = [a for a in chosen if a not in known]
    if unknown:
        raise PlanError(f"unknown attack(s): {', '.join(unknown)}")
    if len(set(chosen)) != len(chosen):
        raise PlanError("each attack can be chosen once")
    if len(chosen) > s["max_attacks"]:
        raise PlanError(f"choose at most {s['max_attacks']} attacks")
    ordered = [a for a in sc["attacks"] if a["id"] in set(chosen)]
    total = length_min * 60
    busy = sum(a["window_s"] for a in ordered)
    free = total - s["warmup_s"] - s["cooldown_s"] - busy
    n = len(ordered)
    if n == 0:
        return []
    if n == 1:
        if free < 0:
            raise PlanError("this attack does not fit in the chosen length")
        start = s["warmup_s"] + free / 2
        return [PlannedWindow(ordered[0]["id"], start, start + ordered[0]["window_s"])]
    gap = free / (n - 1)
    if gap < s["min_gap_s"]:
        if not _hint:
            raise PlanError("does not fit")
        need = min_length(sc, chosen)
        tip = f" Choose {need} minutes or fewer attacks." if need else " Choose fewer attacks."
        raise PlanError(f"these attacks do not fit in {length_min} minutes.{tip}")
    out, t = [], float(s["warmup_s"])
    for a in ordered:
        out.append(PlannedWindow(a["id"], t, t + a["window_s"]))
        t += a["window_s"] + gap
    return out


def min_length(sc: dict, attacks: Iterable[str]) -> int | None:
    chosen = list(attacks)
    for m in sorted(sc["schedule"]["lengths_min"]):
        try:
            plan(sc, chosen, m, _hint=False)
            return m
        except PlanError:
            continue
    return None


def benign_command(sc: dict, length_s: int, seed: int) -> list[str]:
    return [x.format(length_s=int(length_s), seed=int(seed)) for x in sc["benign"]["command"]]


def stamped(argv: list[str], limit_s: int) -> list[str]:
    """Wrap a command so it prints the VM clock before and after, and stops at ``limit_s``."""
    inner = f"timeout -k 5 -s INT {int(limit_s)} {shlex.join(argv)}"
    return ["sh", "-c", f"date +%s.%N; {inner}; rc=$?; echo; date +%s.%N; exit $rc"]


def parse_stamped(stdout: str) -> tuple[float | None, float | None, str]:
    lines = [ln for ln in stdout.splitlines()]
    nums = [i for i, ln in enumerate(lines) if re.fullmatch(r"\d+\.\d+", ln.strip())]
    if len(nums) < 2:
        return None, None, stdout
    first, last = nums[0], nums[-1]
    body = "\n".join(lines[first + 1:last]).strip()
    return float(lines[first]), float(lines[last]), body


# ------------------------------------------------------------------ pcap and counting

def read_pcap(path: Path) -> Iterator[tuple[float, str, str, int, int, int]]:
    """Yield (time, src, dst, proto, sport, dport) for every IPv4 packet in a classic pcap."""
    with open(path, "rb") as fh:
        gh = fh.read(24)
        if len(gh) < 24:
            return
        magic = gh[:4]
        formats = {b"\xd4\xc3\xb2\xa1": ("<", 1e-6), b"\xa1\xb2\xc3\xd4": (">", 1e-6),
                   b"\x4d\x3c\xb2\xa1": ("<", 1e-9), b"\xa1\xb2\x3c\x4d": (">", 1e-9)}
        if magic not in formats:
            raise ValueError(f"{path} is not a pcap file")
        end, scale = formats[magic]
        linktype = struct.unpack(end + "I", gh[20:24])[0] & 0xFFFF
        while True:
            rh = fh.read(16)
            if len(rh) < 16:
                return
            sec, frac, incl, _ = struct.unpack(end + "IIII", rh)
            data = fh.read(incl)
            if len(data) < incl:
                return
            if linktype == 1:  # Ethernet
                if len(data) < 14:
                    continue
                etype, off = data[12:14], 14
                if etype == b"\x81\x00" and len(data) >= 18:
                    etype, off = data[16:18], 18
                if etype != b"\x08\x00":
                    continue
            elif linktype == 113:  # Linux cooked capture
                if len(data) < 16 or data[14:16] != b"\x08\x00":
                    continue
                off = 16
            elif linktype in (101, 228):  # raw IPv4
                off = 0
            else:
                continue
            ip = data[off:]
            if len(ip) < 20 or ip[0] >> 4 != 4:
                continue
            ihl = (ip[0] & 0x0F) * 4
            proto = ip[9]
            sport = dport = 0
            if proto in (6, 17) and len(ip) >= ihl + 4:
                sport, dport = struct.unpack("!HH", ip[ihl:ihl + 4])
            yield sec + frac * scale, socket.inet_ntoa(ip[12:16]), socket.inet_ntoa(ip[16:20]), proto, sport, dport


def _conn_key(proto: int, a: str, ap: int, b: str, bp: int) -> tuple:
    x, y = (a, ap), (b, bp)
    return (proto,) + (x + y if x <= y else y + x)


def _touches(window: dict, s: str, d: str) -> bool:
    src = window["src"]
    if s == src:
        other = d
    elif d == src:
        other = s
    else:
        return False
    return other in window["dst"]


def count_windows(packets: Iterable[tuple], windows: list[dict], attacker: str,
                  grace: float = WINDOW_GRACE_S) -> tuple[dict, int]:
    """Packets and distinct connections per window, plus attacker packets outside every window.

    ``windows`` hold scenario, src, dst (list) and start/end as epoch seconds.
    """
    res = {w["scenario"]: {"packets": 0, "connections": set()} for w in windows}
    stray = 0
    for ts, s, d, proto, sp, dp in packets:
        hit = False
        for w in windows:
            if w["start"] - 1 <= ts <= w["end"] + grace and _touches(w, s, d):
                r = res[w["scenario"]]
                r["packets"] += 1
                r["connections"].add(_conn_key(proto, s, sp, d, dp))
                hit = True
        if not hit and attacker in (s, d):
            stray += 1
    return {k: {"packets": v["packets"], "connections": len(v["connections"])} for k, v in res.items()}, stray


# ------------------------------------------------------------------ logs

def parse_eve_time(text: str) -> float | None:
    for fmt in ("%Y-%m-%dT%H:%M:%S.%f%z", "%Y-%m-%dT%H:%M:%S%z"):
        try:
            return datetime.strptime(text, fmt).timestamp()
        except (TypeError, ValueError):
            continue
    return None


def read_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    rows = []
    with path.open(encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return rows


def slice_eve(rows: list[dict], start: float, end: float) -> list[dict]:
    out = []
    for ev in rows:
        ts = parse_eve_time(ev.get("timestamp", ""))
        if ts is not None and start - 1 <= ts <= end + 1:
            out.append(ev)
    return out


def slice_nginx(rows: list[dict], start: float, end: float) -> list[dict]:
    out = []
    for r in rows:
        try:
            ts = float(r.get("msec", ""))
        except (TypeError, ValueError):
            continue
        if start - 1 <= ts <= end + 1:
            out.append(r)
    return out


def alerts_per_window(events: list[dict], windows: list[dict], grace: float = WINDOW_GRACE_S) -> dict:
    res = {w["scenario"]: 0 for w in windows}
    for ev in events:
        if ev.get("event_type") != "alert":
            continue
        ts = parse_eve_time(ev.get("timestamp", ""))
        if ts is None:
            continue
        for w in windows:
            if w["start"] - 1 <= ts <= w["end"] + grace and _touches(w, ev.get("src_ip"), ev.get("dest_ip")):
                res[w["scenario"]] += 1
    return res


def suricata_kernel_drops(events: list[dict]) -> int | None:
    stats = [e for e in events if e.get("event_type") == "stats"]
    if not stats:
        return None
    cap = stats[-1].get("stats", {}).get("capture", {})
    return cap.get("kernel_drops")


def parse_tcpdump_log(text: str) -> dict:
    def grab(pattern: str) -> int | None:
        m = re.search(pattern, text)
        return int(m.group(1)) if m else None
    return {"packets": grab(r"(\d+) packets captured"),
            "dropped": grab(r"(\d+) packets dropped by kernel"),
            "received_by_filter": grab(r"(\d+) packets received by filter")}


def cpu_load(lines: Iterable[str]) -> tuple[float | None, float | None]:
    """Mean and peak busy share from timestamped `/proc/stat` cpu lines (``<epoch> cpu ...``)."""
    samples = []
    for line in lines:
        parts = line.split()
        if len(parts) < 7 or parts[1] != "cpu":
            continue
        vals = [int(x) for x in parts[2:]]
        idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
        samples.append((sum(vals) - idle, sum(vals)))
    shares = []
    for (b0, t0), (b1, t1) in zip(samples, samples[1:]):
        if t1 > t0:
            shares.append((b1 - b0) / (t1 - t0))
    if not shares:
        return None, None
    return round(sum(shares) / len(shares), 3), round(max(shares), 3)


def iso(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def new_run_id(now: datetime | None = None) -> str:
    now = now or datetime.now(timezone.utc)
    return f"lab_{now:%Y%m%d_%H%M%S}_{secrets.token_hex(2)}"


# ------------------------------------------------------------------ the run (needs Docker)

class StopRequested(Exception):
    pass


class LabRun:
    """One lab run. ``on_event`` gets progress dicts; ``stop`` (or lab/out/STOP) ends it early."""

    def __init__(self, attacks: list[str], length_min: int, purpose: str = "benchmark", seed: int = 7,
                 on_event: Callable[[dict], None] | None = None, stop: threading.Event | None = None,
                 scenarios: dict | None = None):
        if purpose not in ("benchmark", "training"):
            raise PlanError("purpose must be benchmark or training")
        self.sc = scenarios or load_scenarios()
        self.attacks = list(attacks)
        self.length_min = int(length_min)
        self.plan = plan(self.sc, self.attacks, self.length_min)
        self.purpose = purpose
        self.seed = int(seed)
        self.on_event = on_event or (lambda e: None)
        self.stop = stop or threading.Event()
        self.run_id = new_run_id()
        self.dir = RUNS / self.run_id
        self.cdir = f"/out/runs/{self.run_id}"  # the same folder inside the capture container
        self._log: list[str] = []

    # -- small helpers
    def event(self, stage: str, message: str) -> None:
        e = {"at": iso(time.time()), "stage": stage, "message": message}
        self._log.append(f"{e['at']} [{stage}] {message}")
        self.on_event(e)

    def stopped(self) -> bool:
        return self.stop.is_set() or STOP_FILE.exists()

    def wait_until(self, t_mono: float) -> None:
        while time.monotonic() < t_mono:
            if self.stopped():
                raise StopRequested
            time.sleep(min(0.5, max(0.0, t_mono - time.monotonic())))

    @staticmethod
    def kill_generators() -> None:
        import labctl
        labctl.dexec("attacker", ["sh", "-c", f"pkill -INT -f '{GENERATOR_PATTERN}'; sleep 1; "
                                              f"pkill -9 -f '{GENERATOR_PATTERN}'; true"], timeout=30)
        labctl.dexec("benign", ["sh", "-c", "pkill -INT -f '[b]enign.py'; true"], timeout=30)

    def run_stamped(self, service: str, argv: list[str], limit_s: int) -> dict:
        import labctl
        proc = subprocess.Popen(labctl.COMPOSE + ["exec", "-T", service] + stamped(argv, limit_s),
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                encoding="utf-8", errors="replace")
        holder: dict = {}
        reader = threading.Thread(target=lambda: holder.update(out=proc.communicate()[0]), daemon=True)
        reader.start()
        deadline = time.monotonic() + limit_s + 30
        while reader.is_alive():
            if self.stopped() or time.monotonic() > deadline:
                self.kill_generators()
                reader.join(timeout=15)
                if proc.poll() is None:
                    proc.kill()
                break
            reader.join(timeout=0.5)
        start, end, body = parse_stamped(holder.get("out", ""))
        return {"start": start, "end": end, "exit_code": proc.returncode, "output": body}

    def vm_now(self) -> float:
        import labctl
        r = labctl.dexec("capture", ["date", "+%s.%N"], timeout=30)
        return float(r.stdout.strip())

    def collect_versions(self) -> dict:
        import labctl
        def out(service: str, cmd: str) -> str:
            r = labctl.dexec(service, ["sh", "-c", cmd], timeout=60)
            return (r.stdout + r.stderr).strip()
        v = {
            "suricata": out("suricata", "suricata -V | head -1"),
            "et_open_rules": out("suricata", "cat /var/lib/suricata/rules/RULES_DATE"),
            "nginx": out("nginx", "nginx -v 2>&1"),
            "tcpdump": out("capture", "tcpdump --version 2>&1 | head -1"),
            "nmap": out("attacker", "nmap --version | head -1"),
            "hydra": out("attacker", "hydra 2>&1 | head -1"),
            "sqlmap": out("attacker", "sqlmap --version"),
            "slowloris": out("attacker", "pip show slowloris 2>/dev/null | grep -i '^version'"),
        }
        juice = out("benign", "python3 -c \"import urllib.request as u;print(u.urlopen("
                              "'http://10.77.0.10/rest/admin/application-version',timeout=5).read().decode())\"")
        try:
            v["juice_shop"] = json.loads(juice).get("version", juice)
        except json.JSONDecodeError:
            v["juice_shop"] = juice
        return v

    # -- the run
    def run(self) -> dict:
        import labctl
        self.dir.mkdir(parents=True, exist_ok=True)
        STOP_FILE.unlink(missing_ok=True)
        status, error = "complete", None
        windows: list[dict] = []
        benign_res: dict = {}
        cap_start = cap_end = None
        total = self.length_min * 60
        benign_thread = None
        versions: dict = {}
        try:
            self.event("preparing", f"lab run {self.run_id}: {', '.join(self.attacks) or 'normal traffic only'}, "
                                    f"{self.length_min} min")
            self.kill_generators()
            labctl.dexec("suricata", ["sh", "-c", ": > /out/suricata/eve.json"], timeout=30)
            labctl.dexec("nginx", ["sh", "-c", ": > /var/log/nginx/lab/access.json"], timeout=30)
            versions = self.collect_versions()

            self.event("capturing", "capture started")
            labctl.dexec("capture", ["sh", "-c",
                                     f"date +%s.%N > {self.cdir}/capture.start; "
                                     f"exec tcpdump -i lab-br -U -w {self.cdir}/capture.pcap 2> {self.cdir}/tcpdump.log"],
                         detach=True)
            labctl.dexec("capture", ["sh", "-c",
                                     f"while :; do echo $(date +%s) $(head -1 /proc/stat); sleep 5; done "
                                     f"> {self.cdir}/cpu.log"], detach=True)
            for _ in range(40):
                if (self.dir / "capture.start").exists():
                    break
                time.sleep(0.25)
            time.sleep(1.5)  # let tcpdump open the interface
            cap_start = float((self.dir / "capture.start").read_text().strip())
            t0 = time.monotonic() - (self.vm_now() - cap_start)

            benign_argv = benign_command(self.sc, total - 3, self.seed)
            benign_thread = threading.Thread(
                target=lambda: benign_res.update(self.run_stamped("benign", benign_argv, total)), daemon=True)
            benign_thread.start()
            self.event("capturing", "normal traffic started")

            by_id = {a["id"]: a for a in self.sc["attacks"]}
            for pw in self.plan:
                a = by_id[pw.scenario]
                self.wait_until(t0 + pw.start_s)
                self.event("attack", f"{a['class']} window opened")
                r = self.run_stamped("attacker", a["command"], a["window_s"])
                self.kill_generators_attacker_only()
                windows.append(self.window_record(a, pw, cap_start, r))
                self.event("attack", f"{a['class']} window closed ({r['exit_code']})")
                if self.stopped():
                    raise StopRequested
            self.wait_until(t0 + total)
            benign_thread.join(timeout=60)
        except StopRequested:
            status = "stopped"
            self.event("stopped", "emergency stop: all traffic stopped")
            self.kill_generators()
        except Exception as exc:  # noqa: BLE001 - record and still clean up
            status, error = "failed", f"{type(exc).__name__}: {exc}"
            self.event("failed", error)
            self.kill_generators()
        finally:
            labctl.dexec("capture", ["sh", "-c",
                                     f"pkill -INT tcpdump; pkill -f '[c]pu.log'; sleep 1; "
                                     f"date +%s.%N > {self.cdir}/capture.end; true"], timeout=60)
        if benign_thread is not None:
            benign_thread.join(timeout=30)
        cap_end_file = self.dir / "capture.end"
        cap_end = float(cap_end_file.read_text().strip()) if cap_end_file.exists() else None
        return self.finish(status, error, windows, benign_res, cap_start, cap_end, versions)

    def kill_generators_attacker_only(self) -> None:
        import labctl
        labctl.dexec("attacker", ["sh", "-c", f"pkill -9 -f '{GENERATOR_PATTERN}'; true"], timeout=30)

    def window_record(self, a: dict, pw: PlannedWindow, cap_start: float, r: dict) -> dict:
        w = {"scenario": a["id"], "class": a["class"], "tool": a["tool"], "src": a["src"], "dst": list(a["dst"]),
             "planned_start": iso(cap_start + pw.start_s), "planned_end": iso(cap_start + pw.end_s),
             "start": iso(r["start"]) if r["start"] else None, "end": iso(r["end"]) if r["end"] else None,
             "start_epoch": r["start"], "end_epoch": r["end"],
             "exit_code": r["exit_code"], "ok": r["exit_code"] in OK_EXIT_CODES and r["start"] is not None,
             "params": a.get("params", {}), "output_tail": r["output"][-600:]}
        if a.get("dst_ports"):
            w["dst_ports"] = list(a["dst_ports"])
        try:
            w["summary"] = json.loads(r["output"].strip().splitlines()[-1])
        except (IndexError, json.JSONDecodeError):
            pass
        return w

    def finish(self, status, error, windows, benign_res, cap_start, cap_end, versions) -> dict:
        self.event("collecting", "collecting the capture, Nginx log and Suricata events")
        time.sleep(5)  # Suricata writes eve.json in batches
        start = cap_start or 0.0
        end = cap_end or time.time()
        eve_all = read_jsonl(OUT / "suricata" / "eve.json")
        eve = slice_eve(eve_all, start, end)
        nginx = slice_nginx(read_jsonl(OUT / "nginx" / "access.json"), start, end)
        for name, rows in (("eve.json", eve), ("nginx_access.json", nginx)):
            with open(self.dir / name, "w", encoding="utf-8", newline="\n") as fh:
                for row in rows:
                    fh.write(json.dumps(row, separators=(",", ":")) + "\n")

        tcpdump = parse_tcpdump_log((self.dir / "tcpdump.log").read_text(errors="replace")
                                    if (self.dir / "tcpdump.log").exists() else "")
        cpu_mean, cpu_peak = cpu_load((self.dir / "cpu.log").read_text(errors="replace").splitlines()
                                      if (self.dir / "cpu.log").exists() else [])
        b = self.sc["benign"]
        benign_window = {"scenario": b["id"], "class": b["class"], "tool": b["tool"], "src": b["src"],
                         "dst": list(b["dst"]), "start": iso(start), "end": iso(end),
                         "start_epoch": start, "end_epoch": end, "scope": "whole_run",
                         "exit_code": benign_res.get("exit_code"), "params": b.get("params", {})}
        try:
            benign_window["summary"] = json.loads(benign_res.get("output", "").strip().splitlines()[-1])
        except (IndexError, json.JSONDecodeError):
            pass
        all_windows = [benign_window] + windows
        counted = [{"scenario": w["scenario"], "src": w["src"], "dst": w["dst"],
                    "start": w["start_epoch"], "end": w["end_epoch"]}
                   for w in all_windows if w.get("start_epoch") and w.get("end_epoch")]
        pcap = self.dir / "capture.pcap"
        counts, stray = (count_windows(read_pcap(pcap), counted, self.sc["hosts"]["attacker"])
                         if pcap.exists() else ({}, 0))
        alerts = alerts_per_window(eve, counted)
        for k in counts:
            counts[k]["alerts"] = alerts.get(k, 0)

        manifest = {
            "lab_run_id": self.run_id,
            "lab_version": LAB_VERSION,
            "manifest_version": MANIFEST_VERSION,
            "status": status,
            "error": error,
            "purpose": self.purpose,
            "seed": self.seed,
            "length_min": self.length_min,
            "scenario_set": ["benign"] + [p.scenario for p in self.plan],
            "scenarios_sha256": scenarios_sha256(),
            "clock": "docker-vm",
            "capture": {"start": iso(start), "end": iso(end), "interface": "lab-br",
                        "packets": tcpdump["packets"], "dropped": tcpdump["dropped"],
                        "suricata_kernel_drops": suricata_kernel_drops(eve_all),
                        "laptop_cpu_mean": cpu_mean, "laptop_cpu_peak": cpu_peak,
                        "cpu_source": "Docker VM /proc/stat, sampled every 5 s"},
            "hosts": dict(self.sc["hosts"]),
            "windows": [{k: v for k, v in w.items() if not k.endswith("_epoch")} for w in all_windows],
            "counts": counts,
            "stray_attacker_packets": stray,
            "nginx_lines": len(nginx),
            "suricata_alerts": sum(1 for e in eve if e.get("event_type") == "alert"),
            "versions": versions,
            "log": self._log,
        }
        for helper in ("capture.start", "capture.end", "cpu.log", "tcpdump.log"):
            (self.dir / helper).unlink(missing_ok=True)
        manifest["files"] = {p.name: {"bytes": p.stat().st_size, "sha256": sha256_file(p)}
                             for p in sorted(self.dir.iterdir()) if p.name != "manifest.json"}
        with open(self.dir / "manifest.json", "w", encoding="utf-8", newline="\n") as fh:
            json.dump(manifest, fh, indent=2)
        self.event("done" if status == "complete" else status, f"artifacts in {self.dir}")
        return manifest


# ------------------------------------------------------------------ comparing runs

def compare_manifests(a: dict, b: dict, tolerance: float = 0.25) -> tuple[list[dict], bool]:
    """Per-scenario counts side by side. ``ok`` is False when a count differs by more than ``tolerance``."""
    rows, ok = [], True
    for sid in sorted(set(a.get("counts", {})) | set(b.get("counts", {}))):
        for metric in ("packets", "connections", "alerts"):
            x = a.get("counts", {}).get(sid, {}).get(metric)
            y = b.get("counts", {}).get(sid, {}).get(metric)
            if x is None or y is None:
                diff, good = None, False
            else:
                base = max(x, y)
                diff = 0.0 if base == 0 else abs(x - y) / base
                good = diff <= tolerance
            ok &= good
            rows.append({"scenario": sid, "metric": metric, "a": x, "b": y, "diff": diff, "ok": good})
    return rows, ok
