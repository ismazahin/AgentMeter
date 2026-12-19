"""scripts/make_manifest.py: a hand-kept attack log -> the manifest.json AgentMeter labels with.

Parsing and its errors, time zones, the ATT&CK tags, the attacker, the capture's span from tiny
generated pcap and pcapng files, the warnings, the command line, and a round trip: the written
manifest loads through agentmeter.ingest.lab and labels flows. Standard library + pandas only.
"""
from __future__ import annotations

import importlib.util
import json
import struct
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pandas as pd
import pytest

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("make_manifest", ROOT / "scripts" / "make_manifest.py")
mm = importlib.util.module_from_spec(_spec)
sys.modules["make_manifest"] = mm
_spec.loader.exec_module(mm)

UTC8 = mm.parse_tz("+08:00")
LOG = """\
# class, from, to, start, end
Benign,      192.168.56.30, 192.168.56.20, 2026-12-20 12:55:00, 2026-12-20 13:30:00
port scan,   192.168.56.10, 192.168.56.20, 2026-12-20 13:00:00, 2026-12-20 13:02:00
Brute Force, 192.168.56.10, 192.168.56.20, 2026-12-20 13:05:00, 2026-12-20 13:10:00   # hydra
http-flood,  192.168.56.10, 192.168.56.20;192.168.56.21, 2026-12-20 13:13, 2026-12-20 13:15
"""


# --------------------------------------------------------------------------- parsing
def test_parses_classes_hosts_and_times():
    ws = mm.parse_log(LOG, UTC8)
    assert [w.label for w in ws] == ["Benign", "Port Scan", "Brute Force", "HTTP Flood"]
    assert ws[3].dst == ["192.168.56.20", "192.168.56.21"]
    assert ws[1].start == datetime(2026, 12, 20, 5, 0, tzinfo=timezone.utc)      # 13:00 at +08:00
    assert ws[3].end == datetime(2026, 12, 20, 5, 15, tzinfo=timezone.utc)
    assert ws[2].line == 4


@pytest.mark.parametrize("line, msg", [
    ("Benign, 192.168.56.30, 192.168.56.20, 2026-12-20 12:55:00", "expected 5 fields"),
    ("DDoS, 192.168.56.30, 192.168.56.20, 2026-12-20 12:55, 2026-12-20 13:00", "is not a class"),
    ("Benign, 192.168.56.300, 192.168.56.20, 2026-12-20 12:55, 2026-12-20 13:00", "not an IPv4"),
    ("Benign, 192.168.56.30, 192.168.56.20, 20/12/2026 12:55, 2026-12-20 13:00", "is not a time"),
    ("Benign, 192.168.56.30, 192.168.56.20, 2026-12-20 13:00, 2026-12-20 12:55", "is not after"),
])
def test_bad_lines_name_the_line(line, msg):
    with pytest.raises(mm.ManifestError, match=msg) as e:
        mm.parse_log("# header\n\n" + line + "\n", UTC8)
    assert "line 3" in str(e.value)


def test_empty_log_is_an_error():
    with pytest.raises(mm.ManifestError, match="no windows"):
        mm.parse_log("# nothing\n\n", UTC8)


def test_time_zones():
    assert mm.parse_time("2026-12-20 13:00:00Z", UTC8, "x") == datetime(2026, 12, 20, 13, 0, tzinfo=timezone.utc)
    assert mm.parse_time("2026-12-20 13:00:00+02:00", UTC8, "x") == datetime(2026, 12, 20, 11, 0, tzinfo=timezone.utc)
    assert mm.parse_time("2026-12-20T13:00", mm.parse_tz("UTC"), "x") == datetime(2026, 12, 20, 13, 0, tzinfo=timezone.utc)
    assert mm.parse_time("2026-12-20 13:00", mm.parse_tz("-0530"), "x") == datetime(2026, 12, 20, 18, 30, tzinfo=timezone.utc)
    local = mm.parse_time("2026-12-20 13:00", None, "x")                     # this computer's zone
    assert local == datetime(2026, 12, 20, 13, 0).astimezone().astimezone(timezone.utc)


def test_unknown_zone_name_says_what_to_do():
    with pytest.raises(mm.ManifestError, match="offset"):
        mm.parse_tz("Not/AZone")


# --------------------------------------------------------------------------- the manifest
def test_manifest_shape_and_attack_tags():
    res = mm.build(mm.parse_log(LOG, UTC8), run_id="vm-run-test", purpose="training")
    m = res.manifest
    assert m["lab_run_id"] == "vm-run-test" and m["purpose"] == "training" and m["source"] == "manual"
    assert m["hosts"] == {"attacker": "192.168.56.10"}
    assert m["scenario_set"] == ["Benign", "Port Scan", "Brute Force", "HTTP Flood"]
    w = {x["class"]: x for x in m["windows"]}
    assert "technique" not in w["Benign"]
    assert w["Port Scan"]["technique"] == {"id": "T1046", "name": "Network Service Discovery"}
    assert w["Brute Force"]["technique"]["id"] == "T1110.001"
    assert w["HTTP Flood"]["technique"]["id"] == "T1499.002"
    assert w["Port Scan"]["start"] == "2026-12-20T05:00:00Z" and w["Port Scan"]["dst"] == ["192.168.56.20"]
    assert res.warnings == []


def test_every_attack_class_has_a_technique():
    assert set(mm.ATTACK_TECHNIQUE) == set(mm.CLASSES) - {"Benign"}
    assert mm.ATTACK_TECHNIQUE["Slow DoS"][0] == "T1499.002" and mm.ATTACK_TECHNIQUE["Web Attack"][0] == "T1190"


def test_several_attackers_need_the_option():
    log = LOG + "Web Attack, 192.168.56.11, 192.168.56.20, 2026-12-20 13:18, 2026-12-20 13:24\n"
    with pytest.raises(mm.ManifestError, match="--attacker"):
        mm.build(mm.parse_log(log, UTC8))
    res = mm.build(mm.parse_log(log, UTC8), attacker="192.168.56.11")
    assert res.manifest["hosts"]["attacker"] == "192.168.56.11"


def test_overlap_and_missing_class_warnings():
    log = ("Port Scan, 10.0.0.1, 10.0.0.2, 2026-12-20 13:00, 2026-12-20 13:05\n"
           "Brute Force, 10.0.0.1, 10.0.0.2, 2026-12-20 13:04, 2026-12-20 13:08\n")
    res = mm.build(mm.parse_log(log, UTC8))
    assert any("overlap" in w and "lines 1 and 2" in w for w in res.warnings)
    assert any("no Benign window" in w for w in res.warnings)


# --------------------------------------------------------------------------- the capture's span
T0 = datetime(2026, 12, 20, 4, 54, tzinfo=timezone.utc).timestamp()     # 12:54 at +08:00
T1 = datetime(2026, 12, 20, 5, 31, tzinfo=timezone.utc).timestamp()     # 13:31


def write_pcap(path: Path, stamps: list[float], order: str = "<", nano: bool = False) -> None:
    magic = 0xA1B23C4D if nano else 0xA1B2C3D4
    data = struct.pack(order + "IHHiIII", magic, 2, 4, 0, 0, 65535, 1)
    for t in stamps:
        pkt = b"\x00" * 60
        sec = int(t)
        frac = round((t - sec) * (1e9 if nano else 1e6))
        data += struct.pack(order + "IIII", sec, frac, len(pkt), len(pkt)) + pkt
    path.write_bytes(data)


def _block(btype: int, body: bytes, order: str = "<") -> bytes:
    body += b"\x00" * (-len(body) % 4)
    total = len(body) + 12
    return struct.pack(order + "II", btype, total) + body + struct.pack(order + "I", total)


def write_pcapng(path: Path, stamps: list[float], tsresol: int | None = None, order: str = "<") -> None:
    shb = struct.pack(order + "IHHq", 0x1A2B3C4D, 1, 0, -1)
    opts = b""
    if tsresol is not None:
        opts = struct.pack(order + "HH", 9, 1) + bytes([tsresol]) + b"\x00\x00\x00" + struct.pack(order + "HH", 0, 0)
    idb = struct.pack(order + "HHI", 1, 0, 65535) + opts
    unit = 10.0 ** -(tsresol if tsresol is not None else 6)
    data = _block(0x0A0D0D0A, shb, order) + _block(1, idb, order)
    for t in stamps:
        ts = round(t / unit)
        pkt = b"\x00" * 42
        data += _block(6, struct.pack(order + "IIIII", 0, ts >> 32, ts & 0xFFFFFFFF, len(pkt), len(pkt)) + pkt, order)
    path.write_bytes(data)


@pytest.mark.parametrize("writer", [
    lambda p, s: write_pcap(p, s),
    lambda p, s: write_pcap(p, s, order=">"),
    lambda p, s: write_pcap(p, s, nano=True),
    lambda p, s: write_pcapng(p, s),
    lambda p, s: write_pcapng(p, s, tsresol=9),
    lambda p, s: write_pcapng(p, s, order=">"),
], ids=["pcap-le", "pcap-be", "pcap-nano", "pcapng", "pcapng-ns", "pcapng-be"])
def test_capture_span(tmp_path, writer):
    p = tmp_path / "cap"
    writer(p, [T0, T0 + 10.25, T1])
    span = mm.capture_span(p)
    assert span.packets == 3
    assert abs(span.first.timestamp() - T0) < 1e-3 and abs(span.last.timestamp() - T1) < 1e-3


def test_not_a_capture(tmp_path):
    p = tmp_path / "x.pcap"
    p.write_bytes(b"hello world, not a capture")
    with pytest.raises(mm.ManifestError, match="not a pcap"):
        mm.capture_span(p)


def test_windows_outside_the_capture_warn(tmp_path):
    p = tmp_path / "c.pcap"
    write_pcap(p, [T0 + 120, T1 - 600])            # 12:56 to 13:21: misses the start of Benign and HTTP Flood
    res = mm.build(mm.parse_log(LOG, UTC8), span=mm.capture_span(p), capture_name="c.pcap")
    assert res.manifest["capture"]["packets"] == 2 and res.manifest["capture"]["file"] == "c.pcap"
    text = " ".join(res.warnings)
    assert "line 2 (Benign) runs past" in text
    late = "Web Attack, 192.168.56.10, 192.168.56.20, 2026-12-20 14:00, 2026-12-20 14:05\n"
    res = mm.build(mm.parse_log(LOG + late, UTC8), span=mm.capture_span(p))
    assert any("entirely outside" in w for w in res.warnings)


# --------------------------------------------------------------------------- the command line
def test_cli_writes_the_manifest(tmp_path, capsys):
    log = tmp_path / "attack_log.txt"
    log.write_text(LOG, encoding="utf-8")
    cap = tmp_path / "capture.pcap"
    write_pcap(cap, [T0, T1])
    out = tmp_path / "manifest.json"
    assert mm.main([str(log), "--pcap", str(cap), "--tz", "+08:00", "-o", str(out), "--run-id", "r1"]) == 0
    m = json.loads(out.read_text())
    assert m["lab_run_id"] == "r1" and len(m["windows"]) == 4 and m["capture"]["packets"] == 2
    assert "4 windows (3 attack, 1 benign)" in capsys.readouterr().out


def test_cli_errors_and_strict(tmp_path, capsys):
    log = tmp_path / "bad.txt"
    log.write_text("Nope, 1.2.3.4, 1.2.3.5, 2026-12-20 13:00, 2026-12-20 13:01\n", encoding="utf-8")
    assert mm.main([str(log), "-o", str(tmp_path / "m.json")]) == 2
    assert "is not a class" in capsys.readouterr().err
    log.write_text("Port Scan, 1.2.3.4, 1.2.3.5, 2026-12-20 13:00, 2026-12-20 13:01\n", encoding="utf-8")
    assert mm.main([str(log), "-o", str(tmp_path / "m.json"), "--strict"]) == 1
    assert not (tmp_path / "m.json").exists()


# --------------------------------------------------------------------------- round trip through the labeller
def test_round_trip_labels_flows():
    from agentmeter.ingest import lab

    m = mm.build(mm.parse_log(LOG, UTC8)).manifest
    windows, attacker = lab.windows_from_manifest(m)
    assert attacker == "192.168.56.10" and len(windows) == 4

    def flow(fid, src, dst, utc_hm):
        t = datetime(2026, 12, 20, *utc_hm, tzinfo=timezone.utc).timestamp()
        return {"flow_id": fid, "src_ip": src, "dst_ip": dst, "Flow Duration": 2_000_000,
                "timestamp": datetime.fromtimestamp(t).strftime(lab.FLOW_TS_FORMAT)}   # local time, as CICFlowMeter
    flows = pd.DataFrame([
        flow("a", "192.168.56.10", "192.168.56.20", (5, 1)),     # Port Scan window
        flow("b", "192.168.56.20", "192.168.56.10", (5, 7)),     # Brute Force, reverse direction
        flow("c", "192.168.56.10", "192.168.56.21", (5, 14)),    # HTTP Flood, second victim
        flow("d", "192.168.56.30", "192.168.56.20", (5, 20)),    # Benign
        flow("e", "192.168.56.10", "192.168.56.20", (5, 40)),    # attacker outside every window
    ])
    r = lab.label_flows(flows, m)
    got = dict(zip(r.labels["flow_id"], r.labels["label"]))
    assert got == {"a": "Port Scan", "b": "Brute Force", "c": "HTTP Flood", "d": "Benign"}
    assert r.excluded == {lab.EXCL_STRAY_ATTACKER: 1}


def test_the_attack_map_matches_the_app():
    """make_manifest.py stays standalone, so its ATT&CK map is a copy: it must match the package's
    and the web app's."""
    import re as _re
    from agentmeter.ingest import lab
    assert {k: tuple(v) for k, v in mm.ATTACK_TECHNIQUE.items()} == lab.ATTACK_TECHNIQUE
    assert lab.class_with_technique("Brute Force") == "Brute Force · T1110.001" and lab.class_with_technique("Benign") == "Benign"
    core = (ROOT / "web" / "js" / "core.js").read_text(encoding="utf-8")
    web = dict((c, (i, n)) for c, i, n in _re.findall(r'"([A-Za-z ]+)": \["(T[\d.]+)", "([^"]+)"\]', core))
    assert web == lab.ATTACK_TECHNIQUE
