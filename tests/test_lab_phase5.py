"""Phase 5: the lab class scheme / config, lab sessions using it, and the IDS trained on lab data.

CPU only. The IDS training test needs scikit-learn (skipped if absent).
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pandas as pd
import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from agentmeter.config import PROJECT_ROOT, load_config
from agentmeter.ingest.feature_map import CIC_FEATURES, META_COLUMNS
from agentmeter.ingest.lab import LAB_CLASSES, LAB_CLASS_SCHEME
from agentmeter.ingest.unified import SELECTION_COLUMNS, InputRun, build_metadata, write_input_run
from agentmeter.pipeline.triage import severity_of, severity_table, triage_table, validate_severity, validate_triage

LAB_CFG = "configs/lab.yaml"


def _make_lab_set(run_dir: Path, labels: list[str]) -> Path:
    """A minimal valid lab prepared set (input.json lab_pcap + selected_flows + labels)."""
    run_dir.mkdir(parents=True, exist_ok=True)
    n = len(labels)
    cols = META_COLUMNS + CIC_FEATURES + SELECTION_COLUMNS
    rows = []
    for i, lab in enumerate(labels):
        attack = lab != "Benign"
        d = {c: 0.0 for c in CIC_FEATURES}
        d["Flow Packets/s"] = 500.0 + i if attack else 2.0 + i * 0.01   # separable, so the RF can learn
        d["Total Fwd Packets"] = 40.0 + i if attack else 3.0
        d["Flow Duration"] = 1000.0 + i * 7                              # distinct per flow (no dedup collapse)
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
    # finish_prepared_set would copy selected_flows.csv -> features.csv; do it here for the minimal set
    (run_dir / "features.csv").write_bytes((run_dir / "selected_flows.csv").read_bytes())
    return run_dir


# --------------------------------------------------------------------------- config
def test_lab_config_loads_with_the_six_classes_and_tables():
    c = load_config(LAB_CFG)
    assert c.get("class_scheme") == "lab-6"
    assert list(c.get("classes")) == LAB_CLASSES
    d = c.data
    validate_triage(d["triage"], LAB_CLASSES)          # every class has a priority
    validate_severity(d["severity"], LAB_CLASSES)      # every class maps to a known classtype
    assert set(d["mitre"]) >= set(LAB_CLASSES)
    assert severity_of("Web Attack", severity_table(d))["level"] == "High"
    assert triage_table(d)["Benign"] == "Dismiss" and triage_table(d)["Port Scan"] == "Investigate"


def test_lab_triage_follows_the_suricata_priority():
    """The lab policy is not our own choice: High -> Escalate, Medium -> Investigate, Low -> Dismiss."""
    d = load_config(LAB_CFG).data
    action = {"High": "Escalate", "Medium": "Investigate", "Low": "Dismiss"}
    assert triage_table(d) == {c: action[severity_of(c, severity_table(d))["level"]] for c in LAB_CLASSES}


def test_study_config_is_untouched():
    c = load_config("configs/run_full_l4.yaml")
    assert "Port Scanning" in c.get("classes") and c.get("class_scheme") is None


# --------------------------------------------------------------------------- sessions use lab.yaml
def test_lab_default_config_selects_lab_yaml(tmp_path):
    from agentmeter.server.jobs import JobManager
    jm = JobManager(jobs_dir=tmp_path / "jobs", results_root=tmp_path / "results", autostart=False)
    lab_dir = _make_lab_set(tmp_path / "results" / "pcap_runs" / "labset", ["Benign", "Port Scan"])
    got = jm._lab_default_config(lab_dir)
    assert got == "lab.yaml"
    # a non-lab run dir gets no lab default
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "input.json").write_text(json.dumps({"input_role": "raw_pcap"}), encoding="utf-8")
    assert jm._lab_default_config(plain) is None


def test_lab_set_keeps_its_classes_when_the_server_names_the_study_config(tmp_path):
    """A real-GPU server passes run_full_l4.yaml for every job: a lab set still runs with lab.yaml."""
    from agentmeter.server.jobs import JobManager
    from agentmeter.server.runtime import REAL_BASE_CONFIG
    jm = JobManager(jobs_dir=tmp_path / "jobs", results_root=tmp_path / "results", autostart=False)
    model = ["mistralai/Mistral-7B-Instruct-v0.3"]
    lab_dir = _make_lab_set(tmp_path / "results" / "pcap_runs" / "labset", ["Benign", "Port Scan", "Web Attack"])
    for named in ("run_full_l4.yaml", str(REAL_BASE_CONFIG), None, "lab.yaml"):
        job = jm.create_job("pcap_runs/labset", model, provider="mock", base_config=named)
        assert Path(job["base_config"]).name == "lab.yaml", named
        assert list(load_config(job["base_config"]).get("classes")) == LAB_CLASSES

    # a benchmark queued behind its data preparation picks the config when the set is ready
    prep = jm.create_prepare_job({"kind": "url", "url": "https://example.com/x.csv"}, name="x", max_flows=5,
                                 other_attack=False, limits={})
    job = jm.create_job(None, model, provider="mock", base_config="run_full_l4.yaml", after_prepare=prep["job_id"])
    jm._update(prep["job_id"], status="done", prepared="pcap_runs/labset")
    assert Path(jm._resolve_chained(jm._load(job["job_id"]))["base_config"]).name == "lab.yaml"

    # a set that is not a lab capture keeps the config the server named
    meta = json.loads((lab_dir / "input.json").read_text(encoding="utf-8"))
    (lab_dir / "input.json").write_text(json.dumps({**meta, "input_role": "raw_pcap"}), encoding="utf-8")
    assert Path(jm._config_for(lab_dir, "run_full_l4.yaml")).name == "run_full_l4.yaml"
    assert jm._config_for(lab_dir, None) is None


def test_lab_session_uses_the_six_lab_classes(tmp_path):
    from agentmeter.session.benchmark import prepare_session
    lab_dir = _make_lab_set(tmp_path / "labset", ["Benign", "Port Scan", "Web Attack", "Brute Force"])
    out = prepare_session(lab_dir, ["mistralai/Mistral-7B-Instruct-v0.3"], base_config=LAB_CFG, provider="mock")
    assert out["classes"] == LAB_CLASSES
    cfg = load_config(lab_dir / "session_config.yaml")
    assert cfg.data["session"]["class_scheme"] == "lab-6"
    assert set(cfg.data["triage"]) >= set(LAB_CLASSES)
    assert cfg.data["severity"]["Web Attack"] == "web-application-attack"


# --------------------------------------------------------------------------- IDS on lab data
def test_train_ids_on_lab_prepared_sets(tmp_path):
    pytest.importorskip("sklearn", reason="scikit-learn is needed to train the IDS")
    from scripts import train_ids

    labels = (["Benign"] * 24 + ["Port Scan"] * 12 + ["Web Attack"] * 12)
    lab_dir = _make_lab_set(tmp_path / "train_set", labels)
    out = tmp_path / "models" / "lab_ids"
    rc = train_ids.main(["--lab", "--trees", "8", "--holdout-max", "0", "--seed", "1",
                         "--out", str(out), str(lab_dir)])
    assert rc == 0
    meta = json.loads(out.with_suffix(".json").read_text(encoding="utf-8"))
    assert meta["source"] == "lab" and meta["class_scheme"] == "lab-6"
    assert meta["version"].startswith("lab_ids-") and len(meta["sha256"]) == 64
    assert out.with_suffix(".joblib").is_file() and out.with_suffix(".hashes.npy").is_file()
    assert 0.0 <= meta["threshold"] <= 1.0


def test_train_ids_refuses_benchmark_captures(tmp_path):
    pytest.importorskip("sklearn", reason="scikit-learn is needed to train the IDS")
    from scripts import train_ids

    lab_dir = _make_lab_set(tmp_path / "bench_set", ["Benign"] * 10 + ["Port Scan"] * 6)
    (lab_dir / "lab_manifest.json").write_text(json.dumps({"purpose": "benchmark"}), encoding="utf-8")
    with pytest.raises(SystemExit):
        train_ids.main(["--lab", "--out", str(tmp_path / "m" / "lab_ids"), str(lab_dir)])
    # the override lets it through
    rc = train_ids.main(["--lab", "--allow-benchmark-captures", "--trees", "8", "--holdout-max", "0",
                         "--seed", "1", "--out", str(tmp_path / "m2" / "lab_ids"), str(lab_dir)])
    assert rc == 0
