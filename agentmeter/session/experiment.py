"""Experiments: one upload benchmarked at several model sizes (precision) and pipeline sizes
(number of agents), compared in charts.

A plain benchmark is the one-cell case: 4-bit, 4 agents. Each other combination of a precision and
an agent count is its own session (a "cell") on the same prepared flows, the same IDS threshold, the
same GPU and the same settings, differing only in those two factors. Precision and the pipeline are
part of the settings fingerprint, so cells are separate setups and never pooled with each other.

    precision  4bit (bitsandbytes NF4, double quantization, fp16 compute: the standard)
               8bit (bitsandbytes LLM.int8)
               16bit (no quantization: the weights in fp16)
    agents     1, 2, 3, 4, 6, 8, 10 (pipeline/agents.py LADDERS)
"""
from __future__ import annotations

import copy
import uuid
from typing import Any, Optional

from ..pipeline.agents import AGENT_COUNTS, DEFAULT_BUDGET, ROLE_KIND, STANDARD_AGENTS, ladder

STANDARD_PRECISION = "4bit"
PRECISIONS: dict[str, dict[str, Any]] = {
    "4bit": {"load_in_4bit": True, "load_in_8bit": False, "bnb_4bit_quant_type": "nf4",
             "bnb_4bit_use_double_quant": True, "bnb_4bit_compute_dtype": "float16"},
    "8bit": {"load_in_4bit": False, "load_in_8bit": True},
    "16bit": {"load_in_4bit": False, "load_in_8bit": False},
}
PRECISION_LABEL = {"4bit": "4-bit", "8bit": "8-bit", "16bit": "16-bit"}
# GPU memory per billion parameters for the weights (bytes per parameter), plus a fixed overhead
# (CUDA context, allocator) and one flow's working memory. 4-bit matches configs/model_rules.yaml.
GB_PER_B = {"4bit": 0.55, "8bit": 1.05, "16bit": 2.0}
OVERHEAD_GB = 1.5
WORKING_GB = 1.0
MAX_CELLS = 12


class ExperimentError(ValueError):
    def __init__(self, message: str, code: str = "bad_experiment"):
        super().__init__(message)
        self.code = code


def normalize_precisions(value: Any) -> list[str]:
    vals = [value] if isinstance(value, str) else list(value or [STANDARD_PRECISION])
    out = []
    for v in vals:
        k = str(v).strip().lower().replace("-", "").replace(" ", "")
        if k not in PRECISIONS:
            raise ExperimentError(f"unknown model size {v!r} (4bit | 8bit | 16bit)")
        if k not in out:
            out.append(k)
    return sorted(out, key=list(PRECISIONS).index)


def normalize_agents(value: Any) -> list[int]:
    vals = [value] if isinstance(value, (int, str)) else list(value or [STANDARD_AGENTS])
    out = []
    for v in vals:
        try:
            n = int(v)
        except (TypeError, ValueError):
            raise ExperimentError(f"number of agents must be a number, got {v!r}") from None
        if n not in AGENT_COUNTS:
            raise ExperimentError(f"no {n}-agent pipeline; the sizes are {', '.join(map(str, AGENT_COUNTS))}")
        if n not in out:
            out.append(n)
    return sorted(out)


def apply_variant(data: dict[str, Any], precision: Optional[str] = None, agents: Optional[int] = None) -> dict[str, Any]:
    """Set a session config's quantization and pipeline for one cell (in place; returns data)."""
    p = normalize_precisions(precision or STANDARD_PRECISION)[0]
    n = normalize_agents(agents or STANDARD_AGENTS)[0]
    hf = data.setdefault("model", {}).setdefault("hf", {})
    hf["quantization"] = copy.deepcopy(PRECISIONS[p])
    pl = data.setdefault("pipeline", {})
    pl["agents"] = ladder(n)
    # the output-token cap each agent really runs with (agents._max_tokens: a role the config does
    # not list gets its kind's default), written down so reports and later fits read the true caps.
    # The standard 4 agents are listed already, so a standard run's settings do not change.
    budgets = pl.get("max_new_tokens")
    if isinstance(budgets, dict) and budgets:
        for a in pl["agents"]:
            if not budgets.get(a) and ROLE_KIND.get(a):
                budgets[a] = DEFAULT_BUDGET[ROLE_KIND[a]]
    return data


def vram_need_gb(params_b: Optional[float], precision: str, agents: int = STANDARD_AGENTS) -> Optional[float]:
    """Rough GPU memory a model needs at this precision: weights + overhead + one flow's working
    memory, which grows with the number of agents (each re-reads every earlier output, so the last
    prompt is longer)."""
    if params_b is None:
        return None
    working = WORKING_GB * max(1.0, agents / STANDARD_AGENTS)
    return round(float(params_b) * GB_PER_B[precision] + OVERHEAD_GB + working, 1)


def plan(models: list[str], precisions: Any, agents: Any) -> dict[str, Any]:
    """The cells of an experiment, grouped into jobs: one job per (precision, agents) holding every
    model, ordered by precision then agent count (a model's cells of one precision run back to back)."""
    ps, ns = normalize_precisions(precisions), normalize_agents(agents)
    models = list(models)
    cells = [{"model": m, "precision": p, "agents": n} for p in ps for n in ns for m in models]
    if len(cells) > MAX_CELLS:
        raise ExperimentError(f"{len(cells)} runs is more than the {MAX_CELLS} an experiment may have; "
                              "untick a model, a size or a number of agents", "too_many_runs")
    jobs = [{"precision": p, "agents": n, "models": models} for p in ps for n in ns]
    return {"id": "exp_" + uuid.uuid4().hex[:16], "precisions": ps, "agents": ns, "models": models,
            "cells": cells, "jobs": jobs, "is_experiment": len(jobs) > 1}


QUANT_TEXT = {"4bit": "4-bit NF4", "8bit": "8-bit (LLM.int8)", "16bit": "16-bit (fp16)"}


def setup_text(variant: Optional[dict]) -> str:
    """How a session's model ran, for reports: "4-bit NF4, 4 agents"; a session stored before
    variants existed is the standard pipeline."""
    v = variant or {}
    p = v.get("precision") if v.get("precision") in QUANT_TEXT else STANDARD_PRECISION
    n = v.get("agents") or STANDARD_AGENTS
    return f"{QUANT_TEXT[p]}, {n} agent{'' if n == 1 else 's'}"


def label(precision: Optional[str], agents: Optional[int]) -> str:
    n = agents or STANDARD_AGENTS
    return f"{PRECISION_LABEL.get(precision or STANDARD_PRECISION, precision)}, {n} agent{'' if n == 1 else 's'}"


def variant_block(precision: Optional[str], agents: Optional[int]) -> dict[str, Any]:
    """What a session's results record about its cell: model size and pipeline size."""
    p = normalize_precisions(precision or STANDARD_PRECISION)[0]
    n = normalize_agents(agents or STANDARD_AGENTS)[0]
    return {"precision": p, "agents": n, "pipeline": ladder(n), "label": label(p, n),
            "standard": p == STANDARD_PRECISION and n == STANDARD_AGENTS}


NOT_GRADED = "not graded"


def ungrade(payload: dict[str, Any]) -> int:
    """A run at another model size or number of agents is not graded against the score targets,
    which are set for the standard pipeline (4-bit, 4 agents): every SAW tier becomes "not
    graded" (the score itself stays). Returns how many tiers were replaced."""
    n = 0

    def walk(x: Any) -> None:
        nonlocal n
        if isinstance(x, dict):
            if "tier" in x and ("composite_100" in x or "saw_100" in x) and x.get("tier") != NOT_GRADED:
                x["tier"], x["graded"] = NOT_GRADED, False
                n += 1
            for v in x.values():
                walk(v)
        elif isinstance(x, list):
            for v in x:
                walk(v)
    walk(payload)
    return n



def across_rows(runs: list[tuple[str, dict[str, Any]]], me: str) -> list[dict[str, Any]]:
    """One row per (run, model) of a Size & agents group, for the report's "Across the runs" part:
    [(session id, results)] -> label, agents, time and the slowest step, tokens, re-sent share,
    valid answers, cost and energy, and the triage gate's inputs. The same reading as the web's Across the runs cards."""
    def v(res):
        x = (res.get("session") or {}).get("variant") or {}
        return x.get("precision") or STANDARD_PRECISION, int(x.get("agents") or STANDARD_AGENTS)
    runs = sorted(runs, key=lambda r: (list(PRECISIONS).index(v(r[1])[0]) if v(r[1])[0] in PRECISIONS else 9, v(r[1])[1]))
    many = any(len(res.get("per_model") or []) > 1 for _, res in runs)
    out = []
    for sid, res in runs:
        p, n = v(res)
        ag = {m.get("model"): m for m in (res.get("agents") or {}).get("per_model") or []}
        rel = {m.get("model"): m for m in (res.get("output_reliability") or {}).get("per_model") or []}
        ce = {m.get("model"): m for m in (res.get("cost_energy") or {}).get("per_model") or []}
        tri = {m.get("model"): m for m in (res.get("triage") or {}).get("per_model") or []}
        for pm in res.get("per_model") or []:
            m = pm.get("model")
            e2e = (pm.get("efficiency") or {}).get("end_to_end") or {}
            agents = (ag.get(m) or {}).get("agents") or []
            top = max(agents, key=lambda a: a.get("mean_latency_s") or 0, default=None)
            c = ce.get(m) or {}
            out.append({"session_id": sid, "me": sid == me, "label": label(p, n) + (f" · {m.split('/')[-1]}" if many else ""),
                        "precision": p, "agents": n, "latency_s": e2e.get("mean_latency_s"), "p95_s": e2e.get("p95_latency_s"),
                        "slowest": (top or {}).get("agent"), "slowest_share": (top or {}).get("latency_share"),
                        "tokens": e2e.get("mean_tokens_per_flow"),
                        "resent": ((ag.get(m) or {}).get("overhead") or {}).get("handoff_share_of_total"),
                        "valid": (rel.get(m) or {}).get("valid_rate"),
                        "cost_1k": c.get("cost_per_1k_flows_usd"),
                        "wh_1k": c["wh_per_flow"] * 1000 if c.get("wh_per_flow") is not None else None,
                        # the triage gate's inputs (the report leads with the group's gate verdict)
                        "missed": (tri.get(m) or {}).get("missed_attacks"), "n_attacks": (tri.get(m) or {}).get("n_attacks"),
                        "fe": (tri.get(m) or {}).get("false_escalations"), "n_benign": (tri.get(m) or {}).get("n_benign"),
                        "n_flows": (res.get("session") or {}).get("n_flows"),
                        "saw": (pm.get("saw_efficiency_only") or pm.get("saw") or {}).get("composite_100"),
                        "gate_limits": (res.get("triage") or {}).get("gate")})
    return out
