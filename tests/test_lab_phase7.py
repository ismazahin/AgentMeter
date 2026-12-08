"""Phase 7 slice 2: the data-provenance block and the data-set view.

`scoring._lab_blocks` reads a lab prepared set into a provenance block (where the
capture came from) and a data-set summary (class, detector, request details, the
excluded counts). Both PDF builders and the session page render them. CPU only.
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

FIX = ROOT / "tests" / "fixtures" / "report"


def _write_lab_prepared(rd: Path) -> Path:
    rd.mkdir(parents=True, exist_ok=True)
    (rd / "lab_manifest.json").write_text(json.dumps({
        "lab_run_id": "lab_20261207_101500_ab12", "scenario_set": ["benign", "port_scan", "web_attack"],
        "purpose": "benchmark",
        "capture": {"start": "2026-12-07T10:15:00Z", "end": "2026-12-07T10:19:30Z", "interface": "lab-br",
                    "packets": 123456, "dropped": 0, "laptop_cpu_mean": 0.31},
        "versions": {"suricata": "7.0.2", "et_open_rules": "2026-12-01", "juice_shop": "17.1.1", "nginx": "1.27"}}),
        encoding="utf-8")
    (rd / "manifest.json").write_text(json.dumps({"lab": {
        "labelling": {"class_counts": {"Benign": 10, "Port Scan": 4}, "excluded": {"unmatched": 2, "ambiguous": 1}, "excluded_total": 3},
        "nginx_join": {"matched": 3, "flows_with_http": 2}, "suricata_join": {"alerts": 5, "flows_with_alert": 2},
        "gate": {"detectors": {"rf": 5, "suricata": 3, "both": 2}}}}), encoding="utf-8")
    pd.DataFrame({"flow_id": ["f0", "f1", "f2"], "Flow Duration": [1, 2, 3]}).to_csv(rd / "selected_flows.csv", index=False)
    pd.DataFrame({"flow_id": ["f0", "f1", "f2"], "label": ["Benign", "Web Attack", "Port Scan"]}).to_csv(rd / "labels.csv", index=False)
    pd.DataFrame({"flow_id": ["f0", "f1", "f2"], "detector": ["rf", "both", "suricata"], "rf_score": [0.9, 0.8, 0.1]}).to_csv(rd / "gate_flags.csv", index=False)
    pd.DataFrame([{"flow_id": "f1", "request_count": 3, "method": "GET", "path": "/rest/products/search",
                   "query_len": 45, "status": 500, "bytes": 1234, "request_time": 0.12}]).to_csv(rd / "http_details.csv", index=False)
    pd.DataFrame([{"flow_id": "f1", "alert_count": 2, "signature_id": 2006446, "category": "Web Application Attack",
                   "severity": 1, "signature": "ET WEB_SERVER SQL Injection"}]).to_csv(rd / "suricata_alerts.csv", index=False)
    return rd


# --------------------------------------------------------------------------- _lab_blocks
def test_lab_blocks_provenance_and_dataset(tmp_path):
    from agentmeter.session import scoring
    rd = _write_lab_prepared(tmp_path / "labset")
    cfg = {"ids": {"version": "lab_ids-abc", "sha256": "x" * 64, "threshold": 0.5, "demo": False}}
    prov, ds = scoring._lab_blocks(str(rd), cfg, {"class_scheme": {"name": "lab-6"}})
    assert prov["lab_run_id"] == "lab_20261207_101500_ab12"
    assert prov["scenario_set"] == ["benign", "port_scan", "web_attack"]
    assert prov["capture"]["packets"] == 123456 and prov["capture"]["dropped"] == 0
    assert prov["capture"]["laptop_cpu_mean"] == 0.31
    assert prov["versions"]["suricata"] == "7.0.2" and prov["versions"]["et_open_rules"] == "2026-12-01"
    assert prov["ids"]["version"] == "lab_ids-abc" and prov["ids"]["demo"] is False
    assert ds["detectors"] == {"rf": 1, "both": 1, "suricata": 1}
    assert ds["classes"] == {"Benign": 1, "Web Attack": 1, "Port Scan": 1}
    assert ds["excluded"] == {"unmatched": 2, "ambiguous": 1} and ds["excluded_total"] == 3
    web = [f for f in ds["flows"] if f["cls"] == "Web Attack"][0]
    assert web["detector"] == "both" and web["method"] == "GET" and web["path"] == "/rest/products/search"
    assert web["cat"] == "Web Application Attack" and web["sev"] == 1
    # the raw signature id / text are never carried into the data-set rows
    assert "signature" not in web and all("ET WEB_SERVER" not in str(v) and "2006446" not in str(v) for v in web.values())


def test_non_lab_set_has_no_lab_blocks(tmp_path):
    from agentmeter.session import scoring
    prov, ds = scoring._lab_blocks(str(tmp_path), {}, {"class_scheme": {"name": "6-class"}})
    assert prov is None and ds is None


def test_lab_blocks_survive_missing_optional_files(tmp_path):
    from agentmeter.session import scoring
    rd = tmp_path / "bare"
    rd.mkdir()
    (rd / "lab_manifest.json").write_text(json.dumps({"lab_run_id": "lab_x", "scenario_set": ["benign"],
        "capture": {"packets": 10}, "versions": {}}), encoding="utf-8")
    prov, ds = scoring._lab_blocks(str(rd), {}, {"class_scheme": {"name": "lab-6"}})
    assert prov["lab_run_id"] == "lab_x" and prov["scenario_set"] == ["benign"]
    assert ds["flows"] == [] and ds["classes"] == {} and ds["detectors"] == {}


# --------------------------------------------------------------------------- the PDFs
_PROV = {"lab_run_id": "lab_20261207_101500_ab12", "scenario_set": ["benign", "port_scan", "web_attack"],
         "purpose": "benchmark",
         "capture": {"start": "2026-12-07T10:15:00Z", "end": "2026-12-07T10:19:30Z", "packets": 123456, "dropped": 0, "laptop_cpu_mean": 0.31},
         "versions": {"suricata": "7.0.2", "et_open_rules": "2026-12-01", "juice_shop": "17.1.1", "nginx": "1.27"},
         "ids": {"version": "lab_ids-abc", "demo": False, "threshold": 0.5}}
_DS = {"excluded": {"unmatched": 2}, "excluded_total": 2, "classes": {"Benign": 5, "Web Attack": 3},
       "detectors": {"rf": 4, "suricata": 2, "both": 2}, "flows": [
           {"cls": "Web Attack", "detector": "both", "method": "GET", "path": "/rest/products/search",
            "qlen": 45, "status": 500, "bytes": 1234, "reqs": 3, "cat": "Web Application Attack", "sev": 1}]}


def _with_lab(res):
    res = dict(res)
    res["data_provenance"] = _PROV
    res["lab_dataset"] = _DS
    return res


def test_html_report_shows_provenance_and_dataset():
    from agentmeter.session.report_html import build_report_html
    base = json.loads((FIX / "mock-two.json").read_text(encoding="utf-8"))
    html = build_report_html(_with_lab(base), job={"job_id": "job_lab"})
    assert "Where did this data come from?" in html and "lab_20261207_101500_ab12" in html
    assert "What was in the data set?" in html
    assert "7.0.2" in html and "lab_ids-abc" in html
    # the sensor category is shown; the raw signature text is not
    assert "ET WEB_SERVER SQL Injection" not in html


def test_plain_pdf_fallback_shows_provenance():
    pytest.importorskip("reportlab", reason="the plain PDF fallback needs reportlab")
    from agentmeter.session.pdf_report import build_report_pdf
    base = json.loads((FIX / "mock-two.json").read_text(encoding="utf-8"))
    pdf = build_report_pdf(_with_lab(base), job={"job_id": "job_lab"})
    assert pdf[:4] == b"%PDF" and len(pdf) > 1000
    pypdf = pytest.importorskip("pypdf", reason="pypdf reads the PDF text back")
    text = "\n".join(p.extract_text() for p in pypdf.PdfReader(__import__("io").BytesIO(pdf)).pages)
    assert "lab_20261207_101500_ab12" in text and "Data provenance" in text
