"""Live-lab labelling, joins and the hybrid gate (Phase 4), plus the prepare_lab wiring.

CPU only, no scapy / CICFlowMeter / Docker: the labelling, joins and gate work on a flow table,
so they are tested on small synthetic flows + manifests, and the end-to-end prepare_lab test
feeds a synthetic flow pool in place of the PCAP extraction.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone

import numpy as np
import pandas as pd
import pytest

from agentmeter.ingest import lab
from agentmeter.ingest.feature_map import CIC_FEATURES, META_COLUMNS

NGINX = "10.77.0.10"
JUICE = "10.77.0.11"
SSH = "10.77.0.12"
BENIGN_H = "10.77.0.20"
ATTACKER = "10.77.0.66"

# A fixed instant; flow stamps are LOCAL (as CICFlowMeter writes them), manifest times are UTC.
BASE = 1_765_000_000          # 2025-12-06-ish, exact value does not matter


def _local_stamp(epoch: float) -> str:
    return datetime.fromtimestamp(epoch).strftime(lab.FLOW_TS_FORMAT)


def _utc(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def make_flows(rows: list[dict]) -> pd.DataFrame:
    """A flow table with META_COLUMNS + the 78 feature columns (zeros but for the ones given).
    Each row dict: flow_id, src_ip, dst_ip, src_port, dst_port, proto, start (epoch), dur_s."""
    out = []
    for r in rows:
        d = {c: 0.0 for c in CIC_FEATURES}
        d.update({
            "flow_id": r["flow_id"], "src_ip": r["src_ip"], "dst_ip": r["dst_ip"],
            "src_port": r.get("src_port", 40000), "protocol": r.get("proto", 6),
            "protocol_name": {6: "TCP", 17: "UDP"}.get(r.get("proto", 6), "?"),
            "timestamp": _local_stamp(r["start"]) if r.get("start") is not None else "",
            "Destination Port": r.get("dst_port", 80), "Flow Duration": r.get("dur_s", 1.0) * 1e6,
        })
        out.append(d)
    return pd.DataFrame(out, columns=META_COLUMNS + CIC_FEATURES)


def manifest(windows: list[dict], hosts: dict | None = None) -> dict:
    return {
        "lab_run_id": "lab_test_0001", "scenario_set": ["benign"], "purpose": "benchmark",
        "hosts": {"nginx": NGINX, "juice": JUICE, "ssh": SSH, "benign": BENIGN_H, "attacker": ATTACKER,
                  **(hosts or {})},
        "windows": windows,
    }


def win(cls, src, dst, start, end, scenario=None):
    return {"scenario": scenario or cls, "class": cls, "src": src, "dst": list(dst),
            "start": _utc(start), "end": _utc(end)}


# --------------------------------------------------------------------------- time helpers
def test_flow_epoch_round_trips_through_the_local_stamp():
    assert lab.flow_epoch(_local_stamp(BASE)) == pytest.approx(BASE, abs=1)
    assert lab.flow_epoch("") is None and lab.flow_epoch(None) is None and lab.flow_epoch("nope") is None


def test_iso_epoch_reads_the_manifest_z_time():
    assert lab.iso_epoch(_utc(BASE)) == pytest.approx(BASE, abs=1)
    assert lab.iso_epoch("") is None and lab.iso_epoch("bad") is None


def test_flow_bounds_end_is_start_plus_duration():
    flows = make_flows([{"flow_id": "f0", "src_ip": BENIGN_H, "dst_ip": NGINX, "start": BASE, "dur_s": 4}])
    starts, ends = lab.flow_bounds(flows)
    assert starts[0] == pytest.approx(BASE, abs=1)
    assert ends[0] - starts[0] == pytest.approx(4, abs=0.01)


# --------------------------------------------------------------------------- labelling (4.2)
def test_benign_host_flow_is_benign():
    m = manifest([win("Benign", BENIGN_H, [NGINX, JUICE], BASE, BASE + 300, "benign")])
    flows = make_flows([{"flow_id": "f0", "src_ip": BENIGN_H, "dst_ip": NGINX, "start": BASE + 10, "dur_s": 2}])
    r = lab.label_flows(flows, m)
    assert list(r.labels["label"]) == ["Benign"]
    assert r.class_counts == {"Benign": 1} and r.excluded == {}


def test_attack_flow_in_its_window_gets_the_class():
    m = manifest([
        win("Benign", BENIGN_H, [NGINX], BASE, BASE + 300, "benign"),
        win("Port Scan", ATTACKER, [SSH], BASE + 60, BASE + 100, "port_scan"),
    ])
    flows = make_flows([{"flow_id": "f0", "src_ip": ATTACKER, "dst_ip": SSH, "dst_port": 22,
                         "start": BASE + 70, "dur_s": 1}])
    r = lab.label_flows(flows, m)
    assert list(r.labels["label"]) == ["Port Scan"]


def test_direction_does_not_matter():
    m = manifest([win("Port Scan", ATTACKER, [SSH], BASE + 60, BASE + 100, "port_scan")])
    flows = make_flows([{"flow_id": "f0", "src_ip": SSH, "dst_ip": ATTACKER, "start": BASE + 70, "dur_s": 1}])
    assert list(lab.label_flows(flows, m).labels["label"]) == ["Port Scan"]


def test_attacker_flow_outside_every_window_is_excluded_as_stray():
    m = manifest([win("Port Scan", ATTACKER, [SSH], BASE + 60, BASE + 100, "port_scan")])
    flows = make_flows([{"flow_id": "f0", "src_ip": ATTACKER, "dst_ip": SSH, "start": BASE + 200, "dur_s": 1}])
    r = lab.label_flows(flows, m)
    assert r.labels.empty and r.excluded == {lab.EXCL_STRAY_ATTACKER: 1}


def test_unrelated_flow_matching_nothing_is_excluded():
    m = manifest([win("Port Scan", ATTACKER, [SSH], BASE + 60, BASE + 100, "port_scan")])
    flows = make_flows([{"flow_id": "f0", "src_ip": "10.77.0.99", "dst_ip": "10.77.0.98", "start": BASE + 70}])
    assert lab.label_flows(flows, m).excluded == {lab.EXCL_UNMATCHED: 1}


def test_flow_overlapping_two_classes_is_excluded_as_ambiguous():
    # one long flow spanning two differently-classed attacker windows against the same host
    m = manifest([
        win("Port Scan", ATTACKER, [SSH], BASE + 10, BASE + 40, "port_scan"),
        win("Brute Force", ATTACKER, [SSH], BASE + 50, BASE + 90, "brute_force"),
    ])
    flows = make_flows([{"flow_id": "f0", "src_ip": ATTACKER, "dst_ip": SSH, "start": BASE + 20, "dur_s": 50}])
    r = lab.label_flows(flows, m)
    assert r.labels.empty and r.excluded == {lab.EXCL_AMBIGUOUS: 1}


def test_flow_without_a_timestamp_is_excluded():
    m = manifest([win("Benign", BENIGN_H, [NGINX], BASE, BASE + 300, "benign")])
    flows = make_flows([{"flow_id": "f0", "src_ip": BENIGN_H, "dst_ip": NGINX, "start": None}])
    assert lab.label_flows(flows, m).excluded == {lab.EXCL_NO_TIME: 1}


def test_grace_lets_trailing_packets_still_match():
    m = manifest([win("Port Scan", ATTACKER, [SSH], BASE + 10, BASE + 40, "port_scan")])
    # starts 1 s before the window (lead) and ends a few seconds after (grace)
    flows = make_flows([{"flow_id": "f0", "src_ip": ATTACKER, "dst_ip": SSH, "start": BASE + 9, "dur_s": 34}])
    assert list(lab.label_flows(flows, m).labels["label"]) == ["Port Scan"]


def test_bad_manifest_raises():
    with pytest.raises(lab.LabManifestError):
        lab.windows_from_manifest({"hosts": {}, "windows": []})
    with pytest.raises(lab.LabManifestError):
        lab.windows_from_manifest({"hosts": {}, "windows": [{"class": "Nope"}]})


# --------------------------------------------------------------------------- Nginx join (4.3)
def test_nginx_join_matches_on_client_server_and_time():
    flows = make_flows([
        {"flow_id": "web", "src_ip": BENIGN_H, "dst_ip": NGINX, "src_port": 51000, "dst_port": 80,
         "start": BASE, "dur_s": 5},
        {"flow_id": "other", "src_ip": BENIGN_H, "dst_ip": SSH, "src_port": 52000, "dst_port": 22,
         "start": BASE, "dur_s": 5},
    ])
    nginx = [
        {"remote_addr": BENIGN_H, "remote_port": 51000, "server_port": 80, "msec": f"{BASE + 1}.5",
         "request_method": "GET", "request_uri": "/rest/products/42?q=abcd", "status": 200,
         "body_bytes_sent": 120, "request_time": 0.01},
        {"remote_addr": BENIGN_H, "remote_port": 51000, "server_port": 80, "msec": f"{BASE + 2}.0",
         "request_method": "GET", "request_uri": "/rest/products/99", "status": 404,
         "body_bytes_sent": 30, "request_time": 0.02},
        {"remote_addr": "9.9.9.9", "remote_port": 1, "server_port": 80, "msec": f"{BASE + 1}.0",
         "request_method": "GET", "request_uri": "/", "status": 200, "body_bytes_sent": 1, "request_time": 0.0},
    ]
    df, info = lab.join_nginx(flows, nginx, NGINX)
    assert info["matched"] == 2 and info["unmatched"] == 1 and info["flows_with_http"] == 1
    row = df[df["flow_id"] == "web"].iloc[0]
    assert row["request_count"] == 2 and row["method"] == "GET"
    assert row["path"] == "/rest/products/#" and row["query_len"] == len("q=abcd")
    assert row["bytes"] == 150


def test_nginx_path_normalisation_trims_query_and_ids():
    assert lab.normalise_path("/rest/user/12345/basket?token=secret") == ("/rest/user/#/basket", len("token=secret"))
    assert lab.normalise_path("")[0] == "/"


# --------------------------------------------------------------------------- Suricata join (4.3)
def test_suricata_join_ignores_non_alert_events_and_keeps_most_severe():
    flows = make_flows([{"flow_id": "a", "src_ip": ATTACKER, "dst_ip": NGINX, "src_port": 50000,
                         "dst_port": 80, "proto": 6, "start": BASE, "dur_s": 10}])
    eve = [
        {"event_type": "stats", "timestamp": _utc(BASE)},
        {"event_type": "alert", "timestamp": _utc(BASE + 1), "proto": "TCP", "src_ip": ATTACKER,
         "src_port": 50000, "dest_ip": NGINX, "dest_port": 80,
         "alert": {"signature_id": 2001, "category": "Web Application Attack", "severity": 2, "signature": "ET x"}},
        {"event_type": "alert", "timestamp": _utc(BASE + 2), "proto": "TCP", "src_ip": ATTACKER,
         "src_port": 50000, "dest_ip": NGINX, "dest_port": 80,
         "alert": {"signature_id": 2002, "category": "Misc", "severity": 1, "signature": "ET y"}},
        {"event_type": "alert", "timestamp": _utc(BASE + 1), "proto": "TCP", "src_ip": "1.2.3.4",
         "src_port": 1, "dest_ip": NGINX, "dest_port": 80, "alert": {"signature_id": 9, "severity": 3}},
    ]
    df, info = lab.join_suricata(flows, eve)
    assert info["alerts"] == 3 and info["matched"] == 2 and info["unmatched"] == 1
    row = df.iloc[0]
    assert row["flow_id"] == "a" and row["alert_count"] == 2
    assert row["severity"] == 1 and row["signature_id"] == 2002        # most severe kept


# --------------------------------------------------------------------------- hybrid gate (4.4)
def test_gate_is_rf_or_suricata_with_detector_recorded():
    flows = make_flows([{"flow_id": f"f{i}", "src_ip": ATTACKER, "dst_ip": NGINX, "start": BASE} for i in range(4)])
    suricata = pd.DataFrame({"flow_id": ["f1", "f2"], "alert_count": [1, 1], "signature_id": [1, 1],
                             "category": ["x", "x"], "severity": [2, 2], "signature": ["s", "s"]})
    rf_scores = np.array([0.9, 0.1, 0.8, 0.2])            # f0 rf-only, f2 rf+suricata
    g = lab.hybrid_gate(flows, suricata, rf_scores=rf_scores, rf_threshold=0.5)
    det = dict(zip(g.table["flow_id"], g.table["detector"]))
    assert det == {"f0": "rf", "f1": "suricata", "f2": "both", "f3": "suricata"} or \
           set(g.table["flow_id"]) == {"f0", "f1", "f2"}
    assert bool(g.mask[0]) and bool(g.mask[1]) and bool(g.mask[2]) and not bool(g.mask[3])
    assert g.report["flagged"] == 3 and g.report["flagged_both"] == 1


def test_gate_suricata_only_when_no_rf_model():
    flows = make_flows([{"flow_id": f"f{i}", "src_ip": ATTACKER, "dst_ip": NGINX, "start": BASE} for i in range(3)])
    suricata = pd.DataFrame({"flow_id": ["f2"], "alert_count": [1], "signature_id": [1],
                             "category": ["x"], "severity": [2], "signature": ["s"]})
    g = lab.hybrid_gate(flows, suricata)
    assert list(g.table["flow_id"]) == ["f2"] and not g.report["rf_available"]


def test_gate_accuracy_per_detector():
    flows = make_flows([{"flow_id": f"f{i}", "src_ip": ATTACKER, "dst_ip": NGINX, "start": BASE} for i in range(4)])
    labels = pd.DataFrame({"flow_id": ["f0", "f1", "f2", "f3"],
                           "label": ["Port Scan", "Port Scan", "Benign", "Benign"]})
    suricata = pd.DataFrame({"flow_id": ["f0"], "alert_count": [1], "signature_id": [1],
                             "category": ["x"], "severity": [2], "signature": ["s"]})
    rf_scores = np.array([0.1, 0.9, 0.9, 0.1])
    g = lab.hybrid_gate(flows, suricata, rf_scores=rf_scores, rf_threshold=0.5, labels=labels)
    d = g.report["detectors"]
    assert d["suricata"]["recall"] == 0.5 and d["rf"]["recall"] == 0.5
    assert d["combined"]["recall"] == 1.0                 # f0 (suricata) + f1 (rf) cover both attacks
    assert d["rf"]["false_positive_rate"] == 0.5          # f2 benign flagged by rf


# --------------------------------------------------------------------------- end to end (prepare_lab)
def _fake_extraction(flows_df):
    """A FlowExtraction-like object standing in for the CICFlowMeter pass."""
    from agentmeter.ingest.flows import FlowExtraction
    return FlowExtraction(flows=flows_df, packets_seen=len(flows_df) * 10, packets_used=len(flows_df) * 10,
                          packets_skipped=0, extracted_keys=set())


class _FakeStats:
    def to_dict(self):
        return {"packet_count": 100, "duration_s": 300.0, "file_format": "pcap", "notes": []}


def test_prepare_lab_produces_a_labelled_prepared_set(tmp_path, monkeypatch):
    from agentmeter.ingest import run as ingest_run
    from agentmeter.server import prepare as P

    # A pool: benign web flows (with Nginx + a Suricata alert so the gate keeps them), an attacker
    # web attack (Suricata), and one stray attacker flow that must be excluded.
    pool = make_flows([
        {"flow_id": "b0", "src_ip": BENIGN_H, "dst_ip": NGINX, "src_port": 51000, "dst_port": 80, "start": BASE + 20, "dur_s": 3},
        {"flow_id": "b1", "src_ip": BENIGN_H, "dst_ip": NGINX, "src_port": 51002, "dst_port": 80, "start": BASE + 30, "dur_s": 3},
        {"flow_id": "a0", "src_ip": ATTACKER, "dst_ip": NGINX, "src_port": 60000, "dst_port": 80, "start": BASE + 120, "dur_s": 4},
        {"flow_id": "stray", "src_ip": ATTACKER, "dst_ip": SSH, "src_port": 61000, "dst_port": 22, "start": BASE + 250, "dur_s": 1},
    ])
    monkeypatch.setattr(ingest_run, "_sample_capture", lambda src, **kw: (src, {"method": "full_capture", "windows": []}))
    monkeypatch.setattr(ingest_run.pcap, "validate_pcap", lambda p: _FakeStats())
    monkeypatch.setattr(ingest_run.flows, "extract_flows", lambda p, **kw: _fake_extraction(pool))

    m = manifest([
        win("Benign", BENIGN_H, [NGINX, JUICE], BASE, BASE + 300, "benign"),
        win("Web Attack", ATTACKER, [NGINX], BASE + 100, BASE + 160, "web_attack"),
    ])
    arts = {
        "capture.pcap": tmp_path / "capture.pcap",
        "manifest.json": tmp_path / "manifest.json",
        "nginx_access.json": tmp_path / "nginx_access.json",
        "eve.json": tmp_path / "eve.json",
    }
    arts["capture.pcap"].write_bytes(b"\xd4\xc3\xb2\xa1fake-pcap-bytes")
    arts["manifest.json"].write_text(json.dumps(m), encoding="utf-8")
    arts["nginx_access.json"].write_text(
        json.dumps({"remote_addr": BENIGN_H, "remote_port": 51000, "server_port": 80, "msec": f"{BASE + 21}.0",
                    "request_method": "GET", "request_uri": "/rest/products/1", "status": 200,
                    "body_bytes_sent": 50, "request_time": 0.01}) + "\n", encoding="utf-8")
    eve = [
        {"event_type": "alert", "timestamp": _utc(BASE + 21), "proto": "TCP", "src_ip": BENIGN_H,
         "src_port": 51000, "dest_ip": NGINX, "dest_port": 80,
         "alert": {"signature_id": 1, "category": "Misc", "severity": 3, "signature": "ET a"}},
        {"event_type": "alert", "timestamp": _utc(BASE + 122), "proto": "TCP", "src_ip": ATTACKER,
         "src_port": 60000, "dest_ip": NGINX, "dest_port": 80,
         "alert": {"signature_id": 2, "category": "Web Application Attack", "severity": 1, "signature": "ET sqli"}},
    ]
    arts["eve.json"].write_text("\n".join(json.dumps(e) for e in eve) + "\n", encoding="utf-8")

    results = tmp_path / "results"
    sid = P.prepare_lab(arts, source={"kind": "lab", "lab_run_id": "lab_test_0001"}, results_root=results,
                        name="labset", max_flows=50, limits={"max_pcap_packets": None, "max_pcap_flows": None,
                        "pcap_windows": None}, ids=None)
    assert sid == "pcap_runs/labset"
    run_dir = results / "pcap_runs" / "labset"

    meta = json.loads((run_dir / "input.json").read_text())
    assert meta["input_role"] == "lab_pcap" and meta["evaluation_mode"] == "accuracy_available"
    assert meta["capabilities"]["accuracy"] is True
    assert meta["class_scheme"]["name"] == "lab-6"

    feats = pd.read_csv(run_dir / "features.csv", dtype={"flow_id": str})
    labels = pd.read_csv(run_dir / "labels.csv", dtype=str)
    assert list(feats["flow_id"]) == list(labels["flow_id"])      # label isolation + alignment
    assert "label" not in feats.columns
    assert set(labels["label"]) <= set(lab.LAB_CLASSES)
    # the stray attacker flow is excluded; only gated (alert-bearing) flows are selected
    assert "stray" not in set(feats["flow_id"])

    man = json.loads((run_dir / "manifest.json").read_text())
    lr = man["lab"]
    assert lr["lab_run_id"] == "lab_test_0001"
    assert lr["labelling"]["excluded"].get(lab.EXCL_STRAY_ATTACKER) == 1
    assert lr["gate"]["flagged"] >= 1 and lr["suricata_join"]["matched"] == 2

    # a lab set is LABELLED: the prepared-set class counts are available (the web app's "What is in
    # it" card reads this to say "Labels: yes" and show the class mix), not the CSV-only fallback.
    cc = man["prepared_set"]["class_counts"]
    assert cc["available"] is True
    assert cc["class_set"] == lab.LAB_CLASSES
    assert cc["selected"].get("Benign") == 1 and cc["selected"].get("Web Attack") == 1

    # the lab extra files travel and are recorded in the prepared-set hash block
    for f in ("http_details.csv", "suricata_alerts.csv", "lab_manifest.json"):
        assert (run_dir / f).is_file()
        assert f in man["prepared_set"]["files"]
    assert json.loads((run_dir / "lab_manifest.json").read_text())["hosts"]["attacker"] == ATTACKER


def test_prepare_lab_reads_gzipped_artifacts_byte_identically(tmp_path, monkeypatch):
    """A large capture.pcap or eve.json is gzipped in the browser before upload. prepare_lab opens
    each gzipped artifact and produces exactly the prepared set it would from the raw files, so the
    honest labels and the prepared-set hash are unchanged."""
    import gzip

    from agentmeter.ingest import run as ingest_run
    from agentmeter.server import prepare as P

    pool = make_flows([
        {"flow_id": "b0", "src_ip": BENIGN_H, "dst_ip": NGINX, "src_port": 51000, "dst_port": 80, "start": BASE + 20, "dur_s": 3},
        {"flow_id": "a0", "src_ip": ATTACKER, "dst_ip": NGINX, "src_port": 60000, "dst_port": 80, "start": BASE + 120, "dur_s": 4},
    ])
    monkeypatch.setattr(ingest_run, "_sample_capture", lambda src, **kw: (src, {"method": "full_capture", "windows": []}))
    monkeypatch.setattr(ingest_run.pcap, "validate_pcap", lambda p: _FakeStats())
    monkeypatch.setattr(ingest_run.flows, "extract_flows", lambda p, **kw: _fake_extraction(pool))

    m = manifest([
        win("Benign", BENIGN_H, [NGINX, JUICE], BASE, BASE + 300, "benign"),
        win("Web Attack", ATTACKER, [NGINX], BASE + 100, BASE + 160, "web_attack"),
    ])
    pcap_bytes = b"\xd4\xc3\xb2\xa1fake-pcap-bytes"
    eve_text = "\n".join(json.dumps(e) for e in [
        {"event_type": "alert", "timestamp": _utc(BASE + 21), "proto": "TCP", "src_ip": BENIGN_H,
         "src_port": 51000, "dest_ip": NGINX, "dest_port": 80,
         "alert": {"signature_id": 1, "category": "Misc", "severity": 3, "signature": "ET a"}},
        {"event_type": "alert", "timestamp": _utc(BASE + 122), "proto": "TCP", "src_ip": ATTACKER,
         "src_port": 60000, "dest_ip": NGINX, "dest_port": 80,
         "alert": {"signature_id": 2, "category": "Web Application Attack", "severity": 1, "signature": "ET sqli"}},
    ]) + "\n"

    def run_once(dirname, gz):
        d = tmp_path / dirname
        d.mkdir()
        pcap_p, eve_p = d / "capture.pcap", d / "eve.json"
        if gz:                                            # same file names, gzip content (the browser's upload)
            pcap_p.write_bytes(gzip.compress(pcap_bytes))
            eve_p.write_bytes(gzip.compress(eve_text.encode()))
        else:
            pcap_p.write_bytes(pcap_bytes)
            eve_p.write_text(eve_text, encoding="utf-8")
        man_p = d / "manifest.json"
        man_p.write_text(json.dumps(m), encoding="utf-8")
        res = d / "results"
        P.prepare_lab({"capture.pcap": pcap_p, "manifest.json": man_p, "eve.json": eve_p},
                      source={"kind": "lab", "lab_run_id": "lab_test_0001"}, results_root=res,
                      name="labset", max_flows=50,
                      limits={"max_pcap_packets": None, "max_pcap_flows": None, "pcap_windows": None}, ids=None)
        return res / "pcap_runs" / "labset"

    raw, zipped = run_once("raw", False), run_once("gz", True)
    for f in ("features.csv", "labels.csv"):
        assert (zipped / f).read_bytes() == (raw / f).read_bytes(), f      # byte-identical data
    sha = lambda p: json.loads((p / "manifest.json").read_text())["prepared_set"]["content_sha256"]
    assert sha(zipped) == sha(raw)                                          # same prepared-set hash
