"""Control the AgentMeter lab: bring it up, check it, run a short smoke test, take it down.

    python lab/labctl.py up        build and start the lab, wait until the shop answers
    python lab/labctl.py check     safety and health checks (Phase 1 "done when" list)
    python lab/labctl.py smoke     run every traffic generator briefly and check the capture,
                                   the Nginx log and the Suricata alerts
    python lab/labctl.py status    what is running and how much memory it uses
    python lab/labctl.py down      stop and remove the lab containers (images are kept)

    python lab/labctl.py plan --attacks port_scan web_attack --length 4
                                   show when each attack window would run
    python lab/labctl.py run  --attacks port_scan web_attack --length 4 [--purpose training]
                                   one lab run: capture.pcap, nginx_access.json, eve.json and
                                   manifest.json under lab/out/runs/<lab_run_id>/
    python lab/labctl.py stop      emergency stop: ends the current run and all lab traffic
    python lab/labctl.py compare <run_a> <run_b>
                                   compare the per-window counts of two runs

Standard library only, so it runs from PowerShell, Git Bash or WSL alike. Every command the
lab runs is fixed in this file. Nothing here takes a target or a command from the user.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

LAB = Path(__file__).resolve().parent
OUT = LAB / "out"
COMPOSE = ["docker", "compose", "-f", str(LAB / "docker-compose.yml")]
NETWORK = "agentmeter-lab_lab"
BRIDGE = "lab-br"
SERVICES = ["nginx", "juice", "ssh", "benign", "attacker", "capture", "suricata"]
HOSTS = {"nginx": "10.77.0.10", "juice": "10.77.0.11", "ssh": "10.77.0.12",
         "benign": "10.77.0.20", "attacker": "10.77.0.66"}
MEMORY_BUDGET = 3 * 1024 ** 3  # bytes


@dataclass(frozen=True)
class Generator:
    """One fixed smoke-test traffic generator and how to find its packets in a capture."""
    name: str
    service: str
    command: list[str]
    bpf: str
    min_packets: int


# Short, bounded versions of each scenario. Phase 2 turns these into full scenario definitions.
GENERATORS = [
    Generator("benign", "benign", ["python3", "/lab/benign.py", "--seconds", "20", "--ssh-every", "8"],
              "host 10.77.0.20", 50),
    Generator("port_scan", "attacker",
              ["nmap", "-T3", "-Pn", "-n", "--max-retries", "1", "-p", "1-1024", "10.77.0.12", "10.77.0.10"],
              "src host 10.77.0.66 and tcp[tcpflags] & tcp-syn != 0", 1000),
    Generator("brute_force", "attacker",
              ["timeout", "45", "hydra", "-t", "4", "-f", "-l", "labuser", "-P", "/lab/wordlist.txt",
               "ssh://10.77.0.12"],
              "host 10.77.0.66 and port 22", 100),
    Generator("http_flood", "attacker",
              ["python3", "/lab/flood.py", "--rate", "50", "--seconds", "10"],
              "src host 10.77.0.66 and dst port 80", 500),
    Generator("slow_dos", "attacker",
              ["timeout", "20", "slowloris", "10.77.0.10", "-p", "80", "-s", "50", "--sleeptime", "5"],
              "host 10.77.0.66 and port 80", 100),
    Generator("web_attack", "attacker",
              ["timeout", "150", "sqlmap", "-u", "http://10.77.0.10/rest/products/search?q=apple",
               "--batch", "--level", "1", "--risk", "1", "--flush-session", "--random-agent",
               "--output-dir", "/tmp/sqlmap"],
              "host 10.77.0.66 and port 80", 200),
]


# ----------------------------------------------------------------- helpers

def run(cmd: list[str], timeout: float = 600, check: bool = False) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=check,
                          encoding="utf-8", errors="replace")


def compose(*args: str, timeout: float = 1800) -> subprocess.CompletedProcess:
    return run(COMPOSE + list(args), timeout=timeout)


def dexec(service: str, cmd: list[str], timeout: float = 300, detach: bool = False) -> subprocess.CompletedProcess:
    return compose("exec", "-T", *(["-d"] if detach else []), service, *cmd, timeout=timeout)


_UNITS = {"b": 1, "kib": 1024, "mib": 1024 ** 2, "gib": 1024 ** 3, "tib": 1024 ** 4,
          "kb": 1000, "mb": 1000 ** 2, "gb": 1000 ** 3, "tb": 1000 ** 4}


def parse_mem(text: str) -> int:
    """'123.4MiB / 512MiB' or '1.2GiB' -> bytes used (the part before the slash)."""
    m = re.match(r"\s*([\d.]+)\s*([a-zA-Z]+)", text.split("/")[0])
    if not m:
        raise ValueError(f"cannot read memory value {text!r}")
    unit = m.group(2).lower()
    if unit not in _UNITS:
        raise ValueError(f"unknown memory unit in {text!r}")
    return int(float(m.group(1)) * _UNITS[unit])


def parse_ps(text: str) -> list[dict]:
    """`docker compose ps --format json` prints a JSON array (older) or one object a line (newer)."""
    text = text.strip()
    if not text:
        return []
    if text.startswith("["):
        return json.loads(text)
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def published_ports(entry: dict) -> list[int]:
    return [p.get("PublishedPort") for p in (entry.get("Publishers") or []) if p.get("PublishedPort")]


def memory_usage() -> dict[str, int]:
    r = run(["docker", "stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}"], timeout=60)
    usage = {}
    for line in r.stdout.splitlines():
        name, _, mem = line.partition("\t")
        if name.startswith("lab-"):
            usage[name] = parse_mem(mem)
    return usage


def gib(n: int) -> str:
    return f"{n / 1024 ** 3:.2f} GiB"


def say(ok: bool | None, name: str, detail: str = "") -> None:
    mark = {True: "PASS", False: "FAIL", None: "INFO"}[ok]
    print(f"  [{mark}] {name}" + (f": {detail}" if detail else ""))


# ----------------------------------------------------------------- commands

def cmd_up(_: argparse.Namespace) -> int:
    for sub in ("nginx", "suricata", "smoke"):
        (OUT / sub).mkdir(parents=True, exist_ok=True)
    print("Building and starting the lab (the first build downloads images and rules) ...")
    r = compose("up", "-d", "--build", timeout=3600)
    if r.returncode != 0:
        print(r.stdout[-3000:], r.stderr[-3000:], sep="\n")
        return 1
    print("Waiting for the shop to answer through Nginx ...")
    probe = ["python3", "-c", "import urllib.request as u;u.urlopen('http://10.77.0.10/',timeout=5)"]
    deadline = time.monotonic() + 240
    while time.monotonic() < deadline:
        if dexec("benign", probe, timeout=30).returncode == 0:
            print("Lab is up. Run `python lab/labctl.py check` next.")
            return 0
        time.sleep(5)
    print("The shop did not answer within 4 minutes. See `docker compose logs juice nginx`.")
    return 1


def checks() -> list[tuple[str, bool, str]]:
    res: list[tuple[str, bool, str]] = []
    ps = parse_ps(compose("ps", "--all", "--format", "json").stdout)
    state = {e.get("Service"): e.get("State") for e in ps}
    missing = [s for s in SERVICES if state.get(s) != "running"]
    res.append(("all lab containers running", not missing, "missing or stopped: " + ", ".join(missing) if missing else f"{len(SERVICES)} running"))

    ports = {e.get("Service"): published_ports(e) for e in ps if published_ports(e)}
    res.append(("no ports published to the laptop", not ports, json.dumps(ports) if ports else "none"))

    net = run(["docker", "network", "inspect", NETWORK], timeout=30)
    if net.returncode == 0:
        info = json.loads(net.stdout)[0]
        subnets = [c.get("Subnet") for c in (info.get("IPAM", {}).get("Config") or [])]
        bridge = (info.get("Options") or {}).get("com.docker.network.bridge.name")
        res.append(("lab network is internal (no internet route)", bool(info.get("Internal")), f"Internal={info.get('Internal')}"))
        res.append(("lab subnet and bridge name", subnets == ["10.77.0.0/24"] and bridge == BRIDGE, f"{subnets} on {bridge}"))
        ips = {c["Name"].removeprefix("lab-"): c["IPv4Address"].split("/")[0] for c in info.get("Containers", {}).values()}
        wrong = {k: ips.get(k) for k, v in HOSTS.items() if ips.get(k) != v}
        res.append(("fixed IP for every role", not wrong, "wrong: " + json.dumps(wrong) if wrong else ", ".join(f"{k} {v}" for k, v in HOSTS.items())))
    else:
        res.append(("lab network exists", False, net.stderr.strip()[:200]))

    probe = "import socket,sys\ntry:\n socket.create_connection((sys.argv[1],int(sys.argv[2])),4).close();print('open')\nexcept OSError as e:print('blocked',e)"
    for host, port in (("1.1.1.1", 443), ("8.8.8.8", 53)):
        out = dexec("attacker", ["python3", "-c", probe, host, str(port)], timeout=30).stdout.strip()
        res.append((f"attacker cannot reach the internet ({host}:{port})", out.startswith("blocked"), out[:80]))
    dns = dexec("attacker", ["python3", "-c", "import socket;print(socket.gethostbyname('example.com'))"], timeout=30)
    res.append(("attacker cannot resolve internet names", dns.returncode != 0, "lookup failed" if dns.returncode else dns.stdout.strip()))
    for host, port in ((HOSTS["nginx"], 80), (HOSTS["ssh"], 22)):
        out = dexec("attacker", ["python3", "-c", probe, host, str(port)], timeout=30).stdout.strip()
        res.append((f"lab service reachable inside the lab ({host}:{port})", out.startswith("open"), out[:80]))

    link = dexec("capture", ["ip", "link", "show", BRIDGE], timeout=30)
    res.append(("capture container sees the lab bridge", link.returncode == 0, BRIDGE if link.returncode == 0 else link.stderr.strip()[:120]))
    logs = compose("logs", "--no-color", "suricata", timeout=60).stdout
    res.append(("Suricata engine started on the bridge", "Engine started" in logs, "rules loaded" if "Engine started" in logs else "not started yet, see `docker compose logs suricata`"))

    usage = memory_usage()
    total = sum(usage.values())
    res.append((f"memory within {gib(MEMORY_BUDGET)}", 0 < total <= MEMORY_BUDGET, gib(total)))
    return res


def cmd_check(_: argparse.Namespace) -> int:
    print("Lab checks")
    results = checks()
    for name, ok, detail in results:
        say(ok, name, detail)
    failed = [r for r in results if not r[1]]
    print(f"{len(results) - len(failed)} of {len(results)} checks passed.")
    return 1 if failed else 0


def count_packets(pcap: str, bpf: str) -> int:
    r = dexec("capture", ["sh", "-c", f"tcpdump -nn -r {pcap} '{bpf}' 2>/dev/null | wc -l"], timeout=120)
    try:
        return int(r.stdout.strip() or 0)
    except ValueError:
        return 0


def read_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    rows = []
    with path.open(encoding="utf-8", errors="replace") as fh:
        for line in fh:
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return rows


def suricata_alerts(since: datetime, until: datetime) -> list[dict]:
    out = []
    for ev in read_jsonl(OUT / "suricata" / "eve.json"):
        if ev.get("event_type") != "alert":
            continue
        try:
            ts = datetime.strptime(ev["timestamp"], "%Y-%m-%dT%H:%M:%S.%f%z")
        except (KeyError, ValueError):
            continue
        if since <= ts <= until:
            out.append(ev)
    return out


def cmd_smoke(a: argparse.Namespace) -> int:
    (OUT / "smoke").mkdir(parents=True, exist_ok=True)
    only = set(a.only or [])
    gens = [g for g in GENERATORS if not only or g.name in only]
    failures = 0
    print("Smoke test: each generator runs briefly while the bridge is captured")
    for g in gens:
        pcap = f"/out/smoke/{g.name}.pcap"
        dexec("capture", ["sh", "-c", f"rm -f {pcap}; tcpdump -i {BRIDGE} -U -w {pcap}"], detach=True)
        time.sleep(2)
        start = datetime.now(timezone.utc)
        r = dexec(g.service, g.command, timeout=300)
        time.sleep(3)
        end = datetime.now(timezone.utc)
        dexec("capture", ["pkill", "-INT", "tcpdump"])
        time.sleep(2)
        n = count_packets(pcap, g.bpf)
        ok = n >= g.min_packets
        failures += not ok
        tail = (r.stdout.strip().splitlines() or [""])[-1][:100]
        say(ok, f"{g.name}: {n} packets (need {g.min_packets})", f"exit {r.returncode}, {tail}")
        if g.name == "web_attack":
            time.sleep(5)  # let Suricata flush eve.json
            alerts = [e for e in suricata_alerts(start, end + timedelta(seconds=10)) if e.get("src_ip") == HOSTS["attacker"] or e.get("dest_ip") == HOSTS["attacker"]]
            sigs = sorted({e.get("alert", {}).get("signature", "?") for e in alerts})
            failures += not alerts
            say(bool(alerts), f"Suricata alerts during the web attack: {len(alerts)}", "; ".join(sigs[:4]))

    rows = read_jsonl(OUT / "nginx" / "access.json")
    with_port = [r for r in rows if str(r.get("remote_port", "")).isdigit()]
    ok = bool(rows) and len(with_port) == len(rows)
    failures += not ok
    say(ok, f"Nginx JSON log carries the client port ({len(with_port)} of {len(rows)} lines)")
    print("Smoke test passed." if not failures else f"Smoke test: {failures} problem(s).")
    return 1 if failures else 0


def cmd_status(_: argparse.Namespace) -> int:
    for e in parse_ps(compose("ps", "--all", "--format", "json").stdout):
        print(f"  {e.get('Service', '?'):<9} {e.get('State', '?'):<9} {e.get('Status', '')}")
    usage = memory_usage()
    for name, used in sorted(usage.items()):
        print(f"  {name:<14} {used / 1024 ** 2:7.0f} MiB")
    print(f"  total          {gib(sum(usage.values()))} (budget {gib(MEMORY_BUDGET)})")
    return 0


def cmd_down(a: argparse.Namespace) -> int:
    r = compose("down", "--remove-orphans", timeout=300)
    print(r.stdout or r.stderr)
    if a.wipe and OUT.exists():
        import shutil
        shutil.rmtree(OUT)
        print(f"Removed {OUT}")
    return r.returncode


def _attack_ids() -> list[str]:
    import runner
    return [a["id"] for a in runner.load_scenarios()["attacks"]]


def cmd_plan(a: argparse.Namespace) -> int:
    import runner
    sc = runner.load_scenarios()
    try:
        windows = runner.plan(sc, a.attacks, a.length)
    except runner.PlanError as exc:
        print(f"Cannot plan this run: {exc}")
        return 1
    by_id = {x["id"]: x for x in sc["attacks"]}
    print(f"{a.length} min run. Normal traffic from 0:00 to {a.length}:00.")
    for w in windows:
        print(f"  {_mmss(w.start_s)} to {_mmss(w.end_s)}  {by_id[w.scenario]['class']} ({w.scenario})")
    return 0


def _mmss(seconds: float) -> str:
    return f"{int(seconds) // 60}:{int(seconds) % 60:02d}"


def cmd_run(a: argparse.Namespace) -> int:
    import runner
    try:
        run = runner.LabRun(a.attacks, a.length, purpose=a.purpose, seed=a.seed,
                            on_event=lambda e: print(f"  {e['at'][11:19]}  {e['message']}", flush=True))
    except runner.PlanError as exc:
        print(f"Cannot start this run: {exc}")
        return 1
    m = run.run()
    cap = m["capture"]
    print(f"Status: {m['status']}" + (f" ({m['error']})" if m.get("error") else ""))
    print(f"Capture: {cap['packets']} packets, {cap['dropped']} dropped, laptop CPU mean "
          f"{cap['laptop_cpu_mean']} peak {cap['laptop_cpu_peak']}")
    for sid, c in m["counts"].items():
        print(f"  {sid:<12} {c['packets']:>7} packets {c['connections']:>6} connections {c['alerts']:>4} alerts")
    print(f"  stray attacker packets: {m['stray_attacker_packets']}")
    print(f"Folder: {run.dir}")
    return 0 if m["status"] == "complete" else 1


def cmd_stop(_: argparse.Namespace) -> int:
    import runner
    runner.OUT.mkdir(parents=True, exist_ok=True)
    runner.STOP_FILE.write_text("stop")
    runner.LabRun.kill_generators()
    dexec("capture", ["sh", "-c", "pkill -INT tcpdump; true"], timeout=30)
    print("Emergency stop sent: all lab traffic stopped. A running lab run ends and is marked stopped.")
    return 0


def _load_manifest(ref: str) -> dict:
    import runner
    path = Path(ref)
    if path.is_dir():
        path = path / "manifest.json"
    elif not path.exists():
        path = runner.RUNS / ref / "manifest.json"
    return json.loads(path.read_text(encoding="utf-8"))


def cmd_compare(a: argparse.Namespace) -> int:
    import runner
    ma, mb = _load_manifest(a.run_a), _load_manifest(a.run_b)
    if ma["scenario_set"] != mb["scenario_set"] or ma["length_min"] != mb["length_min"]:
        print("These runs used different scenarios or lengths, so their counts are not comparable.")
        return 1
    rows, ok = runner.compare_manifests(ma, mb, a.tolerance)
    print(f"{ma['lab_run_id']} vs {mb['lab_run_id']} (allowed difference {a.tolerance:.0%})")
    for r in rows:
        diff = "n/a" if r["diff"] is None else f"{r['diff']:.0%}"
        say(r["ok"], f"{r['scenario']:<12} {r['metric']:<11} {r['a']!s:>7} vs {r['b']!s:<7} ({diff})")
    print("The runs are comparable." if ok else "Some counts differ by more than the allowed difference.")
    return 0 if ok else 1


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("up").set_defaults(fn=cmd_up)
    sub.add_parser("check").set_defaults(fn=cmd_check)
    s = sub.add_parser("smoke")
    s.add_argument("--only", nargs="*", choices=[g.name for g in GENERATORS])
    s.set_defaults(fn=cmd_smoke)
    sub.add_parser("status").set_defaults(fn=cmd_status)
    d = sub.add_parser("down")
    d.add_argument("--wipe", action="store_true", help="also delete lab/out (captures and logs)")
    d.set_defaults(fn=cmd_down)
    for name, fn in (("plan", cmd_plan), ("run", cmd_run)):
        r = sub.add_parser(name)
        r.add_argument("--attacks", nargs="*", default=[], help="up to 3 of: " + ", ".join(_attack_ids()))
        r.add_argument("--length", type=int, default=4, help="run length in minutes (3, 4 or 5)")
        if name == "run":
            r.add_argument("--purpose", choices=["benchmark", "training"], default="benchmark")
            r.add_argument("--seed", type=int, default=7)
        r.set_defaults(fn=fn)
    sub.add_parser("stop").set_defaults(fn=cmd_stop)
    c = sub.add_parser("compare")
    c.add_argument("run_a")
    c.add_argument("run_b")
    c.add_argument("--tolerance", type=float, default=0.25)
    c.set_defaults(fn=cmd_compare)
    a = p.parse_args(argv)
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
