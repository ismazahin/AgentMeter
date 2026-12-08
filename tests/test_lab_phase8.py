"""Phase 8: reports and analysis for a live-lab session.

- the per-detector figures (Random Forest / Suricata / the gate) read from the prepared set's
  gate report show in the HTML report, the plain PDF fallback, and (by shape) the session page;
- the flow explorer records the Request details each flow showed the agents (lab-v1), with the
  whitelisted fields only, never a signature id or text.
CPU only.
"""
from __future__ import annotations

import io
import json
import sys
from pathlib import Path

import pandas as pd
import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

FIX = ROOT / "tests" / "fixtures" / "report"

# a prepared set's gate report, as agentmeter.ingest.lab.hybrid_gate writes it (per-detector recall,
# precision and false-positive rate against the held-out labels, attack vs benign).
_GATE = {"rf_available": True, "rf_threshold": 0.5, "flagged": 7, "flagged_rf": 5,
         "flagged_suricata": 3, "flagged_both": 1, "total_flows": 20,
         "detectors": {
             "rf": {"recall": 0.80, "precision": 0.75, "false_positive_rate": 0.05, "flagged": 5},
             "suricata": {"recall": 0.60, "precision": 0.90, "false_positive_rate": 0.01, "flagged": 3},
             "combined": {"recall": 0.90, "precision": 0.70, "false_positive_rate": 0.06, "flagged": 7}}}
_DS = {"excluded": {"unmatched": 2}, "excluded_total": 2, "classes": {"Benign": 5, "Web Attack": 3},
       "detectors": {"rf": 4, "suricata": 2, "both": 1}, "gate": _GATE, "flows": [
           {"cls": "Web Attack", "detector": "both", "method": "GET", "path": "/rest/products/search",
            "qlen": 45, "status": 500, "bytes": 1234, "reqs": 3, "cat": "Web Application Attack", "sev": 1}]}


def _with_lab(res):
    res = dict(res)
    res["lab_dataset"] = _DS
    return res


# --------------------------------------------------------------------------- per-detector figures
def test_html_report_shows_per_detector_figures():
    from agentmeter.session.report_html import build_report_html
    base = json.loads((FIX / "mock-two.json").read_text(encoding="utf-8"))
    html = build_report_html(_with_lab(base), job={"job_id": "job_lab"})
    assert "How did each detector do?" in html
    assert "Random Forest" in html and "Suricata" in html and "Either (the gate)" in html
    # recall shown as a percent (0.80 -> 80%); it measures the detectors, not the models
    assert "80%" in html and "measures the models that triage the alerts, not the detectors" in html


def test_plain_pdf_shows_per_detector_figures():
    pytest.importorskip("reportlab", reason="the plain PDF fallback needs reportlab")
    from agentmeter.session.pdf_report import build_report_pdf
    base = json.loads((FIX / "mock-two.json").read_text(encoding="utf-8"))
    pdf = build_report_pdf(_with_lab(base), job={"job_id": "job_lab"})
    assert pdf[:4] == b"%PDF"
    pypdf = pytest.importorskip("pypdf", reason="pypdf reads the PDF text back")
    text = "\n".join(p.extract_text() for p in pypdf.PdfReader(io.BytesIO(pdf)).pages)
    assert "How each detector did" in text and "Random Forest" in text and "Suricata" in text


def test_a_counts_only_gate_does_not_crash_the_renderers():
    # the data-set card's `detectors` are flagged counts; a gate without the accuracy objects
    # must simply render nothing extra, never raise.
    from agentmeter.session.report_html import build_report_html
    base = json.loads((FIX / "mock-two.json").read_text(encoding="utf-8"))
    res = dict(base)
    res["lab_dataset"] = {"classes": {"Benign": 1}, "detectors": {"rf": 1}, "gate": {"detectors": {"rf": 5, "suricata": 3}}, "flows": []}
    html = build_report_html(res, job={"job_id": "job_lab"})
    assert "How did each detector do?" not in html


# --------------------------------------------------------------------------- what the agent saw
def test_lab_flow_details_whitelist(tmp_path):
    from agentmeter.session.analyses import lab_flow_details
    pd.DataFrame([{"flow_id": "s1", "request_count": 3, "method": "GET", "path": "/rest/products/search",
                   "query_len": 45, "status": 500, "bytes": 1234, "request_time": 0.12}]).to_csv(tmp_path / "http_details.csv", index=False)
    pd.DataFrame([{"flow_id": "s1", "alert_count": 2, "signature_id": 2006446, "category": "Web Application Attack",
                   "severity": 1, "signature": "ET WEB_SERVER SQL Injection"}]).to_csv(tmp_path / "suricata_alerts.csv", index=False)
    d = lab_flow_details(tmp_path)
    assert d["s1"]["method"] == "GET" and d["s1"]["path"] == "/rest/products/search" and d["s1"]["status"] == 500
    assert d["s1"]["reqs"] == 3 and d["s1"]["cat"] == "Web Application Attack" and d["s1"]["sev"] == 1
    # never the raw signature id or text
    assert "signature" not in d["s1"] and all("ET WEB_SERVER" not in str(v) and "2006446" not in str(v) for v in d["s1"].values())


def test_lab_flow_details_missing_files_is_empty(tmp_path):
    from agentmeter.session.analyses import lab_flow_details
    assert lab_flow_details(tmp_path) == {}


def test_session_summary_carries_lab_labels():
    # the compact summary the control plane stores surfaces the input format and class scheme, so
    # the leaderboard and trends can label a lab setup.
    from agentmeter.server.sessions import session_summary
    job = {"job_id": "job_lab", "status": "done", "models": ["m/a", "m/b"], "run_name": "lab_runs/x",
           "created_at": "2026-12-09T00:00:00Z", "finished_at": "2026-12-09T00:01:00Z", "pipeline": None}
    res = {"session": {"input_format": "lab-v1", "class_scheme": "lab-6", "accuracy_available": True,
                       "n_flows": 10, "source_type": "pcap"},
           "environment": {"provider": "real", "gpu_name": "L4"}}
    out = session_summary(job, res)
    assert out["input_format"] == "lab-v1" and out["class_scheme"] == "lab-6"


def test_session_summary_public_run_has_no_lab_input_format():
    from agentmeter.server.sessions import session_summary
    job = {"job_id": "job_pub", "status": "done", "models": ["m/a"], "run_name": "csv_runs/x",
           "created_at": "2026-12-09T00:00:00Z", "finished_at": "2026-12-09T00:01:00Z", "pipeline": None}
    res = {"session": {"class_scheme": "5-class", "accuracy_available": True, "n_flows": 10, "source_type": "csv"},
           "environment": {"provider": "real", "gpu_name": "L4"}}
    out = session_summary(job, res)
    assert out["input_format"] is None and out["class_scheme"] == "5-class"


def test_flows_file_adds_what_the_agent_saw(tmp_path):
    from agentmeter.db.storage import Storage
    from agentmeter.pipeline.instrument import AgentMetrics
    from agentmeter.session.analyses import flows_file, lab_flow_details
    db = tmp_path / "s.db"
    st = Storage(db)
    st.create_run("r1", "fp", "4bit", "cpu")
    st.persist_scenario("r1", "mock:a", "s1", "Web Attack", "Web Attack", True, 0.4, None,
                        [AgentMetrics(scenario_id="s1", model="mock:a", agent_name="perceive", wall_time_s=0.2, ttft_s=None,
                                      vram_peak_mb=None, input_tokens=10, output_tokens=5)],
                        outputs={"perceive": "Classification: Web Attack"})
    st.close()
    pd.DataFrame([{"flow_id": "s1", "request_count": 3, "method": "GET", "path": "/rest/products/search",
                   "query_len": 45, "status": 500, "bytes": 1234}]).to_csv(tmp_path / "http_details.csv", index=False)
    pd.DataFrame([{"flow_id": "s1", "category": "Web Application Attack", "severity": 1,
                   "signature": "ET WEB_SERVER SQL Injection"}]).to_csv(tmp_path / "suricata_alerts.csv", index=False)
    f = flows_file(db, "r1", {"a": "mock:a"}, lab_details=lab_flow_details(tmp_path))
    saw = f["flows"][0].get("saw")
    assert saw and saw["method"] == "GET" and saw["path"] == "/rest/products/search" and saw["cat"] == "Web Application Attack"
    # a run with no lab details carries no `saw` block
    plain = flows_file(db, "r1", {"a": "mock:a"})
    assert "saw" not in plain["flows"][0]
    assert "ET WEB_SERVER" not in json.dumps(f)
