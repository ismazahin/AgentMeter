#!/usr/bin/env python3
"""Turn a hand-kept attack log into the manifest.json AgentMeter labels a capture with.

You run staged attacks by hand (Kali against a monitored victim) and write one line per thing you
ran, as you run it. This script turns that log into the ground truth for the capture: which class
ran, from which machine, against which, and when. AgentMeter labels each flow from it, never from a
detector (agentmeter/ingest/lab.py). See docs/LAB_MANUAL.md for the whole procedure.

The attack log (plain text, comma separated, `#` comments and blank lines allowed):

    # class,      from,          to,            start (local time),  end
    Benign,       192.168.56.30, 192.168.56.20, 2026-12-20 12:55:00, 2026-12-20 13:30:00
    Port Scan,    192.168.56.10, 192.168.56.20, 2026-12-20 13:00:00, 2026-12-20 13:02:00
    Brute Force,  192.168.56.10, 192.168.56.20, 2026-12-20 13:05:00, 2026-12-20 13:10:00

`to` may name several victims separated by `;`. Times are in the local time of this computer unless
--tz names a zone ("Asia/Kuala_Lumpur", "UTC" or an offset such as "+08:00"), and a time may carry
its own offset ("...13:00:00+08:00") or end in Z (UTC).

    python scripts/make_manifest.py attack_log.txt --pcap capture.pcap -o manifest.json

Each attack window is tagged with its MITRE ATT&CK technique. With --pcap the capture's first and
last packet times are read (pcap or pcapng) and a window outside them is reported. Standard library
only, so it runs on the attacker VM or a laptop without installing anything.
"""
from __future__ import annotations

import argparse
import ipaddress
import json
import re
import struct
import sys
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone, tzinfo
from pathlib import Path
from typing import Optional

# The six classes AgentMeter labels (agentmeter/ingest/lab.py LAB_CLASSES).
CLASSES = ["Benign", "Port Scan", "Brute Force", "HTTP Flood", "Slow DoS", "Web Attack"]
BENIGN = "Benign"
# MITRE ATT&CK technique per attack class. Shared with the web app (web/js/core.js ATTACK_TECHNIQUE).
ATTACK_TECHNIQUE = {
    "Port Scan": ("T1046", "Network Service Discovery"),
    "Brute Force": ("T1110.001", "Password Guessing"),
    "HTTP Flood": ("T1499.002", "Service Exhaustion Flood"),
    "Slow DoS": ("T1499.002", "Service Exhaustion Flood"),
    "Web Attack": ("T1190", "Exploit Public-Facing Application"),
}
_CLASS_KEY = {re.sub(r"[^a-z]", "", c.lower()): c for c in CLASSES}
_TIME_FORMATS = ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M")
_OFFSET = re.compile(r"^(?:UTC|GMT)?([+-])(\d{1,2}):?(\d{2})?$", re.I)


class ManifestError(ValueError):
    """The attack log (or an option) cannot be turned into a trustworthy manifest."""


@dataclass
class Window:
    line: int
    label: str
    src: str
    dst: list[str]
    start: datetime          # aware, UTC
    end: datetime

    def to_json(self) -> dict:
        out = {"scenario": self.label.lower().replace(" ", "_"), "class": self.label}
        if self.label in ATTACK_TECHNIQUE:
            tid, name = ATTACK_TECHNIQUE[self.label]
            out["technique"] = {"id": tid, "name": name}
        out.update({"src": self.src, "dst": list(self.dst), "start": _iso(self.start), "end": _iso(self.end)})
        return out


@dataclass
class Result:
    manifest: dict
    warnings: list[str] = field(default_factory=list)


# --------------------------------------------------------------------------- time
def parse_tz(name: Optional[str]) -> Optional[tzinfo]:
    """None = this computer's local zone. "UTC", "+08:00", "-0530" or an IANA name."""
    if not name:
        return None
    s = name.strip()
    if s.upper() in ("UTC", "Z", "GMT"):
        return timezone.utc
    m = _OFFSET.match(s)
    if m:
        sign, hh, mm = m.group(1), int(m.group(2)), int(m.group(3) or 0)
        delta = timedelta(hours=hh, minutes=mm)
        return timezone(-delta if sign == "-" else delta)
    try:
        from zoneinfo import ZoneInfo
        return ZoneInfo(s)
    except Exception as e:  # noqa: BLE001 — no tz database (Windows without tzdata) or a bad name
        raise ManifestError(f"--tz {name!r} is not a time zone this computer knows ({type(e).__name__}). "
                            "Use an offset such as +08:00 instead.") from e


def parse_time(text: str, tz: Optional[tzinfo], where: str) -> datetime:
    """A log time -> an aware UTC datetime. A trailing Z or an offset wins over --tz."""
    s = text.strip()
    try:
        if s.endswith(("Z", "z")) or re.search(r"[+-]\d{2}:?\d{2}$", s[10:]):
            d = datetime.fromisoformat(s[:-1] + "+00:00" if s[-1] in "Zz" else s)
            return d.astimezone(timezone.utc)
    except ValueError:
        pass
    for fmt in _TIME_FORMATS:
        try:
            d = datetime.strptime(s, fmt)
            break
        except ValueError:
            continue
    else:
        raise ManifestError(f"{where}: {text!r} is not a time (use YYYY-MM-DD HH:MM:SS)")
    d = d.replace(tzinfo=tz) if tz is not None else d.astimezone()     # naive = local time of this computer
    return d.astimezone(timezone.utc)


def _iso(d: datetime) -> str:
    return d.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# --------------------------------------------------------------------------- the log
def canonical_class(text: str) -> Optional[str]:
    return _CLASS_KEY.get(re.sub(r"[^a-z]", "", text.lower()))


def _ip(text: str, where: str) -> str:
    try:
        return str(ipaddress.IPv4Address(text.strip()))
    except ValueError as e:
        raise ManifestError(f"{where}: {text.strip()!r} is not an IPv4 address") from e


def parse_log(text: str, tz: Optional[tzinfo]) -> list[Window]:
    out: list[Window] = []
    for n, raw in enumerate(text.splitlines(), start=1):
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        where = f"line {n}"
        parts = [p.strip() for p in line.split(",")]
        if len(parts) != 5:
            raise ManifestError(f"{where}: expected 5 fields (class, from, to, start, end), found {len(parts)}")
        label = canonical_class(parts[0])
        if label is None:
            raise ManifestError(f"{where}: {parts[0]!r} is not a class. Use one of: {', '.join(CLASSES)}")
        src = _ip(parts[1], where)
        dst = [_ip(d, where) for d in parts[2].split(";") if d.strip()]
        if not dst:
            raise ManifestError(f"{where}: no target address")
        start, end = parse_time(parts[3], tz, where), parse_time(parts[4], tz, where)
        if end <= start:
            raise ManifestError(f"{where}: the end ({parts[4]}) is not after the start ({parts[3]})")
        out.append(Window(n, label, src, dst, start, end))
    if not out:
        raise ManifestError("the attack log has no windows")
    return out


# --------------------------------------------------------------------------- the capture's span
PCAP_MAGIC = {b"\xd4\xc3\xb2\xa1": ("<", 1e-6), b"\xa1\xb2\xc3\xd4": (">", 1e-6),
              b"\x4d\x3c\xb2\xa1": ("<", 1e-9), b"\xa1\xb2\x3c\x4d": (">", 1e-9)}
PCAPNG_SHB = 0x0A0D0D0A


@dataclass
class CaptureSpan:
    first: datetime
    last: datetime
    packets: int


def capture_span(path: str | Path) -> CaptureSpan:
    """First and last packet time of a classic pcap or a pcapng file, and its packet count."""
    p = Path(path)
    with p.open("rb") as fh:
        head = fh.read(4)
        fh.seek(0)
        if head in PCAP_MAGIC:
            stamps = _pcap_stamps(fh)
        elif len(head) == 4 and struct.unpack("<I", head)[0] == PCAPNG_SHB:
            stamps = _pcapng_stamps(fh)
        else:
            raise ManifestError(f"{p.name} is not a pcap or pcapng file")
    if not stamps[2]:
        raise ManifestError(f"{p.name} holds no packets")
    to_dt = lambda t: datetime.fromtimestamp(t, tz=timezone.utc)   # noqa: E731
    return CaptureSpan(to_dt(stamps[0]), to_dt(stamps[1]), stamps[2])


def _pcap_stamps(fh) -> tuple[float, float, int]:
    order, unit = PCAP_MAGIC[fh.read(4)]
    fh.read(20)
    first = last = None
    n = 0
    while True:
        rec = fh.read(16)
        if len(rec) < 16:
            break
        sec, frac, incl, _ = struct.unpack(order + "IIII", rec)
        t = sec + frac * unit
        first = t if first is None else first
        last = t
        n += 1
        fh.seek(incl, 1)
    return (first or 0.0), (last or 0.0), n


def _pcapng_stamps(fh) -> tuple[float, float, int]:
    order, resol = "<", []
    first = last = None
    n = 0
    while True:
        head = fh.read(8)
        if len(head) < 8:
            break
        btype_raw = head[:4]
        if struct.unpack("<I", btype_raw)[0] == PCAPNG_SHB:       # a section: byte order may change
            bom = fh.read(4)
            order = "<" if bom == b"\x4d\x3c\x2b\x1a" else ">"
            total = struct.unpack(order + "I", head[4:])[0]
            resol = []
            fh.seek(total - 12, 1)
            continue
        btype, total = struct.unpack(order + "II", head)
        if total < 12:
            break
        body = fh.read(total - 8)
        if btype == 1:                                              # interface description
            resol.append(_if_tsresol(body, order))
        elif btype in (6, 2) and len(body) >= 12:                   # enhanced / obsolete packet block
            if btype == 6:
                iface, hi, lo = struct.unpack(order + "III", body[:12])
            else:
                iface, _, hi, lo = struct.unpack(order + "HHII", body[:12])
            unit = resol[iface] if iface < len(resol) else 1e-6
            t = ((hi << 32) | lo) * unit
            first = t if first is None else first
            last = t
            n += 1
    return (first or 0.0), (last or 0.0), n


def _if_tsresol(body: bytes, order: str) -> float:
    i = 8                                                           # linktype, reserved, snaplen
    while i + 4 <= len(body) - 4:
        code, length = struct.unpack(order + "HH", body[i:i + 4])
        if code == 0:
            break
        if code == 9 and length >= 1:
            v = body[i + 4]
            return 2.0 ** -(v & 0x7F) if v & 0x80 else 10.0 ** -v
        i += 4 + length + (-length % 4)
    return 1e-6


# --------------------------------------------------------------------------- the manifest
def build(windows: list[Window], *, run_id: Optional[str] = None, purpose: str = "benchmark",
          attacker: Optional[str] = None, span: Optional[CaptureSpan] = None, capture_name: Optional[str] = None) -> Result:
    if purpose not in ("benchmark", "training"):
        raise ManifestError("--purpose must be benchmark or training")
    warnings: list[str] = []
    attack_srcs = sorted({w.src for w in windows if w.label != BENIGN})
    if attacker:
        attacker = _ip(attacker, "--attacker")
    elif len(attack_srcs) > 1:
        raise ManifestError(f"the attacks come from several machines ({', '.join(attack_srcs)}). "
                            "Name the attacker with --attacker")
    else:
        attacker = attack_srcs[0] if attack_srcs else ""
    benign_srcs = {w.src for w in windows if w.label == BENIGN}
    if attacker and attacker in benign_srcs:
        warnings.append(f"{attacker} sends both benign traffic and attacks: its flows outside the attack windows "
                        "are labelled Benign only where a Benign window covers them")

    for i, a in enumerate(windows):
        for b in windows[i + 1:]:
            if a.label != b.label and a.src == b.src and set(a.dst) & set(b.dst) and a.start < b.end and b.start < a.end:
                warnings.append(f"lines {a.line} and {b.line} overlap in time between the same machines "
                                f"({a.label} and {b.label}): those flows will be dropped as ambiguous")
    if span is not None:
        for w in windows:
            if w.end < span.first or w.start > span.last:
                warnings.append(f"line {w.line} ({w.label}) is entirely outside the capture "
                                f"({_iso(span.first)} to {_iso(span.last)}): check the clock or the time zone")
            elif w.start < span.first - timedelta(seconds=1) or w.end > span.last + timedelta(seconds=5):
                warnings.append(f"line {w.line} ({w.label}) runs past the capture "
                                f"({_iso(span.first)} to {_iso(span.last)})")
    if not any(w.label != BENIGN for w in windows):
        warnings.append("there are no attack windows: accuracy will only cover Benign")
    if not any(w.label == BENIGN for w in windows):
        warnings.append("there is no Benign window: no benign flows will be labelled, so false alarms cannot be measured")

    classes_seen: list[str] = []
    for w in windows:
        if w.label not in classes_seen:
            classes_seen.append(w.label)
    now = datetime.now(timezone.utc)
    manifest: dict = {
        "lab_run_id": run_id or f"vm-run-{now:%Y%m%d-%H%M%S}",
        "source": "manual",
        "generator": "scripts/make_manifest.py",
        "created_at": _iso(now),
        "purpose": purpose,
        "scenario_set": classes_seen,
        "hosts": {"attacker": attacker} if attacker else {},
        "windows": [w.to_json() for w in windows],
    }
    if span is not None:
        manifest["capture"] = {"file": capture_name, "start": _iso(span.first), "end": _iso(span.last),
                               "packets": span.packets}
    return Result(manifest, warnings)


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Turn an attack log into AgentMeter's manifest.json (the ground truth).")
    ap.add_argument("log", help="the attack log (class, from, to, start, end per line)")
    ap.add_argument("-o", "--out", default="manifest.json", help="where to write the manifest (default manifest.json)")
    ap.add_argument("--pcap", help="the capture, to check every window falls inside it")
    ap.add_argument("--tz", help="time zone of the log's times (default: this computer's), e.g. +08:00 or UTC")
    ap.add_argument("--attacker", help="the attacker's address, when the attacks come from several machines")
    ap.add_argument("--purpose", default="benchmark", choices=("benchmark", "training"),
                    help="benchmark (default) or training: training captures are never benchmarked on")
    ap.add_argument("--run-id", help="a name for this capture (default vm-run-<UTC time>)")
    ap.add_argument("--strict", action="store_true", help="treat warnings as errors")
    a = ap.parse_args(argv)
    try:
        windows = parse_log(Path(a.log).read_text(encoding="utf-8-sig"), parse_tz(a.tz))
        span = capture_span(a.pcap) if a.pcap else None
        res = build(windows, run_id=a.run_id, purpose=a.purpose, attacker=a.attacker, span=span,
                    capture_name=Path(a.pcap).name if a.pcap else None)
    except (ManifestError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    for w in res.warnings:
        print(f"warning: {w}", file=sys.stderr)
    if res.warnings and a.strict:
        print("error: warnings with --strict, nothing written", file=sys.stderr)
        return 1
    Path(a.out).write_text(json.dumps(res.manifest, indent=2) + "\n", encoding="utf-8")
    m = res.manifest
    attacks = sum(1 for w in m["windows"] if w["class"] != BENIGN)
    print(f"wrote {a.out}: {len(m['windows'])} windows ({attacks} attack, {len(m['windows']) - attacks} benign), "
          f"purpose {m['purpose']}, run {m['lab_run_id']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
