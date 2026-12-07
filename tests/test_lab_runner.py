"""Live lab, Phase 2: scenarios, the run schedule and the ground-truth counting (no Docker needed).

* scenarios.yaml holds the six classes as fixed commands, with no way to inject a target.
* The planner keeps attacks in file order, apart by at least the minimum gap, inside the
  warm-up and cool-down, and refuses runs that do not fit.
* The pcap reader, window counting, log slicing, CPU and tcpdump parsing that fill the
  manifest are correct on small synthetic inputs.
"""
from __future__ import annotations

import copy
import importlib
import socket
import struct
import sys

import pytest

from agentmeter.config import PROJECT_ROOT

LAB = PROJECT_ROOT / "lab"


@pytest.fixture(scope="module")
def runner():
    sys.path.insert(0, str(LAB))
    try:
        yield importlib.import_module("runner")
    finally:
        sys.path.remove(str(LAB))


@pytest.fixture(scope="module")
def sc(runner):
    return runner.load_scenarios()


# ------------------------------------------------------------------ scenarios

def test_scenarios_cover_the_six_lab_classes(runner, sc):
    classes = {sc["benign"]["class"]} | {a["class"] for a in sc["attacks"]}
    assert classes == runner.CLASSES
    assert [a["id"] for a in sc["attacks"]] == ["port_scan", "brute_force", "http_flood", "slow_dos", "web_attack"]


def test_scenario_commands_stay_inside_the_lab(sc):
    for a in sc["attacks"]:
        assert a["src"] == sc["hosts"]["attacker"]
        for arg in a["command"]:
            for token in arg.replace("//", " ").replace("/", " ").replace(":", " ").split():
                if token.count(".") == 3 and token.replace(".", "").isdigit():
                    assert token.startswith("10.77.0."), f"{a['id']} targets {token}"


def test_flood_rate_and_time_stay_within_the_script_caps(sc):
    flood = next(a for a in sc["attacks"] if a["id"] == "http_flood")
    cmd = flood["command"]
    assert float(cmd[cmd.index("--rate") + 1]) <= 300
    assert float(cmd[cmd.index("--seconds") + 1]) < flood["window_s"]


@pytest.mark.parametrize("change, message", [
    (lambda d: d["attacks"][0].update(command=["nmap", "{target}"]), "placeholders"),
    (lambda d: d["attacks"][0].update(dst=["8.8.8.8"]), "dst"),
    (lambda d: d["attacks"][0].update({"class": "Ransomware"}), "class"),
    (lambda d: d["attacks"][0].update(src="10.77.0.20"), "src"),
    (lambda d: d["attacks"][1].update(id="port_scan"), "unique"),
    (lambda d: d["attacks"][0].update(window_s=600), "window_s"),
    (lambda d: d["hosts"].update(attacker="192.168.1.5"), "inside"),
])
def test_validation_refuses_unsafe_scenarios(runner, sc, change, message):
    bad = copy.deepcopy(sc)
    change(bad)
    with pytest.raises(runner.ScenarioError, match=message):
        runner.validate_scenarios(bad)


def test_benign_command_fills_only_length_and_seed(runner, sc):
    cmd = runner.benign_command(sc, 237, 7)
    assert "237" in cmd and "7" in cmd
    assert not any("{" in x for x in cmd)


def test_stamped_command_bounds_and_quotes_the_tool(runner):
    sh = runner.stamped(["sqlmap", "-u", "http://10.77.0.10/a?q=x y"], 60)
    assert sh[:2] == ["sh", "-c"]
    assert "timeout -k 5 -s INT 60 sqlmap -u 'http://10.77.0.10/a?q=x y'" in sh[2]
    start, end, body = runner.parse_stamped("1765000000.100\nhello\nworld\n\n1765000010.500\n")
    assert (start, end, body) == (1765000000.1, 1765000010.5, "hello\nworld")
    assert runner.parse_stamped("no stamps") == (None, None, "no stamps")


# ------------------------------------------------------------------ planning

def test_three_attacks_in_four_minutes_keep_order_gaps_and_margins(runner, sc):
    windows = runner.plan(sc, ["web_attack", "port_scan", "brute_force"], 4)
    assert [w.scenario for w in windows] == ["port_scan", "brute_force", "web_attack"]
    s = sc["schedule"]
    assert windows[0].start_s == s["warmup_s"]
    assert windows[-1].end_s == pytest.approx(240 - s["cooldown_s"])
    for a, b in zip(windows, windows[1:]):
        assert b.start_s - a.end_s >= s["min_gap_s"]


def test_one_attack_sits_in_the_middle(runner, sc):
    (w,) = runner.plan(sc, ["http_flood"], 3)
    assert w.start_s - 0 == pytest.approx(180 - w.end_s - 0, abs=sc["schedule"]["cooldown_s"])
    assert w.end_s - w.start_s == 40


def test_normal_traffic_only_run_has_no_windows(runner, sc):
    assert runner.plan(sc, [], 3) == []


@pytest.mark.parametrize("attacks, length, message", [
    (["port_scan", "brute_force", "web_attack"], 3, "Choose 4 minutes"),
    (["port_scan", "port_scan"], 4, "once"),
    (["nmap"], 4, "unknown"),
    (["port_scan", "brute_force", "http_flood", "slow_dos"], 5, "at most 3"),
    (["port_scan"], 7, "length"),
])
def test_plans_that_do_not_fit_are_refused(runner, sc, attacks, length, message):
    with pytest.raises(runner.PlanError, match=message):
        runner.plan(sc, attacks, length)


def test_every_choice_of_up_to_three_attacks_fits_some_length(runner, sc):
    from itertools import combinations
    ids = [a["id"] for a in sc["attacks"]]
    for n in (1, 2, 3):
        for combo in combinations(ids, n):
            assert runner.min_length(sc, combo) is not None, combo


# ------------------------------------------------------------------ pcap and counting

def _pcap(packets, nanos=False):
    magic = 0xA1B23C4D if nanos else 0xA1B2C3D4
    out = struct.pack("<IHHiIII", magic, 2, 4, 0, 0, 65535, 1)
    for ts, src, dst, proto, sport, dport in packets:
        l4 = struct.pack("!HH", sport, dport) + b"\0" * 16
        ip = bytes([0x45, 0]) + struct.pack("!H", 20 + len(l4)) + b"\0" * 5 + bytes([proto]) + b"\0\0" \
            + socket.inet_aton(src) + socket.inet_aton(dst)
        frame = b"\x02" * 12 + b"\x08\x00" + ip + l4
        sec = int(ts)
        frac = round((ts - sec) * (1e9 if nanos else 1e6))
        out += struct.pack("<IIII", sec, frac, len(frame), len(frame)) + frame
    arp = b"\x02" * 12 + b"\x08\x06" + b"\0" * 28
    out += struct.pack("<IIII", 1, 0, len(arp), len(arp)) + arp
    return out


PKTS = [
    (100.0, "10.77.0.20", "10.77.0.10", 6, 40000, 80),   # benign web
    (100.5, "10.77.0.10", "10.77.0.20", 6, 80, 40000),   # benign web reply, same connection
    (101.0, "10.77.0.20", "10.77.0.12", 6, 40001, 22),   # benign ssh
    (130.0, "10.77.0.66", "10.77.0.12", 6, 50000, 22),   # scan window
    (131.0, "10.77.0.66", "10.77.0.10", 6, 50000, 443),  # scan window, second host
    (175.0, "10.77.0.12", "10.77.0.66", 6, 22, 50000),   # trailing reply inside grace
    (200.0, "10.77.0.66", "10.77.0.12", 6, 50001, 22),   # attacker outside every window
    (140.0, "10.77.0.10", "10.77.0.11", 6, 41000, 3000),  # proxy to the shop: no window
]


@pytest.mark.parametrize("nanos", [False, True])
def test_pcap_reader_reads_ipv4_and_skips_the_rest(runner, tmp_path, nanos):
    path = tmp_path / "c.pcap"
    path.write_bytes(_pcap(PKTS, nanos))
    got = list(runner.read_pcap(path))
    assert len(got) == len(PKTS)
    assert got[0][1:] == ("10.77.0.20", "10.77.0.10", 6, 40000, 80)
    assert got[0][0] == pytest.approx(100.0)


def test_pcap_reader_refuses_other_files(runner, tmp_path):
    path = tmp_path / "x.pcap"
    path.write_bytes(b"not a capture at all, sorry")
    with pytest.raises(ValueError):
        list(runner.read_pcap(path))


def test_windows_count_packets_connections_and_strays(runner):
    windows = [
        {"scenario": "benign", "src": "10.77.0.20", "dst": ["10.77.0.10", "10.77.0.12"], "start": 90, "end": 300},
        {"scenario": "port_scan", "src": "10.77.0.66", "dst": ["10.77.0.12", "10.77.0.10"], "start": 129.5, "end": 171},
    ]
    counts, stray = runner.count_windows(PKTS, windows, "10.77.0.66")
    assert counts["benign"] == {"packets": 3, "connections": 2}
    assert counts["port_scan"] == {"packets": 3, "connections": 2}
    assert stray == 1


# ------------------------------------------------------------------ logs and facts

def test_eve_and_nginx_slices_keep_only_the_run(runner):
    eve = [{"timestamp": "2026-12-07T10:00:00.000000+0000", "event_type": "alert", "src_ip": "10.77.0.66", "dest_ip": "10.77.0.10"},
           {"timestamp": "2026-12-07T10:10:00.000000+0000", "event_type": "alert"},
           {"timestamp": "garbage"}]
    start = runner.parse_eve_time("2026-12-07T09:59:00.000000+0000")
    end = runner.parse_eve_time("2026-12-07T10:05:00.000000+0000")
    assert len(runner.slice_eve(eve, start, end)) == 1
    windows = [{"scenario": "web_attack", "src": "10.77.0.66", "dst": ["10.77.0.10"], "start": start, "end": end}]
    assert runner.alerts_per_window(eve, windows) == {"web_attack": 1}
    rows = [{"msec": str(start + 10)}, {"msec": str(end + 60)}, {"msec": "x"}]
    assert len(runner.slice_nginx(rows, start, end)) == 1


def test_tcpdump_log_cpu_and_drops(runner):
    log = "tcpdump: listening on lab-br\n12345 packets captured\n12400 packets received by filter\n3 packets dropped by kernel\n"
    assert runner.parse_tcpdump_log(log) == {"packets": 12345, "dropped": 3, "received_by_filter": 12400}
    cpu = ["1 cpu 100 0 100 800 0 0 0 0 0 0", "6 cpu 150 0 150 900 0 0 0 0 0 0", "11 cpu 250 0 250 1000 0 0 0 0 0 0"]
    mean, peak = runner.cpu_load(cpu)
    assert (mean, peak) == (round((0.5 + 2 / 3) / 2, 3), round(2 / 3, 3))
    assert runner.cpu_load([]) == (None, None)
    events = [{"event_type": "stats", "stats": {"capture": {"kernel_drops": 0}}},
              {"event_type": "stats", "stats": {"capture": {"kernel_drops": 4}}}]
    assert runner.suricata_kernel_drops(events) == 4


def test_compare_flags_counts_that_moved_too_far(runner):
    a = {"counts": {"port_scan": {"packets": 2000, "connections": 2048, "alerts": 0}}}
    b = {"counts": {"port_scan": {"packets": 2100, "connections": 2048, "alerts": 0}}}
    rows, ok = runner.compare_manifests(a, b)
    assert ok and len(rows) == 3
    b["counts"]["port_scan"]["packets"] = 1000
    _, ok = runner.compare_manifests(a, b)
    assert not ok


def test_run_ids_and_times(runner):
    from datetime import datetime, timezone
    rid = runner.new_run_id(datetime(2026, 12, 7, 10, 15, tzinfo=timezone.utc))
    assert rid.startswith("lab_20261207_101500_") and len(rid) == len("lab_20261207_101500_ab12")
    assert runner.iso(0) == "1970-01-01T00:00:00.000000Z"


def test_purpose_must_be_benchmark_or_training(runner, sc):
    with pytest.raises(runner.PlanError):
        runner.LabRun(["port_scan"], 3, purpose="testing", scenarios=sc)
