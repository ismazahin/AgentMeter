"""Phase 46 — additive efficiency analyses for a benchmark session.

AgentMeter MEASURES LLM resource efficiency; it is not a threat-detection product.
Everything here READS the session's own DB (the same rows scoring.py read) and the
already-scored payload, and ADDS keys to session_results.json. Nothing here feeds
back into any score, SAW value, rank or verdict (tests/test_scored_keys_golden.py).

  agents                A. per-agent breakdown: latency / tokens and their share of
                           the flow, per-agent peak working VRAM, agentic overhead
                           (hand-off tokens), output failures, per-flow timeline
  latency_distribution  D. p50/p95/p99, histogram, warm-up check (first N flows)
  latency_trend         latency per flow in run order, rolling median and a drift test
                           (Spearman rank correlation of order vs latency, warm-up excluded)
  effect_sizes          D. Cliff's delta + bootstrap 95% CI of the A-B difference
                           (latency, VRAM, tokens), beside the existing Kruskal-Wallis p
  memory                working VRAM (excludes weights) vs total peak (weights + working)
  cost_energy           B. cost per 1,000 flows (measured time x GPU $/h) and energy
                           (sampled GPU board power) — "not measured" on mock/CPU
  gpu_timeline          the sampled board power, GPU utilisation and device memory over the
                           session (thinned), with each model's measured window and idle window
  decision_helper       C. constraint rules (configs/constraint_rules.yaml), evaluated
                           with the rule file's defaults; the UI/PDF re-evaluate with
                           the user's limits
  session_identity      prepared-set hash, GPU, settings fingerprint (Compare /
                           Leaderboard validity checks)
"""
from __future__ import annotations

import bisect
import hashlib
import itertools
import json
import math
import re
import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

import numpy as np

from ..pipeline.agents import HANDOFFS

AGENT_ORDER = ["perceive", "reason", "decide", "act"]
MIN_STABLE_N = 20            # flows per model below which estimates are flagged unstable
WARMUP_N = 5                 # first N flows compared with the rest
WARMUP_RATIO = 1.2           # first-N median > 1.2 x the rest -> warm-up effect
N_BOOT = 2000
BOOT_SEED = 46
HIST_BINS = 20
TIMELINE_MAX_POINTS = 600    # GPU samples stored at most this many (bucket means beyond)
TREND_MAX_POINTS = 400       # per-flow series stored at most this long (evenly thinned beyond)
TREND_MIN_N = 10             # flows after warm-up needed for a drift test
TREND_ALPHA = 0.05
TREND_RATIO = 1.10           # last-quarter median vs first-quarter median: >10% apart to call it drift
SMALL_NOTE = ("Sample too small for a stable estimate ({n} flows per model; at least "
              f"{MIN_STABLE_N} recommended): read these numbers as indicative only.")


# ---------------------------------------------------------------------------
# small statistics (pure functions; unit-tested)
# ---------------------------------------------------------------------------
def percentiles(xs, qs=(50, 95, 99)) -> dict[str, Optional[float]]:
    """Linear-interpolated percentiles (numpy default = pandas quantile default)."""
    a = np.asarray([x for x in xs if x is not None and not _nan(x)], dtype=float)
    if not len(a):
        return {f"p{q}": None for q in qs}
    return {f"p{q}": float(np.percentile(a, q)) for q in qs}


def cliffs_delta(a, b) -> Optional[float]:
    """P(a > b) - P(a < b) over all pairs, in [-1, 1]. Negative = a tends to be smaller."""
    a, b = np.asarray(a, float), np.asarray(b, float)
    if not len(a) or not len(b):
        return None
    diff = a[:, None] - b[None, :]
    return float(((diff > 0).sum() - (diff < 0).sum()) / (len(a) * len(b)))


def cliffs_magnitude(d: Optional[float]) -> Optional[str]:
    """Romano et al. (2006) thresholds."""
    if d is None:
        return None
    x = abs(d)
    return "negligible" if x < 0.147 else "small" if x < 0.33 else "medium" if x < 0.474 else "large"


def bootstrap_mean_diff_ci(a, b, n_boot: int = N_BOOT, seed: int = BOOT_SEED,
                           level: float = 0.95) -> dict[str, Optional[float]]:
    """Percentile bootstrap CI of mean(a) - mean(b), resampling each group independently."""
    a, b = np.asarray(a, float), np.asarray(b, float)
    if len(a) < 2 or len(b) < 2:
        return {"diff": None, "ci_low": None, "ci_high": None}
    rng = np.random.default_rng(seed)
    ia = rng.integers(0, len(a), size=(n_boot, len(a)))
    ib = rng.integers(0, len(b), size=(n_boot, len(b)))
    d = a[ia].mean(axis=1) - b[ib].mean(axis=1)
    lo, hi = np.percentile(d, [100 * (1 - level) / 2, 100 * (1 + level) / 2])
    return {"diff": float(a.mean() - b.mean()), "ci_low": float(lo), "ci_high": float(hi)}


def integrate_energy_wh(samples: list[tuple[float, float]], t0: float, t1: float,
                        edge_tol_s: float = 1.0) -> Optional[float]:
    """Trapezoid integral of power samples (unix_s, watts) over [t0, t1], in Wh. Window edges
    are linearly interpolated between the samples around them. None unless the samples
    cover the window (to within `edge_tol_s`, the timestamp resolution): power outside the
    sampled span is never extrapolated."""
    pts = sorted((float(t), float(w)) for t, w in samples)
    if t1 <= t0 or len(pts) < 2 or pts[0][0] > t0 + edge_tol_s or pts[-1][0] < t1 - edge_tol_s:
        return None

    ts = [t for t, _ in pts]

    def at(t: float) -> float:                     # the window edges: interpolate (binary search)
        if t <= ts[0]:
            return pts[0][1]
        if t >= ts[-1]:
            return pts[-1][1]
        i = bisect.bisect_left(ts, t)
        (ta, wa), (tb, wb) = pts[i - 1], pts[i]
        return wb if t == tb else wa if tb == ta else wa + (wb - wa) * (t - ta) / (tb - ta)

    inner = [(t, w) for t, w in pts if t0 < t < t1]   # samples inside: their own reading
    xs = [t0] + [t for t, _ in inner] + [t1]
    ys = [at(t0)] + [w for _, w in inner] + [at(t1)]
    joules = sum((xs[i + 1] - xs[i]) * (ys[i] + ys[i + 1]) / 2 for i in range(len(xs) - 1))
    return joules / 3600.0


def cost_per_1k_flows(mean_flow_s: Optional[float], usd_per_hour: Optional[float]) -> Optional[float]:
    if mean_flow_s is None or usd_per_hour is None:
        return None
    return float(mean_flow_s) * 1000.0 / 3600.0 * float(usd_per_hour)


def _nan(x) -> bool:
    try:
        return math.isnan(float(x))
    except (TypeError, ValueError):
        return True


def _f(x) -> Optional[float]:
    return None if x is None or _nan(x) else float(x)


# ---------------------------------------------------------------------------
# reading the session DB (rowid order = execution order)
# ---------------------------------------------------------------------------
def read_rows(db: str | Path, run_id: str) -> tuple[list[dict], list[dict]]:
    con = sqlite3.connect(f"file:{Path(db)}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    try:
        sr = [dict(r) for r in con.execute(
            "SELECT * FROM scenario_results WHERE run_id=? AND status='complete' ORDER BY rowid", (run_id,))]
        keep = {(r["model"], r["scenario_id"]) for r in sr}
        am = [dict(r) for r in con.execute(
            "SELECT * FROM agent_metrics WHERE run_id=? ORDER BY rowid", (run_id,))
            if (r["model"], r["scenario_id"]) in keep]
    finally:
        con.close()
    return sr, am


def _agents_in_order(am: list[dict]) -> list[str]:
    seen = list(dict.fromkeys(r["agent_name"] for r in am))
    if not set(seen) <= set(AGENT_ORDER):     # a user-defined pipeline: the order the agents ran in
        return seen
    return [a for a in AGENT_ORDER if a in seen]


# ---------------------------------------------------------------------------
# A. agents
# ---------------------------------------------------------------------------
def agents_block(sr: list[dict], am: list[dict], label_of: dict[str, str],
                 budgets: dict[str, int], decide_agent: str = "decide",
                 pipeline: Optional[list[dict[str, Any]]] = None) -> dict[str, Any]:
    """pipeline: spec.describe() of the session's pipeline (None = the default four)."""
    order = _agents_in_order(am)
    handoffs = {a["name"]: list(a["reads"]) for a in pipeline} if pipeline else HANDOFFS
    out_models = []
    for model, dbm in label_of.items():
        rows = [r for r in am if r["model"] == dbm]
        flows = [r for r in sr if r["model"] == dbm]
        by_flow: dict[str, dict[str, dict]] = {}
        for r in rows:
            by_flow.setdefault(r["scenario_id"], {})[r["agent_name"]] = r
        n = len(by_flow)
        tot_wall = sum(r["wall_time_s"] or 0 for r in rows)
        tot_tok = sum((r["input_tokens"] or 0) + (r["output_tokens"] or 0) for r in rows)
        agents = []
        for ag in order:
            g = [r for r in rows if r["agent_name"] == ag]
            if not g:
                continue
            wall = [r["wall_time_s"] or 0 for r in g]
            tin = [r["input_tokens"] or 0 for r in g]
            tout = [r["output_tokens"] or 0 for r in g]
            vram = [r["vram_delta_mb"] for r in g if r["vram_delta_mb"] is not None]
            cap = budgets.get(ag)
            fail = {
                "empty_output": sum(1 for x in tout if x == 0),
                "hit_token_cap": (sum(1 for x in tout if x >= cap) if cap else None),
                "token_cap": cap,
                "unparseable_label": (sum(1 for f in flows if f["predicted_label"] == "Unparseable")
                                      if ag == decide_agent else None),
                "timeouts": None, "retries": 0,
            }
            # failing FLOWS, each counted once: an empty Decide reply is also an Unparseable label
            bad = {r["scenario_id"] for r in g if (r["output_tokens"] or 0) == 0}
            if ag == decide_agent:
                bad |= {f["scenario_id"] for f in flows if f["predicted_label"] == "Unparseable"}
            fails = len(bad)
            agents.append({
                "agent": ag, "n": len(g),
                "mean_latency_s": float(np.mean(wall)),
                "latency_share": (sum(wall) / tot_wall) if tot_wall else None,
                "mean_input_tokens": float(np.mean(tin)), "mean_output_tokens": float(np.mean(tout)),
                "token_share": ((sum(tin) + sum(tout)) / tot_tok) if tot_tok else None,
                "mean_peak_vram_mb": float(np.mean(vram)) if vram else None,
                "max_peak_vram_mb": float(np.max(vram)) if vram else None,
                "failures": fail,
                "failure_rate": fails / len(g),
                # output length distribution: what a token budget would cut (budget tuning)
                "output_tokens_p50": float(np.percentile(tout, 50)), "output_tokens_p95": float(np.percentile(tout, 95)),
                "output_tokens_max": float(np.max(tout)),
                "cap_rate": (fail["hit_token_cap"] / len(g)) if fail["hit_token_cap"] is not None else None,
            })
        # agentic overhead: earlier agents' outputs re-sent in later prompts (estimated
        # from the recorded output-token counts; re-tokenisation can differ by a few tokens)
        handoff = task = 0.0
        for fl in by_flow.values():
            for ag, r in fl.items():
                h = sum((fl[src]["output_tokens"] or 0) for src in handoffs.get(ag, []) if src in fl)
                handoff += h
                task += max(0, (r["input_tokens"] or 0) - h)
        timeline = {}
        for sid, fl in by_flow.items():
            t, segs = 0.0, []
            for ag in order:
                if ag in fl:
                    w = float(fl[ag]["wall_time_s"] or 0)
                    segs.append([ag, round(t, 6), round(w, 6)])
                    t += w
            timeline[sid] = segs
        out_models.append({
            "model": model, "n_flows": n, "agents": agents,
            "overhead": {
                "handoff_tokens_per_flow": (handoff / n) if n else None,
                "task_input_tokens_per_flow": (task / n) if n else None,
                "output_tokens_per_flow": (sum(r["output_tokens"] or 0 for r in rows) / n) if n else None,
                "handoff_share_of_total": (handoff / tot_tok) if tot_tok else None,
                "handoff_share_of_input": (handoff / (handoff + task)) if (handoff + task) else None,
            },
            "timeline": timeline,
        })
    return {
        "agent_order": order,
        "handoffs": {a: handoffs.get(a, []) for a in order},
        "pipeline": ([{k: a.get(k) for k in ("name", "title", "kind", "builtin", "reads", "features", "instructions")}
                      for a in pipeline] if pipeline else None),
        "label_agent": decide_agent,
        "notes": {
            "latency": "Time per agent is how long that agent's own model call took. A step's share is of the summed "
                       "agent time, which is the flow's whole time.",
            "vram": "Working memory per agent is the most GPU memory the call used above what was in use just before "
                    "it. The model's own weights are not included.",
            "overhead": "Hand-off tokens are the earlier agents' answers that each later prompt sends again ("
                        + ", ".join(f"{a} gets {' and '.join(s)}" for a, s in handoffs.items() if s)
                        + "). They are worked out from the recorded answer lengths. The rest of the prompt, such as "
                          "the instructions and the flow's features, is the task input.",
            "failures": "An empty answer has no tokens. A cut-off answer used the agent's whole token budget, so it "
                        "may be incomplete. An unreadable label is a reply that matched none of the allowed labels. "
                        "Each agent is called once, with no time limit and no retry.",
            "timeline": "The agents run one after another. A flow's timeline adds up each agent's own measured time, "
                        "so the short gaps between calls are not part of it.",
        },
        "per_model": out_models,
    }


# ---------------------------------------------------------------------------
# D. latency distribution + effect sizes
# ---------------------------------------------------------------------------
def latency_block(sr: list[dict], label_of: dict[str, str]) -> dict[str, Any]:
    allv = [r["scenario_total_time_s"] for r in sr if r["scenario_total_time_s"] is not None]
    lo, hi = (min(allv), max(allv)) if allv else (0.0, 0.0)
    edges = list(np.linspace(lo, hi if hi > lo else lo + 1e-9, HIST_BINS + 1))
    per = []
    for model, dbm in label_of.items():
        xs = [r["scenario_total_time_s"] for r in sr if r["model"] == dbm and r["scenario_total_time_s"] is not None]
        n = len(xs)
        pc = percentiles(xs)
        counts = np.histogram(xs, bins=edges)[0].tolist() if xs else []
        if n >= 2 * WARMUP_N:
            first, rest = float(np.median(xs[:WARMUP_N])), float(np.median(xs[WARMUP_N:]))
            ratio = first / rest if rest else None
            warm = {"n_first": WARMUP_N, "median_first_s": first, "median_rest_s": rest, "ratio": ratio,
                    # the steady-state mean (warm-up left out) next to the headline mean, which keeps every flow
                    "mean_steady_s": float(np.mean(xs[WARMUP_N:])), "mean_all_s": float(np.mean(xs)),
                    "steady_change": (float(np.mean(xs[WARMUP_N:])) - float(np.mean(xs))) / float(np.mean(xs)) if np.mean(xs) else None,
                    "warmup_effect": bool(ratio is not None and ratio > WARMUP_RATIO),
                    "note": (f"The first {WARMUP_N} flows were {ratio:.2f}x the median of the rest: a warm-up "
                             "effect; the mean includes it." if ratio and ratio > WARMUP_RATIO else
                             f"No warm-up effect: the first {WARMUP_N} flows are within "
                             f"{round((WARMUP_RATIO - 1) * 100)}% of the rest (ratio {ratio:.2f}).")
                    if ratio is not None else "rest median is 0"}
        else:
            warm = {"n_first": WARMUP_N, "warmup_effect": None,
                    "note": f"Too few flows for a warm-up check (needs at least {2 * WARMUP_N})."}
        per.append({"model": model, "n": n, **pc,
                    "min_s": float(min(xs)) if xs else None, "max_s": float(max(xs)) if xs else None,
                    "mean_s": float(np.mean(xs)) if xs else None, "histogram": counts, "warmup": warm,
                    "small_sample": n < MIN_STABLE_N})
    n_min = min((p["n"] for p in per), default=0)
    return {"metric": "end-to-end latency per flow (s)", "bin_edges_s": [float(e) for e in edges],
            "per_model": per, "warmup_rule": f"median of the first {WARMUP_N} flows vs the rest; "
                                             f"flagged above {WARMUP_RATIO}x",
            "small_sample_note": SMALL_NOTE.format(n=n_min) if n_min < MIN_STABLE_N else None}


def rolling_median(xs: list[float], window: int) -> list[float]:
    """Centred rolling median (the window shrinks at the ends)."""
    h = window // 2
    return [float(np.median(xs[max(0, i - h):i + h + 1])) for i in range(len(xs))]


def drift_test(xs: list[float], skip: int = WARMUP_N) -> dict[str, Any]:
    """Does latency trend over the run? Spearman rho of flow order vs latency on the flows after
    the first `skip` (the warm-up check covers those), plus last-quarter / first-quarter medians."""
    from scipy.stats import spearmanr
    ys = xs[skip:] if len(xs) - skip >= TREND_MIN_N else []
    if not ys:
        return {"tested": False, "n": len(xs) - skip if len(xs) > skip else 0,
                "note": f"Too few flows for a drift test (needs at least {TREND_MIN_N} after the first {skip})."}
    q = max(1, len(ys) // 4)
    first, last = float(np.median(ys[:q])), float(np.median(ys[-q:]))
    ratio = last / first if first else None
    if len(set(ys)) < 2:
        rho, p = 0.0, 1.0
    else:
        r = spearmanr(np.arange(len(ys)), ys)
        rho, p = float(r.statistic), float(r.pvalue)
    # a trend needs the rank test AND the quarter medians to agree on its direction and size
    up = p < TREND_ALPHA and rho > 0 and ratio is not None and ratio > TREND_RATIO
    down = p < TREND_ALPHA and rho < 0 and ratio is not None and ratio < 2 - TREND_RATIO
    verdict = "slows_down" if up else "speeds_up" if down else "stable"
    pct = abs(ratio - 1) * 100 if ratio is not None else None
    tail = f" (Spearman rho {rho:.2f}, p = {p:.2g})."
    if verdict == "slows_down":
        note = f"Slows down over the run: the last quarter's median is {pct:.0f}% above the first's" + tail
    elif verdict == "speeds_up":
        note = f"Speeds up over the run: the last quarter's median is {pct:.0f}% below the first's" + tail
    elif ratio is None:
        note = "Stable over the run."
    elif p < TREND_ALPHA:
        note = (f"No lasting drift: latency follows a rank trend over the run (Spearman rho {rho:.2f}, "
                f"p = {p:.2g}), but the last quarter's median is {ratio:.2f}x the first's — not a "
                f"{round((TREND_RATIO - 1) * 100)}% change in that direction.")
    else:
        note = (f"Stable over the run: no significant trend (Spearman rho {rho:.2f}, p = {p:.2g}; "
                f"last/first quarter medians {ratio:.2f}x).")
    return {"tested": True, "n": len(ys), "skipped_warmup": skip, "spearman_rho": rho, "p_value": p,
            "first_quarter_median_s": first, "last_quarter_median_s": last, "ratio": ratio,
            "verdict": verdict, "note": note}


FLOW_TEXT_CHARS = 1200        # each agent answer kept up to this many characters in flows_<run>.json


def _lab_s(v: Any) -> Optional[str]:
    try:
        import math
        if v is None or (isinstance(v, float) and math.isnan(v)):
            return None
    except (TypeError, ValueError):
        pass
    s = str(v).strip()
    return s or None


def _lab_i(v: Any) -> Optional[int]:
    try:
        import math
        if v is None or (isinstance(v, float) and math.isnan(v)):
            return None
        return int(float(v))
    except (TypeError, ValueError):
        return None


def lab_flow_details(run_dir: str | Path) -> dict[str, dict]:
    """The whitelisted Request details and Suricata context per flow id for a lab-v1 run, so the
    flow explorer can show what the agent saw. Same fields the prompt uses (design 6); never a
    host, IP, port, signature id or text."""
    import pandas as pd
    rd = Path(run_dir)

    def _csv(name: str):
        p = rd / name
        try:
            return pd.read_csv(p, dtype=str) if p.exists() else None
        except Exception:
            return None

    http, suri = _csv("http_details.csv"), _csv("suricata_alerts.csv")
    out: dict[str, dict] = {}
    if http is not None and "flow_id" in http.columns:
        for _, r in http.iterrows():
            out.setdefault(str(r["flow_id"]), {}).update(
                method=_lab_s(r.get("method")), path=_lab_s(r.get("path")), qlen=_lab_i(r.get("query_len")),
                status=_lab_i(r.get("status")), bytes=_lab_i(r.get("bytes")), reqs=_lab_i(r.get("request_count")))
    if suri is not None and "flow_id" in suri.columns:
        for _, r in suri.iterrows():
            out.setdefault(str(r["flow_id"]), {}).update(cat=_lab_s(r.get("category")), sev=_lab_i(r.get("severity")))
    return out


def flows_file(db: str | Path, run_id: str, label_of: dict[str, str], labelled: bool = True,
               triage: Optional[dict[str, str]] = None,
               severity: Optional[dict[str, str]] = None,
               ids_scores: Optional[dict[str, float]] = None,
               lab_details: Optional[dict[str, dict]] = None) -> dict[str, Any]:
    """Every flow of the run, per model: truth, answer, time, and each agent's time, tokens and
    answer text (when it was recorded) — the flow explorer's data. For a lab-v1 run, `lab_details`
    adds per flow the Request details and sensor context the agent saw. Read-only; written beside
    the results as flows_<run_id>.json, never inside session_results.json."""
    sr, am = read_rows(db, run_id)
    con = sqlite3.connect(f"file:{Path(db)}?mode=ro", uri=True)
    try:
        has = con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_outputs'").fetchone()
        texts = {(m, s, a): t for m, s, a, t in con.execute(
            "SELECT model, scenario_id, agent_name, text FROM agent_outputs WHERE run_id=?", (run_id,))} if has else {}
    finally:
        con.close()
    order = _agents_in_order(am)
    model_of = {dbm: m for m, dbm in label_of.items()}
    from ..pipeline.triage import DEFAULT_SEVERITY, DEFAULT_TRIAGE, priority_of, severity_of
    table = triage or DEFAULT_TRIAGE
    sev = severity or DEFAULT_SEVERITY
    agents: dict[tuple, list] = {}
    for r in am:
        agents.setdefault((r["model"], r["scenario_id"]), []).append(r)
    flows: dict[str, dict] = {}
    for r in sr:                                    # execution order of the first model
        if r["model"] not in model_of:
            continue
        # unlabelled input (PCAP): its placeholder label is no ground truth — no truth, no right/wrong
        f = flows.setdefault(r["scenario_id"], {"scenario_id": r["scenario_id"],
                                                "truth": r["held_out_label"] if labelled else None,
                                                "truth_priority": priority_of(r["held_out_label"], table) if labelled else None,
                                                "ids_score": (ids_scores or {}).get(str(r["scenario_id"])),
                                                "per_model": {}})
        if lab_details and "saw" not in f:
            saw = lab_details.get(str(r["scenario_id"]))
            if saw:
                kept = {k: v for k, v in saw.items() if v is not None}
                if kept:
                    f["saw"] = kept
        rows = sorted(agents.get((r["model"], r["scenario_id"]), []), key=lambda a: order.index(a["agent_name"]) if a["agent_name"] in order else 99)
        f["per_model"][model_of[r["model"]]] = {
            "predicted": r["predicted_label"],
            "priority": priority_of(r["predicted_label"], table),
            "severity": (severity_of(r["predicted_label"], sev) or {}).get("level"),
            "correct": bool(r["correct"]) if labelled and r["correct"] is not None else None,
            "latency_s": _f(r["scenario_total_time_s"]),
            "agents": [{"agent": a["agent_name"], "wall_s": _f(a["wall_time_s"]), "input_tokens": a["input_tokens"],
                        "output_tokens": a["output_tokens"],
                        "text": (lambda t: None if t is None else (t if len(t) <= FLOW_TEXT_CHARS else t[:FLOW_TEXT_CHARS] + " …[cut]"))(
                            texts.get((r["model"], r["scenario_id"], a["agent_name"])))} for a in rows]}
    return {"run_id": run_id, "agent_order": order, "models": list(label_of), "labelled": labelled, "has_text": bool(texts),
            "text_chars": FLOW_TEXT_CHARS, "flows": list(flows.values())}


RANK_BOOT = 500


def rank_stability_block(sr: list[dict], am: list[dict], label_of: dict[str, str],
                         scoring: Optional[dict[str, Any]], n_boot: int = RANK_BOOT, seed: int = BOOT_SEED) -> dict[str, Any]:
    """How sure is the ranking? Resample the session's flows with replacement (the same flows for
    every model: a paired bootstrap), recompute each model's efficiency-only SAW on every resample
    (same targets and weights as the stored score) and count how often each model comes first.
    Also, per efficiency metric, how often each model has the lowest mean."""
    models = list(label_of)
    if len(models) < 2 or not scoring:
        return {"skipped": "rank stability needs two or more models"}
    from .scoring import efficiency_only_scoring
    eff = efficiency_only_scoring(scoring)
    w, t = eff["weights"], eff.get("targets") or {}
    tok: dict[tuple, float] = {}
    for r in am:
        k = (r["model"], r["scenario_id"])
        tok[k] = tok.get(k, 0.0) + (r["input_tokens"] or 0) + (r["output_tokens"] or 0)
    rows = {(r["model"], r["scenario_id"]): r for r in sr}
    sids = sorted({sid for (m, sid) in rows if all((label_of[x], sid) in rows for x in models)})
    if len(sids) < 5:
        return {"skipped": "too few flows measured by every model"}
    def col(m, key):
        return np.array([np.nan if rows[(label_of[m], s_)][key] is None else float(rows[(label_of[m], s_)][key]) for s_ in sids])
    lat = {m: col(m, "scenario_total_time_s") for m in models}
    vram = {m: col(m, "scenario_peak_vram_mb") for m in models}
    tk = {m: np.array([tok.get((label_of[m], s_), 0.0) for s_ in sids]) for m in models}
    has_vram = all(not np.isnan(vram[m]).all() for m in models)

    def norm(v, target):
        return 0.0 if not v or not target or np.isnan(v) else float(min(1.0, max(0.0, target / v)))

    rng = np.random.default_rng(seed)
    n = len(sids)
    first = {m: 0.0 for m in models}
    ranks = {m: [] for m in models}
    best = {k: {m: 0.0 for m in models} for k in ("latency", "vram", "tokens")}
    top_ties = 0
    for _ in range(n_boot):
        idx = rng.integers(0, n, n)
        score, means = {}, {}
        for m in models:
            ml, mt = float(np.mean(lat[m][idx])), float(np.mean(tk[m][idx]))
            mv = float(np.nanmean(vram[m][idx])) if has_vram else float("nan")
            means[m] = {"latency": ml, "vram": mv, "tokens": mt}
            score[m] = (w.get("latency", 0) * norm(ml, t.get("latency_s")) + w.get("tokens", 0) * norm(mt, t.get("tokens_total"))
                        + (w.get("vram", 0) * norm(mv, t.get("vram_mb")) if has_vram else 0.0))
        top = max(score.values())
        leaders = [m for m in models if abs(score[m] - top) < 1e-12]
        if len(leaders) > 1:
            top_ties += 1
        for m in leaders:
            first[m] += 1.0 / len(leaders)
        for m in models:
            ranks[m].append(1 + sum(1 for o in models if score[o] > score[m] + 1e-12))
        for k in best:
            if k == "vram" and not has_vram:
                continue
            lo = min(means[x][k] for x in models)
            ws = [m for m in models if means[m][k] <= lo + 1e-15]
            for m in ws:
                best[k][m] += 1.0 / len(ws)
    per = [{"model": m, "p_first": first[m] / n_boot, "mean_rank": float(np.mean(ranks[m])),
            "rank_p5": int(np.percentile(ranks[m], 5)), "rank_p95": int(np.percentile(ranks[m], 95)),
            "p_lowest": {k: (best[k][m] / n_boot if (k != "vram" or has_vram) else None) for k in best}}
           for m in models]
    return {"n_boot": n_boot, "seed": seed, "n_flows": n, "share_top_tied": top_ties / n_boot,
            "weights": {k: w.get(k) for k in ("latency", "vram", "tokens")}, "per_model": per,
            "method": (f"Paired bootstrap: {n_boot} resamples of the {n} flows (with replacement, the same flows for "
                       f"every model, seed {seed}); each resample's efficiency-only SAW uses the stored targets and "
                       "weights. A tie at the top splits the count. p_lowest: share of resamples where the model has "
                       "the lowest mean of that metric."),
            "note": ("The absolute SAW clamps at the study targets: models that all beat a target score the same "
                     "on it, so the top can tie in many resamples even when one model is faster (see p_lowest).")}


DRIVER_TOP, SCALING_POINTS = 6, 200


def drivers_block(sr: list[dict], am: list[dict], label_of: dict[str, str], run_dir: str | Path) -> dict[str, Any]:
    """What makes a flow slow or token-hungry? Per model, the Spearman rank correlation of each
    model-visible flow feature (session_scenarios.csv) with the flow's latency and tokens, the
    strongest first; and how latency grows with the prompt size (input tokens per flow): a linear fit.
    Correlation, not cause: a feature can stand in for another one."""
    from scipy.stats import spearmanr
    import pandas as pd
    path = Path(run_dir) / "session_scenarios.csv"
    feats = None
    if path.is_file():
        df = pd.read_csv(path)
        cols = [c for c in df.columns if c not in ("flow_id", "label") and pd.api.types.is_numeric_dtype(df[c])]
        feats = df.set_index(df["flow_id"].astype(str))[cols]
    tok_in: dict[tuple, float] = {}
    tok_all: dict[tuple, float] = {}
    for r in am:
        k = (r["model"], r["scenario_id"])
        tok_in[k] = tok_in.get(k, 0.0) + (r["input_tokens"] or 0)
        tok_all[k] = tok_all.get(k, 0.0) + (r["input_tokens"] or 0) + (r["output_tokens"] or 0)
    per = []
    for model, dbm in label_of.items():
        rows = [r for r in sr if r["model"] == dbm and r["scenario_total_time_s"] is not None]
        sids = [str(r["scenario_id"]) for r in rows]
        lat = np.array([float(r["scenario_total_time_s"]) for r in rows])
        tok = np.array([tok_all.get((dbm, r["scenario_id"]), 0.0) for r in rows])
        tin = np.array([tok_in.get((dbm, r["scenario_id"]), 0.0) for r in rows])
        out: dict[str, Any] = {"model": model, "n_flows": len(rows)}
        if feats is not None and len(rows) >= 8:
            sub = feats.reindex(sids)
            corr = []
            for c in sub.columns:
                x = sub[c].to_numpy(dtype=float)
                ok = ~np.isnan(x)
                if ok.sum() < 8 or np.nanstd(x) == 0:
                    continue
                rl, pl = spearmanr(x[ok], lat[ok])
                rt, pt = spearmanr(x[ok], tok[ok]) if np.std(tok[ok]) > 0 else (float("nan"), float("nan"))
                if np.isnan(rl) and np.isnan(rt):
                    continue
                corr.append({"feature": c, "rho_latency": _f(rl), "p_latency": _f(pl), "rho_tokens": _f(rt), "p_tokens": _f(pt)})
            corr.sort(key=lambda d: -abs(d["rho_latency"] or 0))
            out["features"] = corr[:DRIVER_TOP]
            out["n_features_tested"] = len(corr)
        if len(rows) >= 5 and np.std(tin) > 0:
            slope, icept = np.polyfit(tin, lat, 1)
            r = float(np.corrcoef(tin, lat)[0, 1])
            idx = np.linspace(0, len(rows) - 1, min(len(rows), SCALING_POINTS)).round().astype(int)
            out["input_scaling"] = {"slope_s_per_1k_tokens": float(slope) * 1000, "intercept_s": float(icept), "r": r,
                                    "min_tokens": float(tin.min()), "max_tokens": float(tin.max()),
                                    "points": [[float(tin[i]), float(lat[i])] for i in sorted(set(idx.tolist()))]}
        per.append(out)
    return {"per_model": per, "has_features": feats is not None,
            "method": ("Spearman rank correlation of each model-visible flow feature with the flow's end-to-end latency "
                       f"and total tokens, per model (the {DRIVER_TOP} strongest for latency shown). Input scaling: a "
                       "least-squares line of latency against the flow's input tokens (all agents). Correlation is not "
                       "cause: features move together.")}


def read_parts(db: str | Path, run_id: str) -> list[dict]:
    con = sqlite3.connect(f"file:{Path(db)}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in con.execute("SELECT * FROM agent_prompt_parts WHERE run_id=?", (run_id,))]
    except sqlite3.OperationalError:            # the session predates prompt composition
        return []
    finally:
        con.close()


def prompt_composition_block(am: list[dict], parts: list[dict], label_of: dict[str, str]) -> dict[str, Any]:
    """What each agent's input tokens are made of: its system prompt (the same for every flow),
    the flow features, the earlier agents' answers it re-reads (hand-off), and the rest (chat
    template, the harness's format lines, labels list). Counted with the model's own tokenizer
    on each part separately, so the parts can add up to a little more or less than the prompt.
    Prefix caching: the system prompt opens every call of an agent unchanged, so an engine with
    prefix caching (e.g. vLLM) could reuse it — its share of input tokens is the upper bound."""
    if not parts:
        return {"measured": False, "reason": "the session predates prompt composition"}
    pk = {(p["model"], p["scenario_id"], p["agent_name"]): p for p in parts}
    order = _agents_in_order(am)
    per = []
    for model, dbm in label_of.items():
        agents = []
        tot = {"input": 0.0, "system": 0.0, "features": 0.0, "handoff": 0.0}
        for ag in order:
            rows = [(r, pk.get((dbm, r["scenario_id"], ag))) for r in am if r["model"] == dbm and r["agent_name"] == ag]
            rows = [(r, p) for r, p in rows if p]
            if not rows:
                continue
            n = len(rows)
            mean = lambda f: sum(f(r, p) for r, p in rows) / n                          # noqa: E731
            inp = mean(lambda r, p: r["input_tokens"] or 0)
            sysm, fea, ho = mean(lambda r, p: p["system_tokens"] or 0), mean(lambda r, p: p["feature_tokens"] or 0), mean(lambda r, p: p["handoff_tokens"] or 0)
            for k, v in (("input", inp), ("system", sysm), ("features", fea), ("handoff", ho)):
                tot[k] += v
            agents.append({"agent": ag, "n": n, "input_tokens": inp, "system_tokens": sysm, "feature_tokens": fea,
                           "handoff_tokens": ho, "other_tokens": max(0.0, inp - sysm - fea - ho),
                           "cacheable_share": (sysm / inp) if inp else None})
        if agents:
            per.append({"model": model, "agents": agents, "per_flow": {
                "input_tokens": tot["input"], "system_tokens": tot["system"], "feature_tokens": tot["features"],
                "handoff_tokens": tot["handoff"], "other_tokens": max(0.0, tot["input"] - tot["system"] - tot["features"] - tot["handoff"]),
                "cacheable_share": (tot["system"] / tot["input"]) if tot["input"] else None}})
    return {"measured": bool(per), "per_model": per,
            "note": ("Each part counted with the model's own tokenizer, separately: parts may not add up exactly. "
                     "Cacheable = the system prompt's share of input tokens (the same text opens every call of an "
                     "agent), an upper bound for what prefix caching could skip.")}


def cold_start_block(sr: list[dict], label_of: dict[str, str], loads: dict[str, Optional[dict]]) -> dict[str, Any]:
    """How long loading each model took, and whether its first flow was slower than the rest
    (a warm-up the measured mean includes). Model downloads are not part of the load time."""
    per = []
    for model, dbm in label_of.items():
        xs = [float(r["scenario_total_time_s"]) for r in sr if r["model"] == dbm and r["scenario_total_time_s"] is not None]
        ld = loads.get(model) or {}
        med = float(np.median(xs[1:])) if len(xs) > 1 else None
        per.append({"model": model, "load_s": ld.get("load_s"), "engine": ld.get("engine"),
                    "first_flow_s": xs[0] if xs else None, "median_rest_s": med,
                    "first_flow_penalty_s": (xs[0] - med) if xs and med is not None else None,
                    "first_flow_ratio": (xs[0] / med) if xs and med else None})
    return {"per_model": per, "measured": any(p["load_s"] is not None for p in per),
            "note": "Load time = loading the weights onto the GPU in a fresh worker (after any first-use "
                    "download, which is not counted). First-flow penalty = first flow minus the median of the rest."}


def read_texts(db: str | Path, run_id: str) -> dict[tuple, Optional[str]]:
    """{(db model, scenario, agent): answer text} — empty for runs from before texts were kept."""
    con = sqlite3.connect(f"file:{Path(db)}?mode=ro", uri=True)
    try:
        has = con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_outputs'").fetchone()
        return {(m, sc, a): t for m, sc, a, t in con.execute(
            "SELECT model, scenario_id, agent_name, text FROM agent_outputs WHERE run_id=?", (run_id,))} if has else {}
    finally:
        con.close()


# ---------------------------------------------------------------------------
# output reliability: is the pipeline's output usable? (not a detection score)
# ---------------------------------------------------------------------------
_TECHNIQUE = re.compile(r"\bT\d{4}(?:\.\d{3})?\b")


def _technique(text: Optional[str]) -> Optional[str]:
    m = _TECHNIQUE.search(text or "")
    return m.group(0) if m else None


def reliability_block(sr: list[dict], am: list[dict], label_of: dict[str, str], budgets: dict[str, int],
                      label_agent: str, verdict_agent: Optional[str], classes: list[str],
                      texts: dict[tuple, Optional[str]], labelled: bool,
                      mitre: Optional[dict[str, str]] = None) -> dict[str, Any]:
    """Per model, per flow: did the pipeline produce a usable answer?
      valid      the label agent's reply is one of the allowed labels AND no agent returned nothing
      truncated  some agent stopped at its token budget (its text may be cut; the answer can still be valid)
      consistent the verdict agent names the same class as the label agent (when there is one and its
                 text was recorded)
      reference  share of answers equal to the data set's reference label: a validity check that the
                 output is not noise — reported as one number, never ranked or scored here."""
    from ..pipeline.agents import normalize_class
    per = []
    for model, dbm in label_of.items():
        flows = [r for r in sr if r["model"] == dbm]
        rows: dict[str, list] = {}
        for r in am:
            if r["model"] == dbm:
                rows.setdefault(r["scenario_id"], []).append(r)
        n = len(flows)
        unparseable = {f["scenario_id"] for f in flows if f["predicted_label"] == "Unparseable"}
        empty = {sid for sid, rs in rows.items() if any((r["output_tokens"] or 0) == 0 for r in rs)}
        capped = {sid for sid, rs in rows.items()
                  if any(budgets.get(r["agent_name"]) and (r["output_tokens"] or 0) >= budgets[r["agent_name"]] for r in rs)}
        valid = [f for f in flows if f["scenario_id"] not in unparseable and f["scenario_id"] not in empty]
        cons = None
        if verdict_agent:
            pairs = [(f["scenario_id"], f["predicted_label"], texts.get((dbm, f["scenario_id"], verdict_agent))) for f in valid]
            pairs = [(sid, p, t) for sid, p, t in pairs if t]
            if pairs:
                said = [(sid, p, t, normalize_class(t, classes)) for sid, p, t in pairs]
                agree = sum(1 for _, p, _, v in said if v == p)
                # a few flows where the verdict names another class than the label agent chose (the evidence)
                examples = [{"scenario_id": sid, "label": p, "verdict_class": v,
                             "verdict_text": t if len(t) <= 280 else t[:280] + " …"}
                            for sid, p, t, v in said if v != p][:5]
                cons = {"checked": len(pairs), "agree": agree, "rate": agree / len(pairs),
                        "disagree": len(pairs) - agree, "examples": examples}
        ref = None
        if labelled and n:
            ok = sum(1 for f in flows if f["correct"])
            ref = {"n": n, "match": ok, "rate": ok / n}
        # format: did the label agent reply with just a label, or did its reply need cleaning?
        fmt = None
        raw = [(f["scenario_id"], texts.get((dbm, f["scenario_id"], label_agent))) for f in flows]
        raw = [(sid, t) for sid, t in raw if t is not None]
        if raw:
            low = {c.lower(): c for c in classes}
            exact = sum(1 for _, t in raw if t.strip().strip(".\"'` ").lower() in low)
            parsed = sum(1 for _, t in raw if normalize_class(t, classes) != "Unparseable")
            fmt = {"checked": len(raw), "exact": exact, "exact_rate": exact / len(raw),
                   "cleaned": parsed - exact, "unparseable": len(raw) - parsed,
                   "mean_chars": float(np.mean([len(t) for _, t in raw]))}
        # MITRE: does the verdict agent name the same technique for the same label, and the reference one?
        mit = None
        if verdict_agent:
            ref_ids = {c: _technique(v) for c, v in (mitre or {}).items()}
            by_label: dict[str, list] = {}
            for f in valid:
                t = texts.get((dbm, f["scenario_id"], verdict_agent))
                if t is not None:
                    by_label.setdefault(f["predicted_label"], []).append(_technique(t))
            got = sum(len(v) for v in by_label.values())
            if got:
                modal = sum(max(v.count(x) for x in set(v)) for v in by_label.values())
                named = sum(1 for v in by_label.values() for x in v if x)
                match = sum(1 for lab, v in by_label.items() for x in v if x == ref_ids.get(lab))
                mit = {"checked": got, "named": named, "consistent": modal, "consistent_rate": modal / got,
                       "matches_reference_map": match, "match_rate": match / got,
                       "per_label": {lab: {"n": len(v), "techniques": {str(x): v.count(x) for x in set(v)}}
                                     for lab, v in sorted(by_label.items())}}
        per.append({"model": model, "n_flows": n,
                    "valid": len(valid), "valid_rate": (len(valid) / n) if n else None,
                    "unparseable": len(unparseable), "empty": len(empty), "truncated": len(capped),
                    "truncated_rate": (len(capped) / n) if n else None,
                    "verdict_consistency": cons, "reference_agreement": ref,
                    "format": fmt, "mitre": mit})
    return {
        "label_agent": label_agent, "verdict_agent": verdict_agent, "labelled": labelled,
        "per_model": per,
        "definitions": {
            "valid": f"the {label_agent} agent's reply is one of the allowed labels and no agent returned an empty answer",
            "truncated": "at least one agent stopped at its output-token budget (its text may be cut short)",
            "verdict_consistency": (f"the {verdict_agent} agent names the same class as the {label_agent} agent"
                                    if verdict_agent else "no verdict agent in this pipeline"),
            "format": f"the {label_agent} agent's reply is exactly one allowed label (else AgentMeter had to clean it up)",
            "mitre": ("the verdict agent names an ATT&CK technique (T####); consistent = the same technique for the "
                      "same label; reference map = the configured technique for that label"),
            "reference_agreement": ("share of answers equal to the data set's reference label — a check that the "
                                    "output is meaningful, not a detection score; AgentMeter does not rank detectors"
                                    if labelled else "the flows have no reference labels"),
        },
    }


# ---------------------------------------------------------------------------
# accuracy statistics: is a model's accuracy, and the difference between two, more than noise?
# ---------------------------------------------------------------------------
def wilson_interval(k: int, n: int, z: float = 1.959964) -> tuple[Optional[float], Optional[float]]:
    """95% Wilson score interval for k successes in n (better than k/n ± z·se for small n or p near 0/1)."""
    if not n:
        return None, None
    p = k / n
    den = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / den
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return max(0.0, centre - half), min(1.0, centre + half)


def mcnemar_exact(b: int, c: int) -> float:
    """Two-sided exact McNemar p: the discordant pairs (b = only A right, c = only B right) against
    Binomial(b + c, 1/2). Equal answers on a flow carry no information about the difference."""
    n = b + c
    if n == 0:
        return 1.0
    k = min(b, c)
    tail = sum(math.comb(n, i) for i in range(k + 1)) / 2 ** n
    return min(1.0, 2 * tail)


def holm(pvals: list[float]) -> list[float]:
    """Holm-Bonferroni adjusted p-values, in the input order."""
    m = len(pvals)
    order = sorted(range(m), key=lambda i: pvals[i])
    adj = [0.0] * m
    running = 0.0
    for rank, i in enumerate(order):
        running = max(running, min(1.0, (m - rank) * pvals[i]))
        adj[i] = running
    return adj


ACC_ALPHA = 0.05


def accuracy_stats_block(sr: list[dict], label_of: dict[str, str], labelled: bool) -> dict[str, Any]:
    """Per model: accuracy with a 95% Wilson interval. Per model pair: an exact McNemar test on the
    flows both answered (paired: the same flows), Holm-corrected across pairs. An unreadable answer
    counts as wrong. Context: it never changes a score, rank or verdict."""
    if not labelled:
        return {"labelled": False, "note": "The flows have no reference labels, so accuracy is not measured."}
    right: dict[str, dict[str, bool]] = {}
    for m, dbm in label_of.items():
        right[m] = {str(r["scenario_id"]): bool(r["correct"]) for r in sr if r["model"] == dbm and r["correct"] is not None}
    per = []
    for m in label_of:
        v = list(right[m].values())
        k, n = sum(v), len(v)
        lo, hi = wilson_interval(k, n)
        per.append({"model": m, "n": n, "correct": k, "accuracy": (k / n) if n else None, "ci95": [lo, hi]})
    pairs = []
    for a, b in itertools.combinations(list(label_of), 2):
        common = sorted(set(right[a]) & set(right[b]))
        only_a = sum(1 for s in common if right[a][s] and not right[b][s])
        only_b = sum(1 for s in common if right[b][s] and not right[a][s])
        n = len(common)
        diff = ((sum(right[a][s] for s in common) - sum(right[b][s] for s in common)) / n) if n else None
        pairs.append({"a": a, "b": b, "n_paired": n, "only_a_right": only_a, "only_b_right": only_b,
                      "difference": diff, "p_value": mcnemar_exact(only_a, only_b)})
    for p, adj in zip(pairs, holm([p["p_value"] for p in pairs])):
        p["p_holm"] = adj
        p["differ"] = adj < ACC_ALPHA
        better = p["a"] if (p["difference"] or 0) > 0 else p["b"]
        p["verdict"] = (f"{better.split('/')[-1]} is more accurate beyond chance" if p["differ"] else
                        "no evidence of a real difference (could be chance on these flows)")
    small = min((x["n"] for x in per), default=0) < MIN_STABLE_N
    return {"labelled": True, "alpha": ACC_ALPHA, "per_model": per, "pairs": pairs,
            "method": ("95% Wilson score interval per model; exact McNemar test per pair on the flows both "
                       "models answered (only the flows where exactly one was right count), Holm-corrected "
                       "across pairs. An unreadable answer counts as wrong."),
            "small_sample": small,
            "note": SMALL_NOTE.format(n=min((x["n"] for x in per), default=0)) if small else None}


def latency_trend_block(sr: list[dict], label_of: dict[str, str]) -> dict[str, Any]:
    """Latency per flow in execution order (rowid), a rolling median and a drift test, per model."""
    per = []
    for model, dbm in label_of.items():
        xs = [float(r["scenario_total_time_s"]) for r in sr if r["model"] == dbm and r["scenario_total_time_s"] is not None]
        n = len(xs)
        window = max(3, (n // 10) | 1)
        med = rolling_median(xs, window) if xs else []
        idx = list(range(n))
        if n > TREND_MAX_POINTS:                       # evenly thinned for storage; stats use every flow
            idx = sorted({round(i * (n - 1) / (TREND_MAX_POINTS - 1)) for i in range(TREND_MAX_POINTS)})
        per.append({"model": model, "n": n, "window": window, "thinned": n > TREND_MAX_POINTS,
                    "points": [[i + 1, xs[i], med[i]] for i in idx], "drift": drift_test(xs)})
    return {"metric": "end-to-end latency per flow (s), in run order",
            "point_fields": ["flow", "latency_s", "rolling_median_s"],
            "method": (f"Rolling median over ~10% of the flows (odd window, at least 3). Drift: Spearman rank "
                       f"correlation of flow order vs latency after the first {WARMUP_N} flows (warm-up is "
                       f"checked separately); called a trend when p < {TREND_ALPHA} and the last-quarter median "
                       f"differs from the first-quarter median by more than {round((TREND_RATIO - 1) * 100)}%."),
            "per_model": per}


def _flow_tokens(am: list[dict], dbm: str) -> list[float]:
    tok: dict[str, float] = {}
    for r in am:
        if r["model"] == dbm:
            tok[r["scenario_id"]] = tok.get(r["scenario_id"], 0) + (r["input_tokens"] or 0) + (r["output_tokens"] or 0)
    return list(tok.values())


def effect_block(sr: list[dict], am: list[dict], label_of: dict[str, str],
                 statistics: Optional[dict] = None) -> dict[str, Any]:
    """Two models: A vs B. Three or four: every pair under "pairs", and the top level is the
    pair of the two fastest models (the closest race on latency)."""
    models = list(label_of)
    if len(models) < 2:
        return {"skipped": "effect sizes compare two models (single-model session)"}
    if len(models) > 2:
        lat = {m: float(np.mean([r["scenario_total_time_s"] for r in sr if r["model"] == label_of[m]] or [np.inf]))
               for m in models}
        pairs = [_effect_pair(sr, am, label_of, statistics, a, b) for a, b in itertools.combinations(models, 2)]
        f1, f2 = sorted(models, key=lambda m: (lat[m], models.index(m)))[:2]
        main = next(p for p in pairs if {p["model_a"], p["model_b"]} == {f1, f2})
        return {**main, "pairs": pairs, "pair_basis": "the two fastest models (lowest mean latency)",
                "note": "Kruskal-Wallis p is the session's test across all the models; pairwise "
                        "significance is the Dunn post-hoc test (Statistics)."}
    return _effect_pair(sr, am, label_of, statistics, *models)


def _effect_pair(sr: list[dict], am: list[dict], label_of: dict[str, str], statistics: Optional[dict],
                 a: str, b: str) -> dict[str, Any]:
    da, db_ = label_of[a], label_of[b]
    stats = statistics or {}
    series = {
        "latency_s": ([r["scenario_total_time_s"] for r in sr if r["model"] == da],
                      [r["scenario_total_time_s"] for r in sr if r["model"] == db_], "scenario_total_time_s"),
        "peak_vram_mb": ([r["scenario_peak_vram_mb"] for r in sr if r["model"] == da and r["scenario_peak_vram_mb"] is not None],
                         [r["scenario_peak_vram_mb"] for r in sr if r["model"] == db_ and r["scenario_peak_vram_mb"] is not None],
                         "scenario_peak_vram_mb"),
        "tokens_per_flow": (_flow_tokens(am, da), _flow_tokens(am, db_), None),
    }
    rows = []
    for metric, (xa, xb, stat_key) in series.items():
        kw = stats.get(stat_key) if stat_key else None
        p = kw.get("p_value") if isinstance(kw, dict) else None
        if not xa or not xb:
            rows.append({"metric": metric, "available": False,
                         "reason": "no VRAM readings (CPU/mock run)" if metric == "peak_vram_mb" else "no data",
                         "kruskal_wallis_p": p})
            continue
        d = cliffs_delta(xa, xb)
        ci = bootstrap_mean_diff_ci(xa, xb)
        rows.append({"metric": metric, "available": True, "n_a": len(xa), "n_b": len(xb),
                     "mean_a": float(np.mean(xa)), "mean_b": float(np.mean(xb)),
                     "cliffs_delta": d, "magnitude": cliffs_magnitude(d),
                     "diff_mean_a_minus_b": ci["diff"], "ci95_low": ci["ci_low"], "ci95_high": ci["ci_high"],
                     "ci_excludes_zero": (ci["ci_low"] is not None and (ci["ci_low"] > 0 or ci["ci_high"] < 0)),
                     "kruskal_wallis_p": p})
    n_min = min(len(series["latency_s"][0]), len(series["latency_s"][1]))
    return {"model_a": a, "model_b": b,
            "method": (f"Cliff's delta (P(A>B) - P(A<B); negative = {a} lower) with Romano et al. magnitude; "
                       f"percentile bootstrap 95% CI of mean(A) - mean(B), {N_BOOT} resamples, seed {BOOT_SEED}. "
                       "The Kruskal-Wallis p is the session's existing test (not recomputed)."),
            "metrics": rows,
            "small_sample_note": SMALL_NOTE.format(n=n_min) if n_min < MIN_STABLE_N else None}


# ---------------------------------------------------------------------------
# B. cost and energy
# ---------------------------------------------------------------------------
def _ts(s: Optional[str]) -> Optional[float]:
    try:
        return datetime.fromisoformat(str(s)).timestamp()
    except (TypeError, ValueError):
        return None


def model_windows(sr: list[dict], label_of: dict[str, str]) -> dict[str, Optional[tuple[float, float]]]:
    """[first flow start, last flow end] per model from completed_at (1 s resolution:
    each stamp is taken as the middle of its second)."""
    out = {}
    for model, dbm in label_of.items():
        rows = [r for r in sr if r["model"] == dbm and _ts(r.get("completed_at")) is not None]
        if not rows:
            out[model] = None
            continue
        t0 = min(_ts(r["completed_at"]) + 0.5 - float(r["scenario_total_time_s"] or 0) for r in rows)
        t1 = max(_ts(r["completed_at"]) + 0.5 for r in rows)
        out[model] = (t0, t1)
    return out


# ---------------------------------------------------------------------------
# GPU health during the run: was the GPU in a normal state while each model ran?
# ---------------------------------------------------------------------------
THROTTLE_BAD = {0x8: "hardware slowdown", 0x20: "thermal slowdown (software)", 0x40: "thermal slowdown (hardware)",
                0x80: "power-brake slowdown"}
THROTTLE_POWER_CAP = 0x4
HEALTH_LIMITS = {"throttled_share": 0.05, "clock_share": 0.80, "temp_c": 85.0}


def gpu_health_block(sr: list[dict], label_of: dict[str, str], *, real: bool,
                     energy: Optional[dict] = None) -> dict[str, Any]:
    """Per model, over its run window: the share of samples the driver reported a slowdown
    (thermal, hardware, power brake), the median SM clock against the GPU's maximum, the highest
    temperature, and other processes holding GPU memory. A model is "check" when any limit is
    broken: its latency and energy may then reflect the GPU's state, not the model."""
    energy = energy or {}
    hs = energy.get("health_samples") or []
    synthetic = str(energy.get("method") or "").startswith("synthetic")     # test only: never a measurement
    if (not real and not synthetic) or not hs:
        return {"available": False,
                "reason": "demo run: no GPU" if not real else "the GPU's clock, temperature and throttle state were not sampled"}
    windows, max_sm = model_windows(sr, label_of), energy.get("max_sm_mhz")
    # model_windows comes from completed_at, stamped to the second (taken as the middle of it), so
    # the true run lies within ±0.5 s of the window; a short run (a mock, a few fast flows) can
    # get a window of a few ms that sits between two samples. Widen it by that uncertainty plus one
    # sampling interval so the readings taken while the model ran count. (Only the health check
    # widens it: the energy windows are unchanged.)
    pad = 0.5 + float(energy.get("interval_s") or 0.0)
    per, any_check = [], False
    for model, win in windows.items():
        if not win:
            continue
        ins = [h for h in hs if win[0] - pad <= h[0] <= win[1] + pad]
        if not ins:
            continue
        reasons = [h[3] for h in ins if h[3] is not None]
        bad = [r for r in reasons if any(r & bit for bit in THROTTLE_BAD)]
        kinds = sorted({name for r in bad for bit, name in THROTTLE_BAD.items() if r & bit})
        cap = sum(1 for r in reasons if r & THROTTLE_POWER_CAP)
        clocks = [h[1] for h in ins if h[1] is not None]
        temps = [h[2] for h in ins if h[2] is not None]
        med = float(np.median(clocks)) if clocks else None
        share_clock = med / max_sm if med and max_sm else None
        foreign = (energy.get("foreign_processes") or {}).get(label_of.get(model, model)) or (energy.get("foreign_processes") or {}).get(model) or []
        why = []
        if reasons and len(bad) / len(reasons) > HEALTH_LIMITS["throttled_share"]:
            why.append(f"the driver slowed the GPU down ({', '.join(kinds)}) in {100 * len(bad) / len(reasons):.0f}% of samples")
        if share_clock is not None and share_clock < HEALTH_LIMITS["clock_share"]:
            why.append(f"the median SM clock was {100 * share_clock:.0f}% of its maximum ({med:.0f} of {max_sm:.0f} MHz)")
        if temps and max(temps) >= HEALTH_LIMITS["temp_c"]:
            why.append(f"the GPU reached {max(temps):.0f} °C")
        if foreign:
            why.append(f"{len(foreign)} other process{'es' if len(foreign) != 1 else ''} held GPU memory "
                       f"({sum(p.get('used_mb') or 0 for p in foreign):,.0f} MB) — the GPU was shared")
        any_check = any_check or bool(why)
        per.append({"model": model, "status": "check" if why else "normal", "reasons": why, "n_samples": len(ins),
                    "throttled_share": len(bad) / len(reasons) if reasons else None, "throttle_kinds": kinds,
                    "power_cap_share": cap / len(reasons) if reasons else None,
                    "median_sm_mhz": med, "max_sm_mhz": max_sm, "clock_share": share_clock,
                    "max_temp_c": max(temps) if temps else None, "mean_temp_c": float(np.mean(temps)) if temps else None,
                    "other_processes": foreign})
    return {"available": bool(per), "status": "check" if any_check else "normal", "per_model": per,
            "limits": HEALTH_LIMITS, "synthetic": str(energy.get("method") or "").startswith("synthetic"),
            "rule": "A model's run is flagged when the driver reported a thermal, hardware or power-brake slowdown in more "
                    "than 5% of the samples, the median SM clock was under 80% of the maximum, the GPU reached 85 °C, or "
                    "other processes held GPU memory. Hitting the power limit alone (power cap) is normal under load and "
                    "is only reported. A flagged run's latency and energy may reflect the GPU's state, not the model."}


def cost_energy_block(payload: dict[str, Any], sr: list[dict], label_of: dict[str, str],
                      *, real: bool, price: Optional[dict] = None,
                      energy: Optional[dict] = None) -> dict[str, Any]:
    price = price or {"usd_per_hour": None, "source": None, "reason": "no price configured"}
    energy = energy or {}
    windows = model_windows(sr, label_of)
    per = []
    for pm in payload.get("per_model") or []:
        m = pm["model"]
        e2e = (pm.get("efficiency") or {}).get("end_to_end") or {}
        n = (pm.get("efficiency") or {}).get("n_flows") or 0
        row: dict[str, Any] = {"model": m, "n_flows": n, "mean_latency_s": e2e.get("mean_latency_s")}
        if not real:
            row.update(cost_per_1k_flows_usd=None, cost_status="not measured",
                       cost_reason="mock/CPU run: the time is not a model measurement",
                       wh_per_flow=None, wh_per_1k_flows=None, energy_status="not measured",
                       energy_reason="mock/CPU run: no GPU power to sample")
        else:
            c = cost_per_1k_flows(e2e.get("mean_latency_s"), price.get("usd_per_hour"))
            row.update(cost_per_1k_flows_usd=c, cost_status="measured" if c is not None else "no_data",
                       cost_reason=None if c is not None else price.get("reason") or "no GPU price")
            win = windows.get(m)
            samples = energy.get("samples") or []
            wh = integrate_energy_wh(samples, *win) if (win and samples) else None
            if wh is not None and n:
                inwin = [w for t, w in samples if win[0] <= t <= win[1]]
                row.update(wh_per_flow=wh / n, wh_per_1k_flows=wh / n * 1000.0, energy_wh_total=wh,
                           mean_power_w=float(np.mean(inwin)) if inwin else None,
                           window_s=win[1] - win[0], n_samples=len(inwin), energy_status="measured",
                           energy_reason=None,
                           # half a sample interval of unknown power at each end of the window, plus the
                           # 1 s resolution of the flow timestamps: the share of the window that is uncertain
                           energy_uncertainty=min(1.0, (float(energy.get("interval_s") or 0.5) + 1.0) / max(1e-9, win[1] - win[0])))
                # net of idle: the idle board power sampled right before this model's worker
                iw = (energy.get("idle") or {}).get(label_of.get(m, m)) or (energy.get("idle") or {}).get(m)
                idle = [w for t, w in samples if iw and iw["t0"] <= t <= iw["t1"]]
                if idle:
                    idle_w = float(np.mean(idle))
                    net = max(0.0, wh - idle_w * (win[1] - win[0]) / 3600.0)
                    row.update(idle_power_w=idle_w, idle_window_s=iw["t1"] - iw["t0"], idle_samples=len(idle),
                               wh_net_idle_total=net, wh_per_flow_net_idle=net / n,
                               wh_per_1k_flows_net_idle=net / n * 1000.0)
                else:
                    row.update(idle_power_w=None, wh_per_flow_net_idle=None, wh_per_1k_flows_net_idle=None,
                               idle_reason="no idle samples before this model's run" if iw else
                               "idle power was not sampled (energy.idle_sample_s = 0 or a session from before it)")
            else:
                row.update(wh_per_flow=None, wh_per_1k_flows=None, energy_status="no_data",
                           energy_reason=energy.get("error") or
                           ("no power samples in this model's window" if samples else "GPU power was not sampled"))
        per.append(row)
    return {
        "price": {k: price.get(k) for k in ("usd_per_hour", "source", "fetched_at", "instance_id", "reason", "error")
                  if price.get(k) is not None},
        "energy_sampling": {**{k: energy.get(k) for k in ("method", "interval_s", "n_samples", "gpu_index", "error")
                               if energy.get(k) is not None},
                            **({"idle_windows": len(energy["idle"])} if energy.get("idle") else {})},
        "per_model": per,
        "notes": {
            "cost": "Cost per 1,000 flows = mean end-to-end latency per flow x 1,000 / 3,600 x the GPU's "
                    "hourly price. Pipeline time only (model loading excluded).",
            "energy": "GPU board power sampled from the parent process (NVML, or nvidia-smi) while the "
                      "workers ran, integrated over each model's window (first flow start -> last flow end, "
                      "1 s timestamp resolution) and divided by its flows. Whole-board power, including "
                      "idle power between agent calls; model loading excluded. Sampling runs in a separate "
                      "process from the measured worker, so it does not add to the measured latency.",
            "energy_uncertainty": "Uncertainty of energy per flow ≈ (sampling interval + 1 s timestamp resolution) "
                                  "÷ the model's window: the power at the window's edges is not known exactly. "
                                  "It is small for long runs and large for short ones.",
            "energy_net": "Net of idle = the same energy minus the idle board power (mean of the samples "
                          "taken for a few seconds right before the model's worker started, GPU idle) x the "
                          "window length. The GPU can still be leaving a high-power state when the idle "
                          "sample starts, so the net figure is a lower bound on the model's own energy share.",
        },
    }


# ---------------------------------------------------------------------------
# GPU memory: working (per agent call, excludes weights) vs total peak (weights + working)
# ---------------------------------------------------------------------------
def gpu_timeline_block(sr: list[dict], label_of: dict[str, str], *, real: bool,
                       energy: Optional[dict] = None, flow_times: Optional[dict] = None) -> dict[str, Any]:
    """Board power (W), GPU utilisation (%) and device memory (MB) over the session, as sampled
    by the parent process (power.py), thinned to bucket means; times are seconds from the first
    sample. Each model's measured window (first flow start .. last flow end) and its idle window
    are marked, and (flow_times: run/extras.py) every flow's start and each agent's turn within it,
    for the annotations on the charts. Nothing here changes a stored number."""
    energy = energy or {}
    samples = energy.get("samples") or []
    synthetic = str(energy.get("method") or "").startswith("synthetic")   # TEST ONLY (power.py)
    if not (real or synthetic) or not samples:
        reason = ("mock/CPU run: no GPU to sample" if not real else
                  energy.get("error") or "no GPU power samples were recorded")
        return {"sampled": False, "reason": reason, "points": [], "windows": [], "idle": [], "per_model": []}
    t0 = min(t for t, _ in samples)
    util = dict(energy.get("util_samples") or [])
    mem = dict(energy.get("mem_samples") or [])
    rows = sorted((t, w, util.get(t), mem.get(t)) for t, w in samples)
    n = len(rows)
    buckets = min(n, TIMELINE_MAX_POINTS)

    def mean(vs):
        vs = [v for v in vs if v is not None]
        return float(np.mean(vs)) if vs else None
    points = []
    for b in range(buckets):
        chunk = rows[b * n // buckets:(b + 1) * n // buckets]
        if chunk:
            points.append([round(mean([r[0] for r in chunk]) - t0, 3), mean([r[1] for r in chunk]),
                           mean([r[2] for r in chunk]), mean([r[3] for r in chunk])])
    wins = model_windows(sr, label_of)
    windows = [{"model": m, "from_s": w[0] - t0, "to_s": w[1] - t0} for m, w in wins.items() if w]
    idle = []
    for m, dbm in label_of.items():
        iw = (energy.get("idle") or {}).get(dbm) or (energy.get("idle") or {}).get(m)
        if iw:
            idle.append({"model": m, "from_s": iw["t0"] - t0, "to_s": iw["t1"] - t0})
    per = []
    for m, w in wins.items():
        if not w:
            continue
        inw = [r for r in rows if w[0] <= r[0] <= w[1]]
        # idle cost: samples in the model's window with the GPU nearly idle (between agent calls,
        # tokenising, Python) and the share of the board energy drawn then (equal-interval samples)
        withu = [r for r in inw if r[2] is not None]
        low = [r for r in withu if r[2] < LOW_UTIL_PCT]
        pw = sum(r[1] for r in withu)
        per.append({"model": m, "n_samples": len(inw), "mean_power_w": mean([r[1] for r in inw]),
                    "peak_power_w": max((r[1] for r in inw), default=None),
                    "mean_util_pct": mean([r[2] for r in inw]), "peak_mem_mb": max((r[3] for r in inw if r[3] is not None), default=None),
                    "low_util_share": (len(low) / len(withu)) if withu else None,
                    "low_util_energy_share": (sum(r[1] for r in low) / pw) if withu and pw else None})
    return {"sampled": True, "method": energy.get("method"), "interval_s": energy.get("interval_s"),
            "n_samples": n, "thinned": n > TIMELINE_MAX_POINTS, "has_util": bool(util), "has_mem": bool(mem), "low_util_pct": LOW_UTIL_PCT,
            "point_fields": ["t_s", "power_w", "util_pct", "mem_mb"], "points": points,
            "windows": windows, "idle": idle, "per_model": per, "synthetic": synthetic,
            "markers": timeline_markers(flow_times or {}, t0)}


MARKERS_MAX_AGENT_TURNS = 6000      # beyond this only flow starts are kept (the payload stays small)


def timeline_markers(flow_times: dict[str, Optional[dict]], t0: float) -> dict[str, Any]:
    """Annotations for the GPU timeline: per model, each flow's start and each agent's turn (start
    and end, seconds from the first sample). An agent's turn is placed by adding the wall times of
    the agents before it to the flow's start (they run one after another); the small gaps between
    calls are not recorded, so a turn is an approximation of when it ran, never of how long."""
    flows, turns = [], 0
    for model, data in flow_times.items():
        for f in (data or {}).get("flows") or []:
            try:
                t = float(f["t"]) - t0
            except (KeyError, TypeError, ValueError):
                continue
            agents, at = [], t
            for name, wall in f.get("agents") or []:
                agents.append([str(name), round(at, 4), round(at + float(wall), 4)])
                at += float(wall)
            turns += len(agents)
            flows.append({"model": model, "flow": str(f.get("scenario_id")), "t_s": round(t, 4), "end_s": round(at, 4), "agents": agents})
    flows.sort(key=lambda x: x["t_s"])
    thinned = turns > MARKERS_MAX_AGENT_TURNS
    if thinned:
        for f in flows:
            f["agents"] = []
    return {"flows": flows, "agent_turns_thinned": thinned,
            "method": "Flow starts are recorded by the worker between flows (outside every timed call); each agent's turn is "
                      "placed from the flow start by adding the wall times of the agents before it."}


LOW_UTIL_PCT = 10.0     # GPU utilisation below this counts as "nearly idle"


def read_model_memory(db: str | Path, run_id: str) -> dict[str, dict]:
    """model_memory rows (Phase 46 follow-up) by DB model label; {} for older sessions."""
    con = sqlite3.connect(f"file:{Path(db)}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    try:
        rows = con.execute("SELECT * FROM model_memory WHERE run_id=?", (run_id,)).fetchall()
    except sqlite3.OperationalError:            # table absent: the session predates it
        rows = []
    finally:
        con.close()
    return {r["model"]: dict(r) for r in rows}


def memory_block(payload: dict[str, Any], mem_rows: dict[str, dict], label_of: dict[str, str], *,
                 real: bool, agents: Optional[dict] = None, sr: Optional[list[dict]] = None,
                 energy: Optional[dict] = None) -> dict[str, Any]:
    agent_rows = {m["model"]: m for m in ((agents or {}).get("per_model") or [])}
    windows = model_windows(sr or [], label_of)
    msamp = (energy or {}).get("mem_samples") or []
    per = []
    for pm in payload.get("per_model") or []:
        m = pm["model"]
        e2e = (pm.get("efficiency") or {}).get("end_to_end") or {}
        peaks = [a.get("max_peak_vram_mb") for a in (agent_rows.get(m) or {}).get("agents", [])
                 if a.get("max_peak_vram_mb") is not None]
        row: dict[str, Any] = {"model": m, "working_mean_mb": e2e.get("mean_peak_vram_mb"),
                               "working_peak_mb": max(peaks) if peaks else None}
        r = mem_rows.get(label_of.get(m, m)) or mem_rows.get(m)
        win = windows.get(m)
        nv = [mb for t, mb in msamp if win and win[0] <= t <= win[1]]
        if r:
            cands = [x for x in (r.get("peak_reserved_mb"), max(nv) if nv else None) if x is not None]
            row.update(weights_mb=r.get("weights_allocated_mb"), weights_reserved_mb=r.get("weights_reserved_mb"),
                       device_after_load_mb=r.get("weights_nvml_mb"), device_before_load_mb=r.get("device_before_load_mb"),
                       total_peak_allocated_mb=r.get("peak_allocated_mb"), total_peak_reserved_mb=r.get("peak_reserved_mb"),
                       device_peak_nvml_mb=max(nv) if nv else None,
                       total_peak_mb=max(cands) if cands else None,
                       total_basis=("max(torch peak reserved, NVML device-used peak sampled during the run)"
                                    if nv else "torch peak reserved over all agent calls"),
                       status="measured" if cands else "no_data")
        else:
            row.update(weights_mb=None, total_peak_mb=None, total_peak_allocated_mb=None,
                       total_peak_reserved_mb=None, device_peak_nvml_mb=None,
                       status="not measured" if not real else "no_data",
                       reason=("mock/CPU run: no GPU memory to measure" if not real else
                               "total peak memory was not recorded (a session from before it was added)"))
        per.append(row)
    return {
        "per_model": per,
        "notes": {
            "working": "Working VRAM (excludes model weights) = the torch allocator peak ABOVE the memory "
                       "held before each agent call; the mean and the highest over all calls.",
            "total": "Total peak = loaded weights + working memory: the larger of torch's peak reserved "
                     "memory over all agent calls and the NVML device-used peak sampled during the model's "
                     "run (which also counts the CUDA context). Weights = torch allocated right after load. "
                     "The decision helper's VRAM limit uses the total peak.",
        },
    }


# ---------------------------------------------------------------------------
# identity (Compare / Leaderboard)
# ---------------------------------------------------------------------------
SETTINGS_KEYS = (("model", "provider"), ("model", "hf"), ("pipeline", "agents"), ("pipeline", "max_new_tokens"),
                 ("classes",), ("dataset", "max_feature_chars"), ("sample",))


from .prepared_hash import PREPARED_SET_HASH_VERSION, prepared_set_content_hash, prepared_set_sha256  # noqa: E402,F401


def settings_of(config_data: dict[str, Any]) -> dict[str, Any]:
    out = {}
    custom = (config_data.get("pipeline") or {}).get("custom")
    if custom:        # a user-defined pipeline: its agents are part of what was measured
        out["pipeline.custom"] = custom
    # recorded since the triage wording: older sessions lack both, so their fingerprint is unchanged
    pv = (config_data.get("pipeline") or {}).get("prompt_version")
    if pv:            # the prompts' wording is part of what was measured
        out["pipeline.prompt_version"] = pv
    for k in ("triage", "severity", "triage_gate", "ids"):     # the policy the triage results were computed under
        if config_data.get(k):
            out[k] = config_data[k]
    # the agents' input contract (lab-v1 adds the Request details / sensor blocks). Only
    # present for lab runs, so a public-dataset run's fingerprint is unchanged and lab
    # runs never pool with them.
    if config_data.get("input_format"):
        out["input_format"] = config_data["input_format"]
    engine = (config_data.get("model") or {}).get("engine")
    if engine and engine != "transformers":     # another inference engine measures differently
        out["model.engine"] = engine
    for path in SETTINGS_KEYS:
        v: Any = config_data
        for k in path:
            v = v.get(k) if isinstance(v, dict) else None
        if path == ("model", "hf") and isinstance(v, dict):
            v = {k: x for k, x in v.items() if k not in ("name", "cache_dir", "token")}
        out[".".join(path)] = v
    return out


def settings_fingerprint(settings: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(settings, sort_keys=True, default=str).encode()).hexdigest()[:16]


def identity_block(run_dir: str | Path, config_data: dict[str, Any], environment: dict[str, Any]) -> dict[str, Any]:
    st = settings_of(config_data)
    env = environment or {}
    return {"prepared_set_sha256": prepared_set_sha256(run_dir),
            "prepared_set_hash_version": PREPARED_SET_HASH_VERSION,
            "gpu": env.get("gpu_name") if env.get("provider") == "real" else None,
            "gpu_label": (env.get("gpu_name") or "unknown GPU") if env.get("provider") == "real" else "Demo (mock, no GPU)",
            "provider": env.get("provider"),
            "settings": st, "settings_fingerprint": settings_fingerprint(st)}


# ---------------------------------------------------------------------------
# assembly
# ---------------------------------------------------------------------------
def add_analyses(payload: dict[str, Any], *, db_path: str | Path, run_id: str, run_dir: str | Path,
                 config_data: dict[str, Any], price: Optional[dict] = None,
                 energy: Optional[dict] = None) -> dict[str, Any]:
    """Attach the Phase-46 blocks to a scored payload (in place) and return it."""
    from .constraints import evaluate_constraints

    label_of = {pm["model"]: pm.get("db_label") or pm["model"] for pm in payload.get("per_model") or []}
    sr, am = read_rows(db_path, run_id)
    budgets = {k: int(v) for k, v in ((config_data.get("pipeline") or {}).get("max_new_tokens") or {}).items() if v}
    env = payload.get("environment") or {}
    real = env.get("provider") == "real"
    from ..pipeline.spec import describe, label_agent, verdict_agent
    pl = config_data.get("pipeline") or {}
    custom = bool(pl.get("custom"))
    standard = not custom and list(pl.get("agents") or AGENT_ORDER) == AGENT_ORDER
    payload["agents"] = agents_block(sr, am, label_of, budgets, decide_agent=label_agent(pl) or "decide",
                                     pipeline=None if standard else describe(pl))
    verdict = verdict_agent(pl)
    from ..run.extras import read_all as read_extras
    labels = {m: label_of[m] for m in label_of}
    payload["output_reliability"] = reliability_block(
        sr, am, label_of, budgets, label_agent(pl) or "decide", verdict, list(config_data.get("classes") or []),
        read_texts(db_path, run_id), bool((payload.get("session") or {}).get("accuracy_available")),
        mitre=dict(config_data.get("mitre") or {}))
    payload["drivers"] = drivers_block(sr, am, label_of, run_dir)
    payload["prompt_composition"] = prompt_composition_block(am, read_parts(db_path, run_id), label_of)
    payload["cold_start"] = cold_start_block(sr, label_of, read_extras(db_path, run_id, labels, "model_load"))
    payload["rank_stability"] = rank_stability_block(sr, am, label_of, config_data.get("scoring"))
    payload["latency_distribution"] = latency_block(sr, label_of)
    payload["latency_trend"] = latency_trend_block(sr, label_of)
    payload["effect_sizes"] = effect_block(sr, am, label_of, payload.get("statistics"))
    payload["cost_energy"] = cost_energy_block(payload, sr, label_of, real=real, price=price, energy=energy)
    from ..pipeline.triage import apply_gate, gate_config, severity_table, triage_block, triage_table
    payload["accuracy_stats"] = accuracy_stats_block(sr, label_of, bool((payload.get("session") or {}).get("accuracy_available")))
    payload["triage"] = triage_block(sr, label_of, triage_table(config_data),
                                     labelled=bool((payload.get("session") or {}).get("accuracy_available")),
                                     cost=payload["cost_energy"], severity=severity_table(config_data))
    apply_gate(payload["triage"], payload.get("output_reliability"), gate_config(config_data))
    # the IDS gate (agentmeter/ids): detection before the LLM triage, end to end per model
    from ..ids.analysis import ids_block
    from ..ids.stage import IDS_SCORES_CSV, read_ids
    ids_info, ids_df = read_ids(Path(run_dir))
    if ids_info is not None:
        pool = None                                  # the traffic analysis: every flow of the upload's pool
        pool_csv = Path(run_dir) / IDS_SCORES_CSV
        if pool_csv.is_file() and str(ids_info.get("scores_source") or "").startswith("prepared set"):
            import pandas as _pd
            try:
                pool = _pd.read_csv(pool_csv, dtype={"flow_id": str})
            except (OSError, ValueError):
                pool = None
        payload["ids"] = ids_block(ids_info, ids_df, sr, label_of, triage_table(config_data),
                                   cost=payload["cost_energy"], pool=pool)
        cav = (payload.get("session") or {}).get("caveats")
        if isinstance(cav, list):
            if (ids_info.get("model") or {}).get("demo"):
                cav.append("Demo IDS: trained on the 300 bundled flows (scripts/train_ids.py --demo) — shows the "
                           "IDS -> LLM flow only; train the study IDS on the full dataset.")
            if ids_info.get("training_overlap"):
                cav.append(f"IDS training overlap: {ids_info['training_overlap']} selected flow(s) equal flows the IDS "
                           "was trained on, so its detection numbers are optimistic — use the hold-out CSV from "
                           "scripts/train_ids.py.")
    payload["gpu_health"] = gpu_health_block(sr, label_of, real=real, energy=energy)
    payload["gpu_timeline"] = gpu_timeline_block(sr, label_of, real=real, energy=energy,
                                                 flow_times=read_extras(db_path, run_id, labels, "flow_times"))
    payload["memory"] = memory_block(payload, read_model_memory(db_path, run_id), label_of, real=real,
                                     agents=payload["agents"], sr=sr, energy=energy)
    payload["session_identity"] = identity_block(run_dir, config_data, env)
    payload["decision_helper"] = evaluate_constraints(payload)
    return payload
