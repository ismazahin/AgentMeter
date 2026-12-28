"""Speed, cost and percentage claims in written text, against the measured values: the explainer's
check (agentmeter/session/explain.py claim_problem) and the page's (web/insights.js claimProblem)
must agree on every sentence below."""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from agentmeter.session import explain as E

REPO = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")
M, L, P, Q = ("mistralai/Mistral-7B-Instruct-v0.3", "meta-llama/Meta-Llama-3-8B-Instruct",
              "microsoft/Phi-3-mini-4k-instruct", "Qwen/Qwen2.5-7B-Instruct")
# bench-05 of 2026-12-27: seconds per flow; the other values are made up around them
LAT, COST = {M: 14.46, L: 10.61, P: 12.20, Q: 7.79}, {M: 0.93, L: 0.68, P: 0.75, Q: 0.47}
RES = {
    "session": {"n_flows": 80, "accuracy_available": True},
    "environment": {"provider": "real", "gpu_name": "NVIDIA GeForce RTX 3090"},
    "per_model": [{"model": m, "efficiency": {"end_to_end": {"mean_latency_s": v, "p95_latency_s": 20 - v, "mean_tokens_per_flow": 4000 + 10 * v}}}
                  for m, v in LAT.items()],
    "cost_energy": {"per_model": [{"model": m, "cost_per_1k_flows_usd": v, "wh_per_1k_flows": 1000 * v} for m, v in COST.items()]},
    "memory": {"per_model": [{"model": m, "working_mean_mb": 300 + v, "total_peak_mb": 5000 + 100 * v} for m, v in LAT.items()]},
    "agents": {"agent_order": ["perceive", "reason", "decide", "act"], "per_model": []},
}
WRONG = [
    # the sentences the site showed
    "Mistral 7B is the fastest model, taking 14.46 s per flow on average.",
    "Mistral 7B and Llama 3 8B are the fastest models, with average times of 14.46 s and 10.61 s per flow, respectively.",
    "Qwen2.5 7B is 26.6% faster than Mistral 7B on mean end-to-end latency per flow, beyond chance.",      # that gap is against Llama
    "The fastest model is Phi-3 mini.",
    "Qwen2.5 7B is the slowest model.",
    "Llama 3 8B is the cheapest, at $0.68 per 1,000 flows.",
    "Mistral 7B is faster than Qwen2.5 7B.",
    "Qwen2.5 7B is more expensive than Llama 3 8B.",
    "Mistral 7B and Qwen2.5 7B are the fastest and slowest models, respectively.",
    "Every answer was valid. Mistral 7B is the cheapest.",
    "Qwen2.5 7B is 80% faster than Llama 3 8B.",
    "Qwen2.5 7B is the fastest on p95 latency.",
]
RIGHT = [
    "Qwen2.5 7B is the fastest model, taking 7.79 s per flow on average.",
    "Qwen2.5 7B and Llama 3 8B are the fastest models, with average times of 7.79 s and 10.61 s per flow, respectively.",
    "Qwen2.5 7B is 26.6% faster than Llama 3 8B on mean end-to-end latency per flow, beyond chance.",
    "Qwen2.5 7B is 46% faster than Mistral 7B.",
    "Mistral 7B is 86% slower than Qwen2.5 7B.",
    "The slowest model is Mistral 7B.",
    "Qwen2.5 7B and Mistral 7B are the fastest and slowest models, respectively.",
    "Qwen2.5 7B is the fastest and cheapest model.",
    "Mistral 7B is slower than Llama 3 8B and Qwen2.5 7B is the fastest.",
    "Mistral 7B is not the fastest model.",
    "Llama 3 8B is the second fastest model.",
    "Perceive is the slowest step for Qwen2.5 7B.",
    "For Qwen2.5 7B, Reason is the slowest.",
    "Mistral 7B is the fastest on p95 latency.",
    "Llama 3 8B is cheaper than Mistral 7B.",
    "Qwen2.5 7B uses less memory than Mistral 7B.",
    "Mistral 7B gives usable answers 96% of the time.",
]


def js(expr: str, *args):
    out = subprocess.run([NODE, "-e", "const I=require(%s);const a=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(JSON.stringify(%s))"
                          % (json.dumps(str(REPO / "web" / "insights.js")), expr)],
                         input=json.dumps(list(args)), capture_output=True, text=True, encoding="utf-8", check=True)
    return json.loads(out.stdout)


def test_the_explainer_rejects_wrong_claims_and_keeps_right_ones():
    d = E.build_digest(RES, None, E.load_config())
    assert [t for t in WRONG if E.claim_problem(t, d) is None] == []
    assert [(t, E.claim_problem(t, d)) for t in RIGHT if E.claim_problem(t, d)] == []
    assert "measured values" in E.rule_problem(WRONG[0], d)                # part of the rules every sentence passes


@pytest.mark.skipif(NODE is None, reason="node not available")
def test_the_page_agrees_with_the_explainer():
    got = js("a[1].map(t => I.claimProblem(a[0], t))", RES, WRONG + RIGHT)
    d = E.build_digest(RES, None, E.load_config())
    assert got == [E.claim_problem(t, d) for t in WRONG + RIGHT]


@pytest.mark.skipif(NODE is None, reason="node not available")
def test_a_saved_explanation_loses_only_its_wrong_sentences():
    ex = {"model": "x", "sections": {"summary": "However, every answer was valid. " + WRONG[0] + " Costs are low.",
                                     "tab.performance.h": WRONG[1], "tab.cost.h": "Qwen2.5 7B is the cheapest."}}
    out = js("I.checkExplanation(a[0], a[1])", RES, ex)
    assert out["sections"] == {"summary": "Every answer was valid. Qwen2.5 7B is the fastest model at 7.79 s per flow, and Mistral 7B is the slowest at 14.46 s. Costs are low.",
                               "tab.cost.h": "Qwen2.5 7B is the cheapest."}
    assert out["fixed"] == 2 and out["model"] == "x"


def test_one_model_or_missing_values_say_nothing():
    d = {"per_model": [{"name": "Mistral 7B", "mean_latency_s": 3}]}
    assert E.claim_problem("Mistral 7B is the fastest.", d) is None
    d["per_model"].append({"name": "Qwen2.5 7B"})
    assert E.claim_problem("Mistral 7B is the fastest.", d) is None
