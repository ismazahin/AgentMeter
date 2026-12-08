"""Phase 6: what the agents see on lab data (the lab-v1 input format).

- build_feature_prompt gains a whitelisted Request details block (Nginx) and a
  short Network sensor context block (Suricata category and severity only), and
  a public-dataset prompt is unchanged.
- a lab session's prompts carry those blocks and leak no address, port, label,
  tool, scenario or Suricata signature text (data isolation).
- a lab run's settings fingerprint carries input_format lab-v1 and so never
  pools with a public-dataset run.

CPU only.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from agentmeter.config import load_config
from agentmeter.data.dataset import DatasetLoader, build_feature_prompt
from agentmeter.ingest.feature_map import CIC_FEATURES, META_COLUMNS
from agentmeter.ingest.lab import LAB_CLASSES, LAB_CLASS_SCHEME
from agentmeter.ingest.unified import SELECTION_COLUMNS, InputRun, build_metadata, write_input_run
from agentmeter.session.analyses import settings_fingerprint, settings_of

LAB_CFG = "configs/lab.yaml"

# everything that must never reach a prompt for a lab flow
FORBIDDEN = ["10.77.0.66", "10.77.0.20", "10.77.0.10", "40000", "nmap", "hydra",
             "sqlmap", "slowloris", "port_scan", "web_attack",
             "ET WEB_SERVER SQL Injection", "2006446",
             "Port Scan", "Brute Force", "HTTP Flood", "Slow DoS", "Web Attack", "Benign"]


def _make_lab_set(run_dir: Path, labels: list[str], *, with_details: bool = True) -> Path:
    """A minimal lab prepared set, optionally with the Phase 4 per-flow joins
    (http_details.csv, suricata_alerts.csv) the agents' prompt reads."""
    run_dir.mkdir(parents=True, exist_ok=True)
    n = len(labels)
    cols = META_COLUMNS + CIC_FEATURES + SELECTION_COLUMNS
    rows = []
    for i, lab in enumerate(labels):
        attack = lab != "Benign"
        d = {c: 0.0 for c in CIC_FEATURES}
        d["Flow Packets/s"] = 500.0 + i if attack else 2.0 + i * 0.01
        d["Total Fwd Packets"] = 40.0 + i if attack else 3.0
        d["Flow Duration"] = 1000.0 + i * 7
        d["Flow IAT Mean"] = 1.0 + i * 0.5
        d.update({"flow_id": f"f{i:04d}", "src_ip": "10.77.0.66" if attack else "10.77.0.20",
                  "src_port": 40000 + i, "dst_ip": "10.77.0.10", "protocol": 6, "protocol_name": "TCP",
                  "timestamp": "2026-12-07 10:15:00", "selection_rule": "r", "selection_reason": "x",
                  "matched_rules": ""})
        rows.append(d)
    selected = pd.DataFrame(rows, columns=cols)
    meta = build_metadata(source_type="pcap", source_file="capture.pcap", run_name=run_dir.name,
                          labelled=True, lab=True, feature_match={"status": "approximate"},
                          feature_columns=CIC_FEATURES, rows_total=n, rows_selected=n, rules_fired=[],
                          label_distribution_selected={}, class_scheme=LAB_CLASS_SCHEME)
    lbl = pd.DataFrame({"flow_id": selected["flow_id"], "label_raw": labels, "label": labels})
    write_input_run(run_dir, InputRun(metadata=meta, selected=selected, labels=lbl))
    (run_dir / "features.csv").write_bytes((run_dir / "selected_flows.csv").read_bytes())

    if with_details:
        # a web flow (the first attack row) gets Nginx request details and a Suricata alert.
        # The CSVs carry the raw signature id and text too; the prompt must drop them.
        web = next((f"f{i:04d}" for i, l in enumerate(labels) if l != "Benign"), "f0000")
        pd.DataFrame([{"flow_id": web, "request_count": 3, "method": "GET",
                       "path": "/rest/products/search", "query_len": 45, "status": 500,
                       "bytes": 1234, "request_time": 0.12}]).to_csv(
            run_dir / "http_details.csv", index=False)
        pd.DataFrame([{"flow_id": web, "alert_count": 2, "signature_id": 2006446,
                       "category": "Web Application Attack", "severity": 1,
                       "signature": "ET WEB_SERVER SQL Injection"}]).to_csv(
            run_dir / "suricata_alerts.csv", index=False)
    return run_dir


# --------------------------------------------------------------------------- build_feature_prompt
def test_public_dataset_prompt_is_unchanged():
    feats = {"Flow Duration": 1000.0, "Total Fwd Packets": 3}
    assert build_feature_prompt(feats) == "Network flow features:\n- Flow Duration: 1000\n- Total Fwd Packets: 3"


def test_request_and_sensor_blocks_show_only_whitelisted_fields():
    feats = {"Flow Duration": 1000.0}
    request = {"flow_id": "f0001", "request_count": 3, "method": "GET",
               "path": "/rest/products/search", "query_len": 45, "status": 500,
               "bytes": 1234, "request_time": 0.12, "src_ip": "10.77.0.66"}
    suricata = {"flow_id": "f0001", "alert_count": 2, "signature_id": 2006446,
                "category": "Web Application Attack", "severity": 1,
                "signature": "ET WEB_SERVER SQL Injection"}
    prompt = build_feature_prompt(feats, request=request, suricata=suricata)
    assert "Request details (web flow):" in prompt and "Network sensor context:" in prompt
    assert "/rest/products/search" in prompt and "alert category: Web Application Attack" in prompt
    assert "response bytes: 1234" in prompt and "alert severity: 1" in prompt
    # held out: the raw signature text, the signature id, the flow id and any address
    for banned in ("ET WEB_SERVER SQL Injection", "2006446", "src_ip", "10.77.0.66", "f0001"):
        assert banned not in prompt


def test_a_flow_without_joins_gets_no_extra_blocks():
    prompt = build_feature_prompt({"Flow Duration": 1.0}, request=None, suricata={})
    assert "Request details" not in prompt and "sensor context" not in prompt


# --------------------------------------------------------------------------- lab session loading
def test_lab_session_prompts_carry_the_blocks_and_leak_nothing(tmp_path):
    from agentmeter.session.benchmark import prepare_session

    labels = ["Benign", "Web Attack", "Port Scan", "Benign"]
    lab_dir = _make_lab_set(tmp_path / "labset", labels)
    prepare_session(lab_dir, ["mistralai/Mistral-7B-Instruct-v0.3"], base_config=LAB_CFG, provider="mock")
    cfg = load_config(lab_dir / "session_config.yaml")
    assert cfg.get("dataset.lab_details") is True and cfg.get("input_format") == "lab-v1"

    scenarios = DatasetLoader(cfg).load()
    assert scenarios, "no scenarios loaded"
    web = [s for s in scenarios if "Request details (web flow):" in s.feature_prompt]
    assert web, "the web flow's prompt is missing its Request details block"
    assert "Network sensor context:" in web[0].feature_prompt
    assert "alert category: Web Application Attack" in web[0].feature_prompt
    # data isolation across every prompt
    for s in scenarios:
        for banned in FORBIDDEN:
            assert banned not in s.feature_prompt, f"{banned!r} leaked into a prompt"


# --------------------------------------------------------------------------- fingerprint
def test_lab_fingerprint_differs_from_public_run(tmp_path):
    from agentmeter.session.benchmark import prepare_session

    lab_dir = _make_lab_set(tmp_path / "labset", ["Benign", "Web Attack", "Port Scan", "Benign"],
                            with_details=False)
    prepare_session(lab_dir, ["mistralai/Mistral-7B-Instruct-v0.3"], base_config=LAB_CFG, provider="mock")
    lab_cfg = load_config(lab_dir / "session_config.yaml").data
    lab_fp = settings_fingerprint(settings_of(lab_cfg))

    # a public-dataset session config: no input_format, so an older run's fingerprint is unchanged
    public_cfg = {k: v for k, v in lab_cfg.items() if k != "input_format"}
    public_settings = settings_of(public_cfg)
    assert "input_format" not in public_settings
    assert settings_fingerprint(public_settings) != lab_fp
    assert settings_of(lab_cfg)["input_format"] == "lab-v1"
