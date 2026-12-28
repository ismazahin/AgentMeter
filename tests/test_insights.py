"""Session insights (web/insights.js) — the read-only derivations behind the
session tabs, run under node against a small synthetic session_results.json.

Each view only restates stored numbers; these tests pin the arithmetic and the
edge cases (ties, missing readings, unlabelled runs, single-model runs).
"""
from __future__ import annotations

import copy
import json
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
INSIGHTS_JS = REPO / "web" / "insights.js"
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="node not available")

A, B = "org/model-a", "org/model-b"


def call(fn: str, *args):
    """INSIGHTS.<fn>(*args) under node; returns the JSON result."""
    js = ("const I = require(%s); const a = JSON.parse(require('fs').readFileSync(0, 'utf8'));"
          "process.stdout.write(JSON.stringify(I[%s](...a)));") % (json.dumps(str(INSIGHTS_JS)), json.dumps(fn))
    out = subprocess.run([NODE, "-e", js], input=json.dumps(list(args)), capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


def _agent(name, share, lat):
    return {"agent": name, "latency_share": share, "mean_latency_s": lat, "mean_input_tokens": 100, "mean_output_tokens": 10}


SESSION = {
    "session": {"accuracy_available": True, "n_flows": 40},
    "phase8": {
        "normalised": [
            {"model": "mock:" + A, "accuracy": 0.5, "latency": 1.0, "vram": 0.0, "tokens": 0.8},
            {"model": "mock:" + B, "accuracy": 0.25, "latency": 0.9, "vram": 0.0, "tokens": 0.6},
        ],
        "weights": {"accuracy": 0.4, "latency": 0.25, "vram": 0.2, "tokens": 0.15},
        "targets": {"accuracy_pct": 80.0, "latency_s": 15.0, "tokens_total": 2500.0, "vram_mb": 8000.0},
    },
    "per_model": [
        {"model": A, "accuracy": {"accuracy": 0.40}, "efficiency": {"end_to_end": {"median_latency_s": 2.0, "p95_latency_s": 5.0}}},
        {"model": B, "accuracy": {"accuracy": 0.20}, "efficiency": {"end_to_end": {"median_latency_s": 3.0, "p95_latency_s": 4.5}}},
    ],
    "relative_comparison": {"metrics": [
        {"metric": "mean_latency_s", "label": "mean latency", "available": True, "winner": A, "pct_better": 12.5, "p_value": 0.01},
        {"metric": "mean_tokens_per_flow", "label": "tokens per flow", "available": True, "winner": B, "pct_better": 30.0, "p_value": 0.2},
        {"metric": "mean_peak_vram_mb", "label": "VRAM", "available": False, "winner": None, "pct_better": None},
        {"metric": "accuracy", "label": "accuracy", "available": True, "winner": A, "pct_better": 99.0},
    ]},
    "agents": {"per_model": [
        {"model": A, "agents": [_agent("perceive", 0.2, 0.4), _agent("reason", 0.5, 1.0)], "overhead": {"handoff_share_of_total": 0.10}},
        {"model": B, "agents": [_agent("perceive", 0.6, 1.8), _agent("reason", 0.3, 0.9)], "overhead": {"handoff_share_of_total": 0.25}},
    ]},
    "cost_energy": {"per_model": [
        {"model": A, "cost_per_1k_flows_usd": 0.02, "cost_status": "measured"},
        {"model": B, "cost_per_1k_flows_usd": 0.05, "cost_status": "measured"},
    ]},
    "output_reliability": {"per_model": [
        {"model": A, "n_flows": 40, "valid": 40, "valid_rate": 1.0},
        {"model": B, "n_flows": 40, "valid": 38, "valid_rate": 0.95},
    ]},
}


def test_criteria_profile_flags_missing_criteria_and_strips_mock_prefix():
    pr = call("criteriaProfile", SESSION)
    assert pr["criteria"] == ["latency", "vram", "tokens"]          # efficiency only: labels are a validity check
    assert [r["model"] for r in pr["rows"]] == [A, B]
    assert pr["rows"][1]["scores"]["tokens"] == 0.6
    assert pr["missing"] == {"accuracy": False, "latency": False, "vram": True, "tokens": False}
    unl = copy.deepcopy(SESSION)
    unl["session"]["accuracy_available"] = False
    assert call("criteriaProfile", unl)["missing"]["accuracy"] is True


def test_key_findings_restate_stored_numbers():
    f = {x["key"]: x["text"] for x in call("keyFindings", SESSION)}
    # the biggest efficiency win (accuracy is excluded: context only)
    assert f["gap"] == "The biggest measured gap is that model-b is 30% better on tokens per flow (p = 0.20)."
    # the widest p95 / median ratio: A 5/2 = 2.5x
    assert f["tail"].startswith("model-a: the slowest 5% of flows take 2.5× the median")
    assert f["overhead"] == "Earlier answers sent again are 25% of all tokens for model-b."
    assert f["cost"] == "Cheapest: model-a, $0.0200 per 1,000 flows ($0.0500 for model-b)."
    assert f["valid"] == "model-b: usable answers on 95.0% of flows (2 without one)."
    assert "accuracy" not in f and not any("ccura" in t for t in f.values())


def test_key_findings_merge_a_shared_slowest_step_and_report_ties():
    s = copy.deepcopy(SESSION)
    s["agents"]["per_model"][1]["agents"] = [_agent("perceive", 0.1, 0.2), _agent("reason", 0.7, 2.0)]
    s["output_reliability"]["per_model"][1].update(valid=40, valid_rate=1.0)
    s["relative_comparison"]["metrics"] = [m for m in s["relative_comparison"]["metrics"] if not m["available"]]
    s["cost_energy"] = {"per_model": [{"model": A, "cost_per_1k_flows_usd": None, "cost_reason": "mock run"}]}
    out = call("keyFindings", s)
    agents = [x["text"] for x in out if x["key"] == "agent"]
    assert agents == ["Reason is the slowest step for every model (50% for model-a, 70% for model-b of each flow)."]
    f = {x["key"]: x["text"] for x in out}
    assert f["gap"] == "No efficiency metric separates the models beyond the tie range."
    assert f["valid"] == "Every model gave a usable answer on every flow."
    assert f["cost"] == "Cost and energy were not measured in this run (mock run)."


def test_key_findings_skip_accuracy_when_unlabelled_and_handle_one_model():
    s = copy.deepcopy(SESSION)
    s["session"]["accuracy_available"] = False
    s["relative_comparison"] = None
    s["per_model"] = s["per_model"][:1]
    keys = [x["key"] for x in call("keyFindings", s)]
    assert "accuracy" not in keys and "gap" not in keys and "tail" in keys and "valid" in keys


def _two(a, b, lab=True):
    return {"session": {"accuracy_available": lab},
            "phase8": {"normalised": [dict(a, model="mock:" + A), dict(b, model="mock:" + B)],
                       "weights": {"accuracy": 0.4, "latency": 0.25, "vram": 0.2, "tokens": 0.15}}}


def test_weight_stability_finds_the_crossing():
    # efficiency only: accuracy weight 0, the stored 0.25 : 0.2 : 0.15 renormalised (latency 0.4167).
    # latency weight t, vram : tokens in stored ratio (0.2 : 0.15):
    #   A(t) = t + (1-t)*0.0857, B(t) = 0.5t + (1-t)*0.3429  ->  cross at t = 0.2571/0.7571 = 0.3396
    s = _two({"accuracy": 0.9, "latency": 1.0, "vram": 0.0, "tokens": 0.2},
             {"accuracy": 0.1, "latency": 0.5, "vram": 0.0, "tokens": 0.8})
    st = call("weightStability", s)
    assert [r["criterion"] for r in st["rows"]] == ["latency", "vram", "tokens"] and st["weights"]["accuracy"] == 0
    lat = next(r for r in st["rows"] if r["criterion"] == "latency")
    assert lat["leader"] == A and lat["changes"] is True
    assert [sg["leader"] for sg in lat["segments"]] == [B, A]
    assert abs(lat["stable"][0] - 0.3396) < 0.002 and lat["stable"][1] == 1
    assert call("stabilitySentence", lat) == "model-a stays first while this weight is between 0.34 and 1.00 (stored 0.42)."
    vram = next(r for r in st["rows"] if r["criterion"] == "vram")
    assert vram["no_data"] is True
    assert call("stabilitySentence", vram) == "This run has no readings for this criterion, so its weight changes nothing."


def test_weight_stability_ties_point_ties_and_unlabelled():
    same = {"accuracy": 0.3, "latency": 1.0, "vram": 0.0, "tokens": 0.8}
    st = call("weightStability", _two(same, dict(same)))
    assert all(r["leader"] is None for r in st["rows"])
    assert call("stabilitySentence", st["rows"][0]) == "At the stored weight (0.42) the top place is a tie."
    # both models score 1.0 on VRAM: weight exactly 1 ties them; that single point is folded away
    st = call("weightStability", _two({"accuracy": 0.5, "latency": 1.0, "vram": 1.0, "tokens": 0.8},
                                      {"accuracy": 0.2, "latency": 0.9, "vram": 1.0, "tokens": 0.6}))
    vram = next(r for r in st["rows"] if r["criterion"] == "vram")
    assert vram["changes"] is False and vram["point_tie"] == 1
    assert call("stabilitySentence", vram) == "model-a stays first for any weight from 0 to 1 (at exactly 1.00 every model ties)."
    # labelled or not, accuracy is not a criterion; the stored weights renormalise over the other three
    st = call("weightStability", _two(same, {"accuracy": 0, "latency": 0.5, "vram": 0, "tokens": 0.9}, lab=True))
    assert [r["criterion"] for r in st["rows"]] == ["latency", "vram", "tokens"]
    assert abs(st["weights"]["latency"] - 0.25 / 0.6) < 1e-9 and st["weights"]["accuracy"] == 0


def test_class_metrics_from_the_confusion_matrix():
    # rows = truth, columns = predicted (+ Unparseable)
    cm = {"Benign": {"Benign": 6, "DoS": 2, "Scan": 0, "Unparseable": 0},
          "DoS": {"Benign": 1, "DoS": 3, "Scan": 0, "Unparseable": 1},
          "Scan": {"Benign": 4, "DoS": 0, "Scan": 0, "Unparseable": 0}}
    s = {"session": {"accuracy_available": True}, "per_model": [{"model": A, "accuracy": {"confusion": cm}}]}
    m = call("classMetrics", s)["models"][0]
    by = {c["cls"]: c for c in m["classes"]}
    # Benign: tp 6, fp 1+4, support 8 -> P 6/11, R 6/8
    assert by["Benign"]["tp"] == 6 and by["Benign"]["fp"] == 5 and by["Benign"]["support"] == 8
    assert abs(by["Benign"]["precision"] - 6 / 11) < 1e-12 and by["Benign"]["recall"] == 0.75
    # DoS: the unparseable answer is a miss (fn), not a false positive of any class
    assert by["DoS"]["fp"] == 2 and by["DoS"]["fn"] == 2 and by["DoS"]["recall"] == 0.6
    # Scan never predicted: precision undefined, F1 0, counted as 0 in the macro average
    assert by["Scan"]["precision"] is None and by["Scan"]["f1"] == 0
    assert abs(m["macro"]["precision"] - (6 / 11 + 3 / 5 + 0) / 3) < 1e-12
    assert m["unparseable"] == 1 and m["n"] == 17
    assert m["mixups"][0] == {"truth": "Scan", "predicted": "Benign", "count": 4, "share": 1}
    assert [(x["truth"], x["predicted"]) for x in m["mixups"]] == [("Scan", "Benign"), ("Benign", "DoS"), ("DoS", "Benign")]
    assert call("classMetrics", {"session": {"accuracy_available": False}})["available"] is False


def test_latency_histogram_shares_bins_and_scale():
    s = {"latency_distribution": {"bin_edges_s": [1.0, 2.0, 3.0, 5.0], "per_model": [
        {"model": "mock:" + A, "n": 6, "histogram": [1, 4, 1], "p50": 2.0, "p95": 3.0, "p99": 5.0},
        {"model": B, "n": 3, "histogram": [3, 0, 0], "p50": 1.5, "p95": None, "p99": 9.0}]}}
    h = call("latencyHistogram", s)
    assert h["ymax"] == 4 and [m["model"] for m in h["models"]] == [A, B]
    assert h["models"][0]["bins"][2] == {"from": 3.0, "to": 5.0, "count": 1}
    marks = {m["key"]: m["pos"] for m in h["models"][0]["marks"]}
    assert marks == {"p50": 0.25, "p95": 0.5, "p99": 1}
    b = {m["key"]: m["pos"] for m in h["models"][1]["marks"]}
    assert b["p95"] is None and b["p99"] == 1          # clamped to the axis
    assert call("latencyHistogram", {}) is None


def test_effect_sizes_positions_on_a_symmetric_axis():
    s = {"effect_sizes": {"model_a": A, "model_b": B, "metrics": [
        {"metric": "latency_s", "available": True, "cliffs_delta": -0.5, "magnitude": "large", "diff_mean_a_minus_b": -1.0,
         "ci95_low": -2.0, "ci95_high": -0.5, "ci_excludes_zero": True, "kruskal_wallis_p": 0.001},
        {"metric": "peak_vram_mb", "available": False, "reason": "no VRAM readings"}]}}
    e = call("effectSizes", s)
    r = e["rows"][0]
    assert r["half_range"] == 2.0 * 1.15 and r["excludes_zero"] is True
    assert abs(r["pos"]["low"] - (-2.0 + 2.3) / 4.6) < 1e-12 and abs(r["pos"]["diff"] - 1.3 / 4.6) < 1e-12
    assert e["rows"][1] == {"metric": "peak_vram_mb", "available": False, "reason": "no VRAM readings"}
    assert call("effectSizes", {"effect_sizes": {"skipped": "needs two models"}}) is None


def test_handoff_graph_edges_carry_the_senders_output_tokens():
    ag = {"agent_order": ["perceive", "reason", "decide", "act"],
          "handoffs": {"perceive": [], "reason": ["perceive"], "decide": ["reason", "perceive"], "act": ["reason"]},
          "per_model": [{"model": "mock:" + A, "overhead": {"handoff_tokens_per_flow": 16 + 14 + 16 + 14},
                         "agents": [{"agent": "perceive", "mean_output_tokens": 16, "mean_latency_s": 1.0, "latency_share": 0.5},
                                    {"agent": "reason", "mean_output_tokens": 14},
                                    {"agent": "decide", "mean_output_tokens": 2}, {"agent": "act", "mean_output_tokens": 18}]}]}
    g = call("handoffGraph", {"agents": ag})
    m = g["per_model"][0]
    assert m["model"] == A
    assert [(e["from"], e["to"], e["tokens"]) for e in m["edges"]] == [
        ("perceive", "reason", 16), ("reason", "decide", 14), ("perceive", "decide", 16), ("reason", "act", 14)]
    # the edges add up to the stored overhead estimate (same basis)
    assert m["resent_tokens"] == ag["per_model"][0]["overhead"]["handoff_tokens_per_flow"]
    assert m["nodes"][0] == {"agent": "perceive", "latency_s": 1.0, "share": 0.5, "in_tokens": None, "out_tokens": 16}
    assert call("handoffGraph", {}) is None


def test_class_agent_time_stacks_steps_per_class():
    rows = [{"model": "mock:" + A, "class": c, "agent_name": a, "mean_wall_s": t, "n": 5}
            for c, ts in (("Benign", (1.0, 2.0, 1.0, 0.0)), ("DoS", (0.5, 0.5, 3.0, 1.0)))
            for a, t in zip(("perceive", "reason", "decide", "act"), ts)]
    c = call("classAgentTime", {"per_class": {"per_agent": rows}})
    assert c["classes"] == ["Benign", "DoS"] and c["max_total"] == 5.0
    dos = c["per_model"][0]["rows"][1]
    assert dos["total"] == 5.0 and dos["slowest_agent"] == "decide" and dos["n"] == 5
    assert [p["share"] for p in dos["parts"]] == [0.1, 0.1, 0.6, 0.2]
    assert call("classAgentTime", {"per_class": {"per_agent": []}}) is None


def _costed():
    return {"session": {"accuracy_available": True}, "environment": {"provider": "real"},
            "cost_energy": {"price": {"usd_per_hour": 0.8}, "per_model": [
                {"model": A, "cost_per_1k_flows_usd": 12.8 * 1000 / 3600 * 0.8, "wh_per_flow": 0.21, "wh_per_1k_flows": 210.0},
                {"model": B, "cost_per_1k_flows_usd": None, "wh_per_flow": None, "wh_per_1k_flows": None}]},
            "per_model": [{"model": A, "accuracy": {"accuracy": 0.25}, "efficiency": {"end_to_end": {"mean_latency_s": 12.8}}},
                          {"model": B, "accuracy": {"accuracy": 0.0}, "efficiency": {"end_to_end": {"mean_latency_s": 20.9}}}]}


def test_workload_projection_matches_the_stored_cost_basis():
    pj = call("workloadProjection", _costed(), {"flows_per_day": 20000})
    a, b = pj["models"]
    assert pj["price_source"] == "stored" and pj["usd_per_hour"] == 0.8
    assert abs(a["gpu_hours_per_day"] - 20000 * 12.8 / 3600) < 1e-9
    # same basis as the stored cost: 20 x the stored cost per 1,000 flows
    assert abs(a["cost_per_day"] - 20 * _costed()["cost_energy"]["per_model"][0]["cost_per_1k_flows_usd"]) < 1e-9
    assert abs(a["cost_per_month"] - 30 * a["cost_per_day"]) < 1e-9
    assert abs(a["kwh_per_day"] - 4.2) < 1e-12 and b["kwh_per_day"] is None
    assert abs(a["capacity_per_gpu_day"] - 6750) < 1e-9 and a["gpus_needed"] == 3 and abs(a["utilisation"] - 20000 / 6750) < 1e-12
    # your own price wins over the stored one; no price at all -> no cost
    assert call("workloadProjection", _costed(), {"flows_per_day": 1000, "usd_per_hour": "2"})["models"][1]["cost_per_day"] == 1000 * 20.9 / 3600 * 2
    s = _costed(); s["cost_energy"]["price"] = {}
    assert call("workloadProjection", s, {"flows_per_day": 1000})["models"][0]["cost_per_day"] is None
    # exactly one GPU's day is one GPU, not two
    assert call("workloadProjection", _costed(), {"flows_per_day": 6750})["models"][0]["gpus_needed"] == 1


def test_cost_per_valid_answer():
    s = _costed()
    s["output_reliability"] = {"per_model": [{"model": m["model"], "valid_rate": v} for m, v in zip(s["per_model"], (0.25, 0.0))]}
    a, b = call("costPerValid", s)
    assert abs(a["gpu_s_per_valid"] - 12.8 / 0.25) < 1e-12 and a["flows_per_valid"] == 4
    assert abs(a["usd_per_1k_valid"] - 4 * 12.8 * 1000 / 3600 * 0.8) < 1e-9 and abs(a["wh_per_valid"] - 0.84) < 1e-12
    assert b["gpu_s_per_valid"] is None and b["usd_per_1k_valid"] is None                # no valid answers
    s["session"]["accuracy_available"] = False                                           # works without labels
    assert call("costPerValid", s)[0]["flows_per_valid"] == 4
    del s["output_reliability"]
    assert call("costPerValid", s) is None                                               # older sessions


def test_deployment_fit_cells():
    s = {"per_model": [{"model": A, "efficiency": {"end_to_end": {"mean_latency_s": 1.4, "p95_latency_s": 2.0}}},
                       {"model": B, "efficiency": {"end_to_end": {"mean_latency_s": 8.0, "p95_latency_s": 12.5}}}],
         "memory": {"per_model": [{"model": A, "total_peak_mb": 8192}, {"model": B, "total_peak_mb": None, "reason": "no VRAM readings"}]},
         "cost_energy": {"per_model": [{"model": A, "cost_per_1k_flows_usd": 0.31}, {"model": B, "cost_per_1k_flows_usd": None, "cost_reason": "mock run"}]}}
    fit = call("deploymentFit", s)
    ids = [p["id"] for p in fit["profiles"]]
    a = dict(zip(ids, fit["models"][0]["cells"]))
    b = dict(zip(ids, fit["models"][1]["cells"]))
    assert a["gpu8"]["result"] == "pass"                       # at the limit counts as fitting
    assert a["rt2"]["result"] == "pass" and b["rt10"]["result"] == "fail" and b["rt60"]["result"] == "pass"
    assert abs(a["vol10k"]["value"] - 86400 / 1.4) < 1e-9 and a["vol100k"]["result"] == "fail"
    assert b["gpu8"] == {"id": "gpu8", "result": "no_data", "value": None, "reason": "no VRAM readings"}
    assert b["usd1"]["reason"] == "mock run"
    # B: batch (8 s) and 10,000 a day (86,400 / 8 = 10,800) only
    assert fit["models"][0]["passes"] == 9 and fit["models"][1]["passes"] == 2


def test_a_measured_zero_is_not_missing_but_an_absent_reading_is():
    s = copy.deepcopy(SESSION)
    for n in s["phase8"]["normalised"]:
        n["accuracy"] = 0.0                                   # both models 0% accurate: measured
    s["phase8"]["raw_criteria"] = [
        {"model": "mock:" + A, "accuracy_pct": 0.0, "latency_s": 2.0, "vram_mb": None, "tokens_total": 900},
        {"model": "mock:" + B, "accuracy_pct": 0.0, "latency_s": 3.0, "vram_mb": None, "tokens_total": 950}]
    pr = call("criteriaProfile", s)
    assert pr["missing"] == {"accuracy": False, "latency": False, "vram": True, "tokens": False}
    rows = {r["criterion"]: r for r in call("weightStability", s)["rows"]}
    assert "accuracy" not in rows and rows["latency"]["no_data"] is False and rows["vram"]["no_data"] is True


def _s(status, gpu, demo, metrics, n=40):
    return {"status": status, "gpu": gpu, "demo": demo, "n_flows": n, "metrics": metrics}


def test_run_estimate_uses_the_same_models_on_the_same_gpu():
    L4, A100 = "NVIDIA L4", "NVIDIA A100"
    hist = [_s("Done", L4, False, {A: {"mean_latency_s": 10.0, "n_flows": 40, "cost_per_1k_flows_usd": 2.0},
                                  B: {"mean_latency_s": 20.0, "n_flows": 40, "cost_per_1k_flows_usd": 4.0}}),
            _s("Done", L4, False, {A: {"mean_latency_s": 13.0, "n_flows": 20, "cost_per_1k_flows_usd": 3.0}}, n=20),
            _s("Done", A100, False, {A: {"mean_latency_s": 1.0, "n_flows": 40}}),          # other GPU: ignored
            _s("Demo", "Demo (no GPU)", True, {A: {"mean_latency_s": 0.001, "n_flows": 40}}),  # demo: ignored
            _s("Failed", L4, False, {A: {"mean_latency_s": 99.0, "n_flows": 40}})]          # unfinished: ignored
    e = call("runEstimate", hist, {"models": [A, B], "n_flows": 100, "gpu": L4, "demo": False})
    a, b = e["models"]
    assert a["sessions"] == 2 and a["mean_latency_s"] == pytest.approx((10 * 40 + 13 * 20) / 60)   # flow-weighted
    assert e["complete"] and e["seconds"] == pytest.approx(100 * a["mean_latency_s"] + 100 * 20.0)
    assert e["cost_usd"] == pytest.approx(100 * ((2 * 40 + 3 * 20) / 60) / 1000 + 100 * 4.0 / 1000)
    unknown = call("runEstimate", hist, {"models": [A, "org/new"], "n_flows": 100, "gpu": L4, "demo": False})
    assert unknown["complete"] is False and unknown["seconds"] is None and unknown["unknown"] == ["org/new"]
    demo = call("runEstimate", hist, {"models": [A], "n_flows": 100, "demo": True})
    assert demo["seconds"] == pytest.approx(0.1) and demo["cost_usd"] is None



def test_the_planner_and_estimates_read_standard_runs_only():
    """A run at another model size or number of agents never sets a model's time per alert in
    the planner, the projected cost or the New benchmark estimate; measuredCells keeps them all."""
    G = "NVIDIA GeForce RTX 3090"
    std = dict(_s("Done", G, False, {A: {"mean_latency_s": 4.4, "n_flows": 10, "cost_per_1k_flows_usd": 0.3}}),
               finished_at="2026-11-29T09:15:00Z", session_id="s-std")
    big = dict(_s("Done", G, False, {A: {"mean_latency_s": 14.1, "n_flows": 5, "cost_per_1k_flows_usd": 0.95}}),
               finished_at="2026-11-29T09:50:00Z", session_id="s-16", variant={"precision": "16bit", "agents": 10})
    old = dict(_s("Done", G, False, {A: {"mean_latency_s": 5.0, "n_flows": 10}}), finished_at="2026-11-01T00:00:00Z",
               session_id="s-old")                                          # stored before variants: standard
    hist = [std, big, old]
    rows = call("projectCost", hist, {"flows": 1000})
    assert [(r["model"], r["source_session"], r["latency_s_per_flow"]) for r in rows] == [(A, "s-std", 4.4)]
    e = call("runEstimate", hist, {"models": [A], "n_flows": 10, "gpu": G, "demo": False})
    assert e["models"][0]["sessions"] == 2 and e["models"][0]["mean_latency_s"] == pytest.approx(4.7)
    cells = call("measuredCells", hist, {})
    assert sorted((c["precision"], c["agents"], c["standard"]) for c in cells) == \
        [("16bit", 10, False), ("4bit", 4, True), ("4bit", 4, True)]


Z = 1.959964 + 0.841621


def test_sample_size_two_models():
    s = {"advanced": {"latency_cov": [{"model": "mock:" + A, "n": 40, "mean_latency_s": 10.0, "std_latency_s": 2.0},
                                      {"model": B, "n": 40, "mean_latency_s": 12.0, "std_latency_s": 3.0}]}}
    ss = call("sampleSize", s)
    assert ss["single"] is False and [m["model"] for m in ss["models"]] == [A, B]
    assert ss["mde_s"] == pytest.approx(Z * (4 / 40 + 9 / 40) ** 0.5)            # ~1.60 s
    assert ss["gap_s"] == 2.0 and ss["gap_detectable"] is True and ss["mde_rel"] == pytest.approx(ss["mde_s"] / 11)
    need = {r["target"]: r["flows"] for r in ss["needed"]}
    import math
    assert need[0.1] == math.ceil(Z * Z * (4 + 9) / (0.1 * 11) ** 2)               # 110 flows per model
    assert need[0.05] > need[0.1] > need[0.2]


def test_sample_size_one_model_and_missing_data():
    s = {"advanced": {"latency_cov": [{"model": A, "n": 25, "mean_latency_s": 4.0, "std_latency_s": 1.0}]}}
    ss = call("sampleSize", s)
    assert ss["single"] and ss["ci_half_s"] == pytest.approx(1.959964 * 1.0 / 5) and ss["ci_rel"] == pytest.approx(ss["ci_half_s"] / 4)
    assert call("sampleSize", {}) is None


def test_workload_projection_carbon():
    pj = call("workloadProjection", _costed(), {"flows_per_day": 20000, "grid_g_per_kwh": 475})
    a, b = pj["models"]
    assert a["co2_kg_per_day"] == pytest.approx(4.2 * 475 / 1000) and b["co2_kg_per_day"] is None   # B: no energy
    assert call("workloadProjection", _costed(), {"flows_per_day": 20000})["models"][0]["co2_kg_per_day"] is None


def test_tab_summaries_restate_stored_numbers():
    s = copy.deepcopy(SESSION)
    s["per_model"][0]["saw"] = {"composite_100": 51.5}
    s["per_model"][1]["saw"] = {"composite_100": 48.0}
    out = call("tabSummaries", s)
    r = out["ranking"]
    assert r["h"] == "model-a ranks first on the efficiency score, 51.5 against 48.0."
    assert [(c["label"], c["value"], c["best"]) for c in r["chips"]] == [("model-a", "51.5", True), ("model-b", "48.0", False)]
    assert out["performance"]["h"] == "model-a is the fastest, 12.5% quicker per flow."
    assert out["performance"]["s"] == "The gap is larger than chance (p = 0.010)."
    assert out["cost"]["h"] == "model-a is the cheapest: $0.0200 per 1,000 flows."
    assert "accuracy" not in out                                   # no confusion matrices in this fixture
    assert not any("\u2014" in (t.get("h", "") + (t.get("s") or "")) for t in out.values())   # no em dashes
    s["per_model"][1]["saw"] = {"composite_100": 51.5}
    s["relative_comparison"]["metrics"][0].update(winner="tie", note="within 5%")
    out = call("tabSummaries", s)
    assert out["ranking"]["h"] == "The two models tie on the efficiency score (51.5)."
    assert not any(c["best"] for c in out["ranking"]["chips"])
    assert out["performance"]["h"] == "The models are about equally fast."
    assert out["performance"]["s"] == "The gap is small (within 5%)."


def test_everyday_model_names():
    names = {"mistralai/Mistral-7B-Instruct-v0.3": "Mistral 7B", "meta-llama/Meta-Llama-3-8B-Instruct": "Llama 3 8B",
             "Qwen/Qwen2.5-7B-Instruct": "Qwen2.5 7B", "microsoft/Phi-3-mini-4k-instruct": "Phi-3 mini",
             "google/gemma-2-9b-it": "Gemma 2 9B", "org/model-a": "model-a", "mock-a": "mock-a"}
    for full, want in names.items():
        assert call("nick", full) == want, full


# ---------------------------------------------------------------- analysis expansion, phase 1
def _card():
    return {"per_model": [
                {"model": A, "efficiency": {"end_to_end": {"mean_latency_s": 1.0, "p95_latency_s": 2.0, "mean_tokens_per_flow": 900}}},
                {"model": B, "efficiency": {"end_to_end": {"mean_latency_s": 1.03, "p95_latency_s": 3.0, "mean_tokens_per_flow": 600}}}],
            "memory": {"per_model": [{"model": A, "total_peak_mb": 6000}, {"model": B, "total_peak_mb": None}]},
            "cost_energy": {"per_model": [{"model": A, "cost_per_1k_flows_usd": 0.5}, {"model": B, "cost_per_1k_flows_usd": None}]},
            "output_reliability": {"per_model": [{"model": A, "valid_rate": 1.0}, {"model": B, "valid_rate": 0.9}]}}


def test_scorecard_grades_each_model_against_the_best():
    sc = call("scorecard", _card())
    d = {x["key"]: x for x in sc["dims"]}
    lat = d["mean_latency_s"]["cells"]
    assert [c["grade"] for c in lat] == ["best", "best"] and abs(lat[1]["gap"] - 0.03) < 1e-9     # within 5%
    assert [c["grade"] for c in d["p95_latency_s"]["cells"]] == ["best", "behind"]                 # +50%
    assert [c["grade"] for c in d["tokens"]["cells"]] == ["behind", "best"]
    assert d["memory_mb"]["cells"][1]["grade"] == "no_data" and d["memory_mb"]["cells"][0]["grade"] == "best"
    assert [c["grade"] for c in d["valid_rate"]["cells"]] == ["best", "behind"]                    # 10 points lower


def test_what_changed_compares_with_the_latest_earlier_run():
    merged = {"runs": [{"session": "s1", "model": A, "created_at": "2026-10-01T00:00:00"},
                       {"session": "s2", "model": A, "created_at": "2026-10-02T00:00:00"},
                       {"session": "s3", "model": A, "created_at": "2026-10-03T00:00:00"},
                       {"session": "s3", "model": B, "created_at": "2026-10-03T00:00:00"}],
              "rows": [{"metric": "mean_latency_s", "values": [1.0, 2.0, 1.5, 3.0]},
                       {"metric": "mean_tokens_per_flow", "values": [100, 100, 102, 50]}]}
    wc = call("whatChanged", merged, "s3")
    a, b = wc["models"]
    assert a["previous"] == "s2" and b["previous"] is None                     # B never ran before
    lat = next(c for c in a["changes"] if c["metric"] == "mean_latency_s")
    assert lat["before"] == 2.0 and lat["now"] == 1.5 and lat["pct"] == -0.25 and lat["direction"] == "lower"
    tok = next(c for c in a["changes"] if c["metric"] == "mean_tokens_per_flow")
    assert tok["direction"] == "same"                                          # +2% is inside the 5% band


def test_efficiency_frontier_marks_who_is_beaten_on_both():
    s = _card()
    s["per_model"].append({"model": "org/model-c", "efficiency": {"end_to_end": {"mean_latency_s": 1.5, "mean_tokens_per_flow": 950}}})
    fr = call("efficiencyFrontier", s, "tokens")
    pts = {p["model"]: p for p in fr["points"]}
    assert fr["y"] == "tokens" and set(fr["available"]) == {"memory", "tokens", "cost"}
    assert pts[A]["frontier"] and pts[B]["frontier"]                           # faster vs fewer tokens: both on it
    assert not pts["org/model-c"]["frontier"] and set(pts["org/model-c"]["dominated_by"]) == {A, B}
    assert call("efficiencyFrontier", s, "nonsense")["y"] == "memory"          # falls back to the first available


# ---------------------------------------------------------------- analysis expansion, phase 3
def _trend(lat_a, lat_b):
    return {"latency_trend": {"per_model": [{"model": A, "points": [[i + 1, x, x] for i, x in enumerate(lat_a)]},
                                            {"model": B, "points": [[i + 1, x, x] for i, x in enumerate(lat_b)]}]}}


def test_queue_simulation_capacity_and_backlog():
    s = _trend([2.0] * 20, [10.0] * 20)                     # A: 30 flows/min, B: 6 flows/min
    q = call("queueSim", s, 12)                             # 12 flows/min = 0.2 per second
    a, b = q["models"]
    assert abs(a["capacity_per_min"] - 30) < 1e-9 and abs(a["utilisation"] - 0.4) < 1e-9 and a["keeps_up"] is True
    assert b["keeps_up"] is False and abs(b["backlog_per_hour"] - (0.2 - 0.1) * 3600) < 1e-9
    assert a["mean_wait_s"] < 2.0 < b["mean_wait_s"] and b["max_queue"] > a["max_queue"]
    assert call("queueSim", s, 12) == q                      # seeded: reproducible
    assert call("queueSim", {"latency_trend": {"per_model": [{"model": A, "points": []}]}}, 12)["models"][0]["measured"] is False


# ---------------------------------------------------------------- analysis expansion, phase 4
def _agents4():
    def ag(name, lat, i, o, cap=None, hit=0, mx=None):
        return {"agent": name, "n": 10, "mean_latency_s": lat, "mean_input_tokens": i, "mean_output_tokens": o,
                "failures": {"token_cap": cap, "hit_token_cap": hit if cap else None},
                "output_tokens_p50": o, "output_tokens_p95": o, "output_tokens_max": mx if mx is not None else o}
    return {"agents": {"label_agent": "decide", "handoffs": {"perceive": [], "reason": ["perceive"], "decide": ["reason", "perceive"], "act": ["reason"]},
                       "per_model": [{"model": A, "agents": [ag("perceive", 1.0, 400, 20, 160, 0, 30), ag("reason", 2.0, 430, 40, 50, 3, 50),
                                                             ag("decide", 0.5, 480, 2, 12, 0, 10), ag("act", 0.5, 60, 15)]}]},
            "drivers": {"per_model": [{"model": A, "input_scaling": {"slope_s_per_1k_tokens": 0.5}}]}}


def test_remove_agent_estimates_what_it_saves():
    ra = call("removeAgent", _agents4())
    m = ra["per_model"][0]
    by = {a["agent"]: a for a in m["agents"]}
    assert m["flow_s"] == 4.0 and by["decide"]["removable"] is False
    # perceive: own 1.0 s + its 20 output tokens re-read by reason and decide (40 tokens x 0.5 s per 1k)
    assert set(by["perceive"]["readers"]) == {"reason", "decide"} and abs(by["perceive"]["saves_s"] - 1.02) < 1e-9
    assert by["perceive"]["saves_tokens"] == 400 + 20 + 40 and abs(by["perceive"]["saves_share"] - 0.255) < 1e-9
    assert by["act"]["readers"] == [] and by["act"]["saves_s"] == 0.5


def test_budget_tuning_advice():
    bt = {a["agent"]: a for a in call("budgetTuning", _agents4())[0]["agents"]}
    assert bt["perceive"]["advice"] == "lower" and bt["perceive"]["suggest"] == 38          # max 30 of 160 -> 30 x 1.25
    assert bt["reason"]["advice"] == "raise" and bt["reason"]["suggest"] == 75 and bt["reason"]["hit_rate"] == 0.3
    assert bt["decide"]["advice"] == "fits" and bt["act"]["advice"] == "no_budget"


def test_energy_efficiency_price_compare_idle_and_recommend():
    s = _card()
    s["cost_energy"]["per_model"] = [{"model": A, "wh_per_flow": 0.5}, {"model": B, "wh_per_flow": None, "energy_reason": "mock run"}]
    s["cost_energy"]["price"] = {"usd_per_hour": 0.9, "source": "vast.ai live"}
    s["environment"] = {"provider": "real", "gpu_name": "NVIDIA L4"}
    e = call("energyEfficiency", s)
    assert e["models"][0]["flows_per_kwh"] == 2000 and e["models"][0]["tokens_per_wh"] == 1800 and e["models"][1]["reason"] == "mock run"
    pc = call("priceCompare", s, [{"name": "Cheap cloud", "usd_per_hour": 0.36}, {"name": "", "usd_per_hour": None}, {"name": "zero", "usd_per_hour": 0}])
    assert [o["name"] for o in pc["offers"]] == ["This session (vast.ai live)", "Cheap cloud"]          # empty and zero rows ignored
    assert abs(pc["offers"][1]["per_model"][0]["usd_per_1k_flows"] - 1.0 * 1000 / 3600 * 0.36) < 1e-12
    s["gpu_timeline"] = {"sampled": True, "has_util": True, "low_util_pct": 10, "per_model": [{"model": A, "low_util_share": 0.3, "low_util_energy_share": 0.2, "mean_util_pct": 61}]}
    ic = call("idleCost", s)
    assert ic["measured"] and ic["models"][0]["low_util_share"] == 0.3
    assert call("idleCost", {"gpu_timeline": {"sampled": False, "reason": "mock run"}})["reason"] == "mock run"
    r = call("recommend", s, "tokens", None)
    assert r["best"]["model"] == B and r["runner_up"]["model"] == A and not r["tie"] and abs(r["margin"] - 1 / 3) < 1e-9
    r = call("recommend", s, "tokens", 0.95)                       # B has 90% valid answers -> left out
    assert r["best"]["model"] == A and r["excluded"] == [B]
    assert call("recommend", s, "speed", None)["tie"] is True       # 1.00 s vs 1.03 s: within 5%
    assert call("recommend", s, "memory", None)["no_data"] == [B]


def _sess(sid, at, lat, *, status="Done", gpu="NVIDIA L4", fp="fp1", psh="set1", model=A, identity=True, sched=None):
    s = {"session_id": sid, "status": status, "created_at": at, "finished_at": at, "input_type": "CSV", "n_flows": 50,
         "schedule_id": sched, "metrics": {model: {"mean_latency_s": lat, "valid_rate": 1.0}}}
    if identity:
        s["identity"] = {"prepared_set_sha256": psh, "gpu_label": gpu, "settings_fingerprint": fp}
    else:                                     # the backend's own list: top-level hash and fingerprint
        s.update(prepared_set_sha256=psh, gpu=gpu, settings_fingerprint=fp)
    return s


def test_trends_group_by_model_and_setup_and_flag_drift():
    rows = [_sess("s1", "2026-01-01T00:00:00Z", 1.00), _sess("s2", "2026-01-02T00:00:00Z", 1.02, identity=False),
            _sess("s3", "2026-01-03T00:00:00Z", 0.98), _sess("s4", "2026-01-04T00:00:00Z", 1.40, sched="sch_1"),
            _sess("g2", "2026-01-05T00:00:00Z", 0.5, gpu="NVIDIA A100"),            # another GPU: its own series
            _sess("demo", "2026-01-06T00:00:00Z", 9.0, status="Demo", gpu="Demo (no GPU)"),
            _sess("run", "2026-01-06T00:00:00Z", 9.0, status="Running"),
            _sess("noid", "2026-01-07T00:00:00Z", 1.0, psh=None)]
    t = call("trends", rows)
    assert [len(s["points"]) for s in t["series"]] == [4, 1] and t["skipped"] == 1
    main = t["series"][0]
    assert [p["session_id"] for p in main["points"]] == ["s1", "s2", "s3", "s4"] and main["points"][3]["scheduled"]
    assert "NVIDIA L4" in main["label"] and "set set1" in main["label"]
    d = [x for x in t["drifts"] if x["metric"] == "mean_latency_s"]
    assert len(d) == 1 and d[0]["worse"] and abs(d[0]["baseline"] - 1.0) < 1e-12 and abs(d[0]["change"] - 0.4) < 1e-9
    assert not [x for x in t["drifts"] if x["metric"] == "valid_rate"]                 # unchanged: not flagged
    assert len(call("trends", rows, {"includeDemo": True})["series"]) == 3
    ts = call("trendSeries", main, "mean_latency_s")
    assert ts["lower_is_better"] and ts["drift"]["flagged"] and ts["points"][1]["delta"] is not None
    assert abs(ts["points"][3]["delta"] - (1.40 - 0.98) / 0.98) < 1e-9
    # a small move inside the runs' usual spread is never flagged
    quiet = [_sess("q%d" % i, "2026-02-0%dT00:00:00Z" % (i + 1), v) for i, v in enumerate([1.0, 1.2, 0.9, 1.1, 1.15])]
    assert not call("trends", quiet)["drifts"]
    # fewer than three runs: no drift judgement at all
    assert not call("trends", rows[:2])["drifts"] and not call("trendSeries", call("trends", rows[:2])["series"][0], "mean_latency_s")["drift"]["enough"]


# ---- report sections: one plain answer line per section (2026-11-10 report layout) ----
REAL_A, REAL_B = "mistralai/Mistral-7B-Instruct-v0.3", "Qwen/Qwen2.5-7B-Instruct"


def _report_session():
    return {
        "session": {"n_flows": 200, "provider": "real"},
        "environment": {"provider": "real"},
        "per_model": [
            {"model": REAL_A, "efficiency": {"end_to_end": {"mean_latency_s": 2.0, "p95_latency_s": 3.0, "mean_tokens_per_flow": 900}}},
            {"model": REAL_B, "efficiency": {"end_to_end": {"mean_latency_s": 3.0, "p95_latency_s": 4.0, "mean_tokens_per_flow": 800}}},
        ],
        "output_reliability": {"per_model": [
            {"model": REAL_A, "valid_rate": 1.0, "empty": 0, "truncated": 0, "unparseable": 0,
             "verdict_consistency": {"checked": 200, "agree": 200, "rate": 1.0, "disagree": 0}},
            {"model": REAL_B, "valid_rate": 0.9, "empty": 5, "truncated": 15, "unparseable": 0,
             "verdict_consistency": {"checked": 200, "agree": 190, "rate": 0.95, "disagree": 10}},
        ]},
        "memory": {"per_model": [{"model": REAL_A, "total_peak_mb": 5000}, {"model": REAL_B, "total_peak_mb": 9216}]},
        "cost_energy": {"per_model": [
            {"model": REAL_A, "cost_per_1k_flows_usd": 0.12, "wh_per_flow": 0.5},
            {"model": REAL_B, "cost_per_1k_flows_usd": 0.20, "wh_per_flow": 0.8}]},
        "gpu_health": {"available": True, "status": "check", "per_model": [
            {"model": REAL_A, "status": "normal", "reasons": []},
            {"model": REAL_B, "status": "check", "reasons": ["the GPU reached 88 °C"]}]},
        "relative_comparison": {"models": [REAL_A, REAL_B], "metrics": [
            {"metric": "mean_latency_s", "available": True, "winner": REAL_A, "runner_up": REAL_B, "pct_better": 33.3}]},
        "accuracy_stats": {"labelled": True, "per_model": [
            {"model": REAL_A, "accuracy": 0.8, "ci95": [0.74, 0.85]}, {"model": REAL_B, "accuracy": 0.6, "ci95": [0.53, 0.66]}],
            "pairs": [{"a": REAL_A, "b": REAL_B, "differ": True}]},
    }


def test_section_answers_restate_stored_numbers_in_plain_words():
    out = call("sectionAnswers", _report_session())
    assert out["Did every flow get a usable answer?"].startswith("Not always. Qwen2.5 7B gave a usable answer for 90% of flows")
    assert out["Where do answers fail?"] == "Qwen2.5 7B fails most, with 20 answers empty, cut off or unreadable (15 hit the token budget)."
    assert out["Do the explanations match the verdict?"] == "Mostly. At worst, Qwen2.5 7B's explanation names a different class in 10 of 200 flows."
    assert out["How much GPU memory does it need?"] == "Mistral 7B needs the least, 4.9 GB at its peak, and Qwen2.5 7B the most, 9.0 GB."
    assert out["What does it cost per 1,000 flows?"] == "Mistral 7B is cheapest at $0.12 per 1,000 flows; Qwen2.5 7B costs $0.20."
    assert out["How energy-efficient is each model?"] == "Mistral 7B does the most work per unit of energy: 2,000 flows per kWh."
    assert out["Which model is faster, and by how much?"] == "Mistral 7B is 33% faster per flow than Qwen2.5 7B."
    assert out["Can these results be trusted?"].startswith("With care. The GPU was not in a normal state while Qwen2.5 7B ran")
    assert "1 of 1 model pairs differ by more than chance" in out["Are the accuracy differences real?"]
    assert "How many flows can one GPU handle?" in out and "43,200 flows a day with Mistral 7B" in out["How many flows can one GPU handle?"]
    for text in out.values():                 # plain copy: everyday names, no em dashes
        assert "—" not in text and "Instruct" not in text and "mistralai/" not in text


def test_section_answers_say_not_measured_and_demo_plainly():
    s = _report_session()
    s["session"]["provider"] = s["environment"]["provider"] = "mock"
    s["memory"] = {"per_model": [{"model": REAL_A, "total_peak_mb": None, "reason": "mock/CPU run: no GPU memory to measure"}]}
    out = call("sectionAnswers", s)
    assert out["Can these results be trusted?"].startswith("Not as measurements. This is a demo run")
    assert out["How much GPU memory does it need?"] == "Not measured in this run (mock/CPU run: no GPU memory to measure)."
    assert "How many flows can one GPU handle?" not in out          # simulated times: no capacity claim


def test_section_answers_skip_sections_without_data():
    assert call("sectionAnswers", {"per_model": []}) == {"Can these results be trusted?": call("sectionAnswers", {"per_model": []})["Can these results be trusted?"]}


def test_plain_text_translates_drift_notes_and_full_names():
    t = call("plainText", "Stable over the run: no significant trend (Spearman rho -0.24, p = 0.25; last/first quarter medians 0.91x). "
             "mock:" + REAL_A + " — ok", [REAL_A])
    assert t == "Stable over the run, no trend beyond chance (p = 0.25, last quarter 0.91× the first). Mistral 7B, ok"


def test_scorecard_answer_names_every_leader():
    s = _report_session()
    s["per_model"].append({"model": "microsoft/Phi-3-mini-4k-instruct", "efficiency": {"end_to_end": {"mean_latency_s": 2.05, "p95_latency_s": 3.05, "mean_tokens_per_flow": 800}}})
    out = call("sectionAnswers", s)["How do the models compare, criterion by criterion?"]
    assert out == "Mistral 7B is best (or within 5% of it) on 5 of 6 measured criteria, and Phi-3 mini on 3."


# ---- the headline and the efficiency score: one sentence when they point different ways (2026-11-24)
def _verdict_session(scores):
    rel = {"models": ["A/Alpha-7B", "B/Beta-8B"],
           "efficiency_verdict": {"verdict": "more_efficient", "model": "A/Alpha-7B",
                                  "wins": {"A/Alpha-7B": ["mean_peak_vram_mb"], "B/Beta-8B": []}}}
    return {"relative_comparison": rel,
            "per_model": [{"model": m, "saw_efficiency_only": {"composite_100": v}} for m, v in zip(rel["models"], scores)]}


def test_verdict_vs_score_explains_a_tie_or_a_disagreement_and_stays_quiet_otherwise():
    tie = call("verdictVsScore", _verdict_session([62.34, 62.34]))
    assert "ahead on working memory" in tie and "the two tie at 62.3" in tie
    other = call("verdictVsScore", _verdict_session([62.3, 64.1]))
    assert "comes first, 64.1 against 62.3" in other
    assert call("verdictVsScore", _verdict_session([70.0, 62.3])) is None        # they agree


# ---- fair setup comparison (Leaderboard "Size & agents", Cost planner "Plan from") ----
def _run(sid, idx, p, n, lat, mb, tok, cost, wh, valid, acc, flows=10, exp="exp_1", gpu="RTX 3090", ps="abc"):
    return {"session_id": sid, "status": "Done", "experiment": {"id": exp, "index": idx, "total": 4}, "variant": {"precision": p, "agents": n},
            "gpu": gpu, "prepared_set_sha256": ps, "n_flows": flows, "run_name": "runs/cicids_full_300_20261129-092511_ab12", "input_type": "CSV",
            "finished_at": "2026-11-29T09:%02d:00Z" % idx,
            "metrics": {"Qwen/Qwen2.5-7B-Instruct": {"mean_latency_s": lat, "total_peak_mb": mb, "mean_tokens_per_flow": tok,
                                                      "cost_per_1k_flows_usd": cost, "wh_per_flow": wh, "valid_rate": valid, "accuracy": acc, "n_flows": flows}}}


GROUP = [_run("s1", 1, "4bit", 2, 3.4116, 6606.9, 2231.8, 0.22902, 0.2321, 1, 0.2),
         _run("s2", 2, "4bit", 4, 4.4948, 6606.9, 2668.1, 0.30173, 0.3073, 1, 0.2),
         _run("s3", 3, "8bit", 2, 9.9172, 10488.9, 2236.9, 0.66574, 0.6222, 0.9, 0.3),
         _run("s4", 4, "8bit", 4, 12.0862, 10488.9, 2602.1, 0.81134, 0.7565, 1, 0.4),
         # the same file and GPU, but 5 alerts: another group (its own experiment)
         _run("s5", 1, "16bit", 1, 1.5, 15704.9, 1066, 0.1007, 0.0937, 1, 0.4, flows=5, exp="exp_2"),
         _run("s6", 2, "16bit", 10, 14.08, 15870.9, 5615.8, 0.9452, 0.9735, 0.6, 0.2, flows=5, exp="exp_2")]


def test_setup_groups_keep_only_the_same_base_and_one_price():
    gs = call("setupGroups", GROUP + [_run("s7", 5, "16bit", 4, 5.0, 16000, 2000, 0.3, 0.3, 1, 0.2, gpu="A100")])
    assert [g["id"] for g in gs] == ["exp_1", "exp_2"] and gs[0]["name"] == "cicids_full_300"
    assert gs[0]["n_setups"] == 4 and gs[0]["left_out"] == ["s7"]          # another GPU: left out, said so
    assert abs(gs[0]["price_per_hour"] - 0.2417) < 0.001                   # the price every run paid
    assert all(abs(c["cost_per_1k_usd"] - 1000 * c["latency_s"] / 3600 * gs[0]["price_per_hour"]) < 1e-9 for c in gs[0]["cells"])


def test_rank_setups_ties_and_usable_first():
    g = call("setupGroups", GROUP)[0]
    lat = call("rankSetups", g, "latency_s", None)
    assert [(r["precision"], r["agents"], r["place"]) for r in lat["rows"]] == [("4bit", 2, 1), ("4bit", 4, 2), ("8bit", 2, 3), ("8bit", 4, 4)]
    assert lat["small"] and [r["best"] for r in lat["rows"]] == [True, False, False, False]
    assert [r["low_usable"] for r in lat["rows"]] == [False, False, True, False]   # 90% against 100%: flagged
    mem = call("rankSetups", g, "total_mb", None)
    assert [r["place"] for r in mem["rows"]] == [1, 1, 3, 3] and mem["rows"][0]["tied"]
    tok = call("rankSetups", g, "tokens_per_flow", None)                   # 2232 and 2237: within 5%, one place
    assert [r["place"] for r in tok["rows"]][:2] == [1, 1] and [r["best"] for r in tok["rows"]][:2] == [True, False]


def test_project_setups_one_price_and_cheapest_ties():
    g = call("setupGroups", GROUP)[0]
    rows = call("projectSetups", g, {"flows": 10000})
    by = {(r["precision"], r["agents"]): r for r in rows}
    assert by[("4bit", 2)]["gpus_all_day"] == 1 and by[("8bit", 4)]["gpus_all_day"] == 2
    assert by[("4bit", 2)]["cheapest"] and by[("4bit", 4)]["cheapest"] and not by[("8bit", 4)]["cheapest"]
    assert by[("4bit", 2)]["fastest"] and not by[("8bit", 2)]["fastest"] and by[("8bit", 2)]["low_usable"]
    assert abs(by[("4bit", 4)]["day_usd"] - 24 * g["price_per_hour"]) < 1e-9
    priced = call("projectSetups", g, {"flows": 10000, "price": 1.0})
    assert all(r["usd_per_gpu_hour"] == 1.0 and r["day_usd"] == r["gpus_all_day"] * 24 for r in priced)


def test_project_setups_no_tag_when_every_setup_ties():
    g = call("setupGroups", GROUP)[0]
    rows = call("projectSetups", g, {"flows": 100})                   # every setup fits on 1 GPU
    assert not any(r["cheapest"] for r in rows) and all(r["all_cheapest"] for r in rows)


def _gate_session(rows):
    """rows: (model, missed, n_attacks, false escalations, n_benign, valid rate, SAW efficiency)."""
    lim = {"max_missed_attack_rate": 0.15, "max_false_escalation_rate": 0.3, "min_valid_rate": 0.95}
    return {"session": {"n_flows": 10},
            "triage": {"gate": lim, "per_model": [{"model": m, "missed_attacks": a, "n_attacks": na, "false_escalations": f, "n_benign": nb} for m, a, na, f, nb, _, _ in rows]},
            "output_reliability": {"per_model": [{"model": m, "valid_rate": v} for m, *_, v, _ in rows]},
            "per_model": [{"model": m, "saw_efficiency_only": {"composite_100": s}} for m, *_, s in rows]}


def test_gate_verdict_puts_the_triage_gate_first():
    one = call("gateVerdict", _gate_session([("Qwen/Qwen2.5-7B-Instruct", 0, 8, 1, 2, 1.0, 100)]), "Qwen2.5 7B, 4-bit, 2 agents")
    assert one["head"] == "Qwen2.5 7B, 4-bit, 2 agents does not meet the triage gate. One alert away."
    assert one["sub"] == "It escalated 1 of 2 benign alerts. It caught all 8 attacks and every answer was usable."
    two = call("gateVerdict", _gate_session([("a/Fast", 6, 8, 0, 2, 1.0, 99), ("b/Careful", 1, 8, 0, 2, 1.0, 70)]))
    assert two["head"] == "Careful is the best model for triage."              # passes, though less efficient
    assert two["sub"].startswith("It meets every triage limit, the only one of the 2 models that does.")
    none = call("gateVerdict", _gate_session([("a/A", 3, 8, 0, 2, 1.0, 90), ("b/B", 2, 8, 0, 2, 1.0, 80)]))
    assert none["head"] == "No model meets the triage gate. Closest: B, one alert away."
    unlabelled = _gate_session([("a/A", 0, 8, 0, 2, 1.0, 90)])
    unlabelled["triage"]["per_model"][0].pop("n_attacks")
    assert call("gateVerdict", unlabelled) is None                              # no labels: the efficiency headline stays


def test_group_gate_line_places_this_run_in_its_group():
    lim = {"max_missed_attack_rate": 0.15, "max_false_escalation_rate": 0.3, "min_valid_rate": 0.95}
    cells = [{"key": k, "label": k, "missed": a, "n_attacks": 8, "fe": f, "n_benign": 2, "valid_rate": v, "n_flows": 10, "saw": s}
             for k, a, f, v, s in [("4-bit, 2 agents", 0, 1, 1.0, 100), ("4-bit, 4 agents", 6, 0, 1.0, 99.7),
                                   ("8-bit, 2 agents", 1, 0, 0.9, 75.2), ("8-bit, 4 agents", 3, 1, 1.0, 69.4)]]
    me = call("groupGateLine", cells, lim, "4-bit, 2 agents")["line"]
    assert me == ("No setup meets the triage gate. This one is the closest, one alert away. 8-bit, 2 agents is also one alert away, "
                  "and this one has the better SAW efficiency (100 against 75).")
    assert call("groupGateLine", cells, lim, "8-bit, 2 agents")["line"].endswith("This one is also one alert away, with a lower SAW efficiency.")
    assert call("groupGateLine", cells, lim, "4-bit, 4 agents")["line"].endswith("This one is 5 alerts away.")


STUDY5 = ["Brute Force", "Volumetric DDoS", "Port Scanning", "DoS Hulk", "Benign"]
LAB6 = ["Benign", "Port Scan", "Brute Force", "HTTP Flood", "Slow DoS", "Web Attack"]


def test_only_an_own_capture_with_the_wrong_attack_names_is_not_ranked():
    s = lambda scheme, classes: {"class_scheme": scheme, "identity": {"settings": {"classes": classes}}}  # noqa: E731
    assert call("wrongClasses", s("lab-6", STUDY5)) is True
    assert call("wrongClasses", s("lab-6", LAB6)) is False
    assert call("wrongClasses", s(None, STUDY5)) is False and call("wrongClasses", {"class_scheme": "lab-6"}) is False
    res = {"session": {"class_scheme": "lab-6"}, "session_identity": {"settings": {"classes": STUDY5}}}
    assert call("wrongClasses", res) is True


def test_the_gate_reads_the_whole_capture():
    res = {"session": {"n_flows": 200}, "ids": {"n_flows_in": 200, "n_alerts": 200, "llm_calls_saved_share": 0.0, "sampled": False},
           "per_model": [], "lab_dataset": {"gate": {"total_flows": 9426, "flagged": 716, "flagged_rf": 700, "flagged_suricata": 100}}}
    g = call("gateTotals", res)
    assert g["line"] == "9,426 flows checked, 716 flagged, 200 sent to the LLMs" and g["cleared_text"] == "92%"
    line = call("sectionAnswers", res)["How did the IDS and the LLM split the work?"]
    assert line == "The gate checked 9,426 flows, cleared 92% of them and flagged 716. This run sent 200 of the flagged flows to the LLMs."
    res["lab_dataset"]["gate"] = {"total_flows": 9133, "flagged": 80}
    assert call("gateTotals", res)["cleared_text"] == "over 99%"
    assert call("gateTotals", {"session": {"n_flows": 5}}) is None


def test_the_planner_opens_on_the_newest_benchmark():
    G = "NVIDIA GeForce RTX 3090"
    old = dict(_s("Done", G, False, {A: {"mean_latency_s": 4.0}, B: {"mean_latency_s": 5.0}}), finished_at="2026-11-01T00:00:00Z", prepared_set_sha256="old")
    new = dict(_s("Done", G, False, {A: {"mean_latency_s": 4.0}}), finished_at="2026-12-27T00:00:00Z", prepared_set_sha256="new")
    assert [g["id"] for g in call("plannerSets", [old, new])] == ["new", "old"]


def _labelled(models, n_flows=80):
    """models: (name, efficiency, confusion, latency, missed, attacks, fe, benign, valid)"""
    return {"session": {"n_flows": n_flows, "accuracy_available": True},
            "triage": {"gate": {"max_missed_attack_rate": 0.15, "max_false_escalation_rate": 0.3, "min_valid_rate": 0.95},
                       "per_model": [{"model": m, "missed_attacks": a, "n_attacks": na, "false_escalations": f, "n_benign": nb}
                                     for m, _, _, _, a, na, f, nb, _ in models]},
            "output_reliability": {"per_model": [{"model": x[0], "valid_rate": x[8]} for x in models]},
            "per_model": [{"model": m, "saw_efficiency_only": {"composite_100": s}, "accuracy": {"accuracy": 0.5, "confusion": cm},
                           "efficiency": {"end_to_end": {"mean_latency_s": lat}}} for m, s, cm, lat, *_ in models]}


# bench-05 (80 alerts, 2026-12-27) as stored, zeros left out
BENCH05 = [
    ("mistralai/Mistral-7B-Instruct-v0.3", 56.62, {"Benign": {"Benign": 2, "Slow DoS": 7, "HTTP Flood": 3, "Web Attack": 8, "Brute Force": 1, "Unparseable": 1},
     "Web Attack": {"Benign": 1, "Slow DoS": 3}, "Brute Force": {"Benign": 7, "Slow DoS": 18, "HTTP Flood": 1, "Web Attack": 8, "Brute Force": 20}}, 14.46, 8, 58, 19, 22, 0.9875),
    ("meta-llama/Meta-Llama-3-8B-Instruct", 64.25, {"Benign": {"Port Scan": 12, "HTTP Flood": 3, "Web Attack": 7}, "Web Attack": {"Port Scan": 3, "Web Attack": 1},
     "Brute Force": {"Benign": 35, "Port Scan": 11, "Web Attack": 5, "Brute Force": 3}}, 10.61, 35, 58, 10, 22, 1.0),
    ("Qwen/Qwen2.5-7B-Instruct", 70.98, {"Benign": {"Benign": 13, "Slow DoS": 3, "Port Scan": 5, "HTTP Flood": 1}, "Web Attack": {"Benign": 2, "Port Scan": 2},
     "Brute Force": {"Benign": 39, "Slow DoS": 3, "Port Scan": 12}}, 7.79, 41, 58, 4, 22, 1.0),
    ("microsoft/Phi-3-mini-4k-instruct", 59.02, {"Benign": {"Benign": 9, "Brute Force": 8, "Unparseable": 5}, "Web Attack": {"Brute Force": 1, "Unparseable": 3},
     "Brute Force": {"Benign": 16, "Slow DoS": 3, "Brute Force": 33, "Unparseable": 2}}, 12.20, 16, 58, 8, 22, 0.875)]


def test_the_headline_is_the_best_balance_not_the_fastest():
    from agentmeter.server.sessions import balanced_score, macro_f1
    b = call("balance", _labelled(BENCH05))
    assert b["kind"] == "balanced" and b["head"] == "Phi-3 mini has the best balance, but it fails the safety check."
    assert b["warn"].startswith("No model passes the safety check yet. Phi-3 mini misses 28% of attacks (limit 15%)")
    assert b["tiles"][3][:2] == ["Fastest model", "7.79 s"] and b["tiles"][3][2].startswith("Qwen2.5 7B")
    for r in b["rows"]:                                   # the server's Python gives the same numbers as the page
        m = next(x for x in BENCH05 if x[0] == r["key"])
        assert abs(r["f1"] - macro_f1(m[2])) < 1e-12 and abs(r["balanced"] - balanced_score(m[1], macro_f1(m[2]))) < 1e-9


def test_every_kind_of_session_gets_a_headline():
    ok = {"A": {"A": 8}, "Benign": {"Benign": 2}}
    one = call("balance", _labelled([("a/Solo", 80.0, ok, 2.0, 0, 8, 0, 2, 1.0)]))
    assert one["head"] == "Solo has a Balanced score of 88.9 of 100, and it passes the safety check." and not one["warn"]
    un = _labelled([("a/Slow", 40.0, {}, 4.0, 0, 8, 0, 2, 1.0), ("b/Quick", 90.0, {}, 1.0, 0, 8, 0, 2, 1.0)])
    un["session"]["accuracy_available"] = False
    del un["triage"]
    b = call("balance", un)
    assert b["kind"] == "efficiency" and b["head"] == "Quick is the most efficient model." and "no labels" in b["sub"]
    wrong = _labelled(BENCH05[:2])
    wrong["session"]["class_scheme"] = "lab-6"
    wrong["session_identity"] = {"settings": {"classes": STUDY5}}
    b = call("balance", wrong)
    assert b["kind"] == "not_ranked" and b["score"] is None
    zero = call("balance", _labelled([("a/A", 80.0, {"A": {"B": 5}}, 1.0, 5, 5, 0, 0, 1.0), ("b/B", 70.0, {"A": {"B": 5}}, 1.0, 5, 5, 0, 0, 1.0)]))
    assert zero["head"] == "No model has a Balanced score above 0, because no answer was correct."
    none = call("balance", {"session": {}, "per_model": [{"model": "a/A", "efficiency": {"end_to_end": {"mean_latency_s": 2.0}}}]})
    assert none["kind"] == "none" and none["head"].startswith("A takes 2.00 s")


def test_all_captures_together_adds_up_the_answers_first():
    from agentmeter.server.sessions import balanced_score, leaderboard_s, macro_f1
    lim = {"max_missed_attack_rate": 0.15, "max_false_escalation_rate": 0.3, "min_valid_rate": 0.95}
    c1, c2 = {"Benign": {"Benign": 4}, "Port Scan": {"Port Scan": 1, "Benign": 5}}, {"Brute Force": {"Brute Force": 18, "Benign": 2}}
    def s(sid, sha, cm, n, **kw):  # noqa: E306
        row = {"n_flows": n, "saw_eff_composite_100": 60.0, "accuracy": 0.5, "macro_f1": macro_f1(cm), "balanced": balanced_score(60.0, macro_f1(cm)),
               "answers": {"confusion": cm, "missed": 2, "n_attacks": 10, "fe": 0, "n_benign": 4, "valid_rate": 1.0, "limits": lim}}
        return {"session_id": sid, "class_scheme": "lab-6", "labelled": True, "n_flows": n, "metrics": {"a/A": row},
                "identity": {"prepared_set_sha256": sha, "gpu_label": "G", "settings_fingerprint": "f", "provider": "hf", "settings": {"classes": LAB6}}, **kw}
    ss = [s("new", "x", c1, 10), s("old-repeat", "x", c2, 10), s("other", "y", c2, 20)]
    out = leaderboard_s(ss, "balanced")
    pool, = out["pooled"]
    assert pool["sessions"] == ["new", "other"] and pool["n_flows_per_session"] == 30      # the newest run of each capture
    want = macro_f1({**c1, **c2})
    assert abs(pool["rows"][0]["balanced"] - balanced_score(60.0, want)) < 1e-9 and pool["rows"][0]["safety"]["pass"] is False
    ss[0]["demo"] = ss[1]["demo"] = True
    assert leaderboard_s(ss, "balanced")["pooled"] == []
    for x in ss:
        x["metrics"]["a/A"].update(answers=None, balanced=None)
    assert {g["ranked_by"] for g in leaderboard_s(ss, "balanced")["groups"]} == {"saw_eff_composite_100"}   # no labels: efficiency
