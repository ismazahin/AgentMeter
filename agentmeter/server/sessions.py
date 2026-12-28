"""Sessions, Compare and Leaderboard (Phase 46) — read-only views over benchmark jobs.

AgentMeter MEASURES LLM resource efficiency; it is not a threat-detection product.
A "session" is one benchmark job (the prepare step is part of it, never shown on its
own). Nothing here is stored: every view is computed from the jobs store and each
finished job's session_results.json (persistence moves to a control plane later).

  session_summary(job, result)   one row for Home / Sessions
  compare(a, b)                  side-by-side efficiency metrics + the like-for-like check
                                 (same prepared-set hash? same GPU? same settings?)
  leaderboard(rows)              models ranked ONLY within one setup (prepared-set hash, GPU, settings)
  leaderboard_overall(rows)      which model is #1 most often across setups (a rank count, a view only)
"""
from __future__ import annotations

import re

from pathlib import Path
from typing import Any, Optional

import yaml

STATUS = {"done": "Done", "queued": "Running", "running": "Running", "failed": "Failed",
          "interrupted": "Failed", "stopped": "Stopped"}

# (key, label, unit, lower_is_better) — every efficiency metric a session reports
METRICS = [
    ("mean_latency_s", "Mean latency per flow", "s", True),
    ("median_latency_s", "Median latency per flow", "s", True),
    ("p95_latency_s", "p95 latency per flow", "s", True),
    ("p99_latency_s", "p99 latency per flow", "s", True),
    ("mean_peak_vram_mb", "Working VRAM, mean (excludes model weights)", "MB", True),
    ("max_peak_vram_mb", "Working VRAM, highest (excludes model weights)", "MB", True),
    ("total_peak_mb", "Total peak VRAM (weights + working)", "MB", True),
    ("weights_mb", "Model weights after load", "MB", True),
    ("mean_tokens_per_flow", "Tokens per flow", "tokens", True),
    ("mean_input_tokens_per_flow", "Input tokens per flow", "tokens", True),
    ("mean_output_tokens_per_flow", "Output tokens per flow", "tokens", True),
    ("handoff_share_of_total", "Agentic overhead (hand-off share)", "share", True),
    ("throughput_flows_per_s", "Throughput", "flows/s", False),
    ("cost_per_1k_flows_usd", "Cost per 1,000 flows", "USD", True),
    ("wh_per_flow", "Energy per flow", "Wh", True),
    ("wh_per_1k_flows", "Energy per 1,000 flows", "Wh", True),
    ("wh_per_flow_net_idle", "Energy per flow, net of idle", "Wh", True),
]
LEADERBOARD_SORTS = {"balanced": "balanced", "saw": "saw_composite_100", "efficiency": "saw_eff_composite_100",
                     "latency": "mean_latency_s", "vram": "mean_peak_vram_mb", "total_vram": "total_peak_mb",
                     "tokens": "mean_tokens_per_flow", "cost": "cost_per_1k_flows_usd", "energy": "wh_per_flow"}
HIGHER_IS_BETTER = {"balanced", "saw_composite_100", "saw_eff_composite_100", "accuracy"}
# Overall view: what a "win" is counted on (accuracy only where the flows are labelled)
OVERALL_BY = {"saw": "saw_composite_100", "efficiency": "saw_eff_composite_100", "accuracy": "accuracy"}


def identity(job: dict[str, Any], res: Optional[dict[str, Any]]) -> dict[str, Any]:
    """session_identity from the results, or computed from the run dir for a session
    that predates Phase 46 (same functions, so the hashes agree)."""
    from ..session.analyses import PREPARED_SET_HASH_VERSION, identity_block, prepared_set_sha256
    run_dir = Path(job.get("run_dir") or "")
    if res and res.get("session_identity"):
        ident = res["session_identity"]
        if ident.get("prepared_set_hash_version") != PREPARED_SET_HASH_VERSION:
            # a session from before hash v2: recompute from its flows when they are still on disk
            # (the stored results file is never rewritten); otherwise keep the old hash, marked
            v2 = prepared_set_sha256(run_dir) if run_dir.name else None
            ident = {**ident, "prepared_set_sha256": v2 or ident.get("prepared_set_sha256"),
                     "prepared_set_hash_version": PREPARED_SET_HASH_VERSION if v2 else 1}
        return ident
    cfg = {}
    try:
        cfg = yaml.safe_load((run_dir / "session_config.yaml").read_text(encoding="utf-8")) or {}
    except (OSError, yaml.YAMLError):
        pass
    env = (res or {}).get("environment") or job.get("environment") or {}
    return identity_block(run_dir, cfg, env) if run_dir.name else {}


def model_metrics(res: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Every efficiency metric per model, read from the stored results (nothing recomputed)."""
    out: dict[str, dict[str, Any]] = {}
    agents = {m["model"]: m for m in ((res.get("agents") or {}).get("per_model") or [])}
    lat = {m["model"]: m for m in ((res.get("latency_distribution") or {}).get("per_model") or [])}
    cost = {m["model"]: m for m in ((res.get("cost_energy") or {}).get("per_model") or [])}
    mem = {m["model"]: m for m in ((res.get("memory") or {}).get("per_model") or [])}
    valid = {m["model"]: m for m in ((res.get("output_reliability") or {}).get("per_model") or [])}
    for pm in res.get("per_model") or []:
        m = pm["model"]
        eff = pm.get("efficiency") or {}
        e2e = eff.get("end_to_end") or {}
        peaks = [a.get("max_peak_vram_mb") for a in (agents.get(m) or {}).get("agents", [])
                 if a.get("max_peak_vram_mb") is not None]
        row = {"n_flows": eff.get("n_flows"),
               **{k: e2e.get(k) for k in ("mean_latency_s", "median_latency_s", "p95_latency_s",
                                          "mean_peak_vram_mb", "mean_tokens_per_flow",
                                          "mean_input_tokens_per_flow", "mean_output_tokens_per_flow",
                                          "throughput_flows_per_s")},
               "p99_latency_s": (lat.get(m) or {}).get("p99"),
               "max_peak_vram_mb": max(peaks) if peaks else None,
               "handoff_share_of_total": ((agents.get(m) or {}).get("overhead") or {}).get("handoff_share_of_total"),
               "cost_per_1k_flows_usd": (cost.get(m) or {}).get("cost_per_1k_flows_usd"),
               "wh_per_flow": (cost.get(m) or {}).get("wh_per_flow"),
               "wh_per_1k_flows": (cost.get(m) or {}).get("wh_per_1k_flows"),
               "wh_per_flow_net_idle": (cost.get(m) or {}).get("wh_per_flow_net_idle"),
               "total_peak_mb": (mem.get(m) or {}).get("total_peak_mb"),
               "weights_mb": (mem.get(m) or {}).get("weights_mb"),
               "accuracy": (pm.get("accuracy") or {}).get("accuracy") if pm.get("accuracy") else None,
               # the stored SAW score (fixed targets) and tier, copied for Compare — never recomputed
               "saw_composite_100": (pm.get("saw") or {}).get("composite_100"),
               "saw_tier": (pm.get("saw") or {}).get("tier"),
               "saw_eff_composite_100": (pm.get("saw_efficiency_only") or {}).get("composite_100"),
               "valid_rate": (valid.get(m) or {}).get("valid_rate")}
        row.update(_saw_points(res, m, row["saw_eff_composite_100"]))
        row["answers"] = answers_of(res, pm)
        row["macro_f1"] = macro_f1((row["answers"] or {}).get("confusion"))
        row["balanced"] = balanced_score(row["saw_eff_composite_100"], row["macro_f1"])
        out[m] = row
    return out


UNPARSEABLE = "Unparseable"


def answers_of(res: dict[str, Any], pm: dict[str, Any]) -> Optional[dict[str, Any]]:
    """What the Balanced score and the safety check are counted from, for one model: its answers per
    true class (zeros left out) and its triage counts. None without reference labels."""
    cm = (pm.get("accuracy") or {}).get("confusion")
    if not (res.get("session") or {}).get("accuracy_available") or not cm:
        return None
    t = next((x for x in (res.get("triage") or {}).get("per_model") or [] if x.get("model") == pm["model"]), {})
    o = next((x for x in (res.get("output_reliability") or {}).get("per_model") or [] if x.get("model") == pm["model"]), {})
    lim = (res.get("triage") or {}).get("gate") or {}
    return {"confusion": {c: {p: int(n) for p, n in row.items() if n} for c, row in cm.items()},
            "missed": t.get("missed_attacks"), "n_attacks": t.get("n_attacks"),
            "fe": t.get("false_escalations"), "n_benign": t.get("n_benign"), "valid_rate": o.get("valid_rate"),
            "limits": {k: lim.get(k) for k in ("max_missed_attack_rate", "max_false_escalation_rate", "min_valid_rate")}}


def macro_f1(confusion: Optional[dict[str, dict[str, int]]]) -> Optional[float]:
    """The plain mean of every present class' F1 (insights.js classMetrics), so each attack type counts the same."""
    if not confusion:
        return None
    classes = sorted(c for c in confusion if c != UNPARSEABLE)
    acc, k = 0.0, 0
    for c in classes:
        support = sum(confusion[c].values())
        if not support:
            continue
        tp = confusion[c].get(c) or 0
        predicted = sum(confusion[t].get(c) or 0 for t in classes)
        k += 1
        acc += 2 * tp / (support + predicted)
    return acc / k if k else None


def balanced_score(efficiency: Optional[float], f1: Optional[float]) -> Optional[float]:
    """Efficiency and correctness (macro-F1) together, out of 100: a low value on either side pulls it
    down. The formula is fixed (2026-12-28). The same rule as web/insights.js balancedScore."""
    if efficiency is None or f1 is None:
        return None
    c = 100 * f1
    return 2 * efficiency * c / (efficiency + c) if efficiency + c > 0 else 0.0


_SAW_PARTS = ("latency", "vram", "tokens")


def _saw_points(res: dict[str, Any], model: str, composite: Optional[float]) -> dict[str, Any]:
    """Where the efficiency SAW score's points come from (Leaderboard › Why this order): per measure,
    weight x normalised value x 100, from the stored results (the same targets, weights and maths
    the score was computed with). Kept only when the three add up to the stored score."""
    p8 = res.get("phase8") or {}
    w = ((res.get("phase8_efficiency_only") or {}).get("weights") or {})
    bare = lambda x: str(x or "").removeprefix("mock:")                       # noqa: E731
    norm = next((n for n in p8.get("normalised") or [] if bare(n.get("model")) == bare(model)), None)
    if composite is None or not norm or any(w.get(k) is None or norm.get(k) is None for k in _SAW_PARTS):
        return {}
    pts = {k: round(float(w[k]) * float(norm[k]) * 100, 2) for k in _SAW_PARTS}
    if abs(sum(pts.values()) - float(composite)) > 0.15:
        return {}
    return {"saw_eff_points": pts, "saw_eff_weights": {k: round(float(w[k]) * 100, 1) for k in _SAW_PARTS}}


def _verdict(res: dict[str, Any]) -> dict[str, Any]:
    rel = res.get("relative_comparison")
    if rel:
        ev = rel.get("efficiency_verdict") or {}
        return {"kind": ev.get("verdict"), "model": ev.get("model"), "text": rel.get("verdict")}
    return {"kind": "single_model", "model": None,
            "text": (res.get("comparison") or {}).get("statement") or "Single-model run"}


def session_summary(job: dict[str, Any], res: Optional[dict[str, Any]] = None,
                    prepare_job: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    s = (res or {}).get("session") or {}
    env = (res or {}).get("environment") or job.get("environment") or {}
    status = STATUS.get(job.get("status"), job.get("status"))
    demo = (env.get("provider") or job.get("effective_provider")) in ("mock",)
    if status == "Done" and demo:
        status = "Demo"
    run_name = job.get("run_name") or ""
    src = s.get("source_type") or (run_name.split("_runs/")[0] if "_runs/" in run_name else None)
    if src is None and prepare_job:
        fn = str((prepare_job.get("source") or {}).get("filename") or prepare_job.get("run_name") or "")
        src = "pcap" if fn.lower().endswith((".pcap", ".pcapng", ".cap")) else "csv" if fn else None
    ident = identity(job, res) if res else {}
    out = {
        "session_id": job["job_id"], "job_id": job["job_id"], "status": status, "raw_status": job.get("status"),
        "demo": demo, "created_at": job.get("created_at"), "finished_at": job.get("finished_at"),
        "models": job.get("models") or [], "run_name": run_name,
        "input_type": (src or "").upper() or None,
        # the agents' input contract (lab-v1) and the class scheme (lab-6 for the live lab), so the
        # leaderboard and trends can label a lab setup; a lab run never pools with a public one.
        "input_format": s.get("input_format") if res else None,
        "class_scheme": s.get("class_scheme") if res else None,
        "labelled": s.get("accuracy_available") if res else (job.get("evaluation_mode") == "accuracy_available"
                                                             if job.get("evaluation_mode") else None),
        "n_flows": s.get("n_flows") or job.get("n_flows"),
        "gpu": ("Demo (no GPU)" if demo else (env.get("gpu_name") or "GPU")),
        "message": job.get("message"), "error": job.get("error"),
        "waiting_for_prepare": job.get("after_prepare") if not job.get("run_dir") else None,
        "title": job.get("title") or "",                 # a name the owner gave the session ("" = none)
        "notes": job.get("notes") or "", "tags": list(job.get("tags") or []),
        # the agents this session ran (a custom pipeline lists its own; None = the default four)
        "schedule_id": job.get("schedule_id"),          # a scheduled re-run (sessions made before schedules were removed)
        "pipeline": [a.get("name") if isinstance(a, dict) else a for a in job["pipeline"]] if job.get("pipeline") else None,
        # model size and pipeline size of this run (4-bit, 4 agents unless chosen), and its experiment
        "variant": {"precision": job.get("precision") or "4bit", "agents": int(job.get("agents") or 4)},
        "experiment": ({k: (job.get("experiment") or {}).get(k) for k in ("id", "index", "total")}
                       if job.get("experiment") else None),
    }
    if res:
        v = _verdict(res)
        out.update(verdict=v, more_efficient=(v["model"] if v["kind"] == "more_efficient"
                                              else {"mixed": "mixed", "tie": "tie"}.get(v["kind"], "—")),
                   metrics=model_metrics(res),
                   prepared_set_sha256=ident.get("prepared_set_sha256"),
                   settings_fingerprint=ident.get("settings_fingerprint"),
                   env=env_brief(res), gpu_health=health_brief(res))
    return out


ENV_KEYS = ("driver_version", "cuda_runtime_version", "torch", "transformers", "bitsandbytes", "vllm", "python", "host", "engine")


def env_brief(res: dict[str, Any]) -> dict[str, Any]:
    """The versions that can change between two runs on the same setup (Repeatability's "what changed")."""
    env = res.get("environment") or {}
    return {k: env.get(k) for k in ENV_KEYS if env.get(k) is not None}


def health_brief(res: dict[str, Any]) -> Optional[dict[str, Any]]:
    """Was the GPU in a normal state during the run? (analyses.gpu_health_block)"""
    h = res.get("gpu_health") or {}
    if not h.get("available"):
        return None
    reasons = [f"{m['model'].split('/')[-1]}: {r}" for m in h.get("per_model") or [] for r in m.get("reasons") or []]
    return {"status": h.get("status"), "reasons": reasons[:6], "synthetic": bool(h.get("synthetic"))}


NOTES_MAX, TAGS_MAX, TITLE_MAX = 2000, 10, 80
_TAG = re.compile(r"^[^\W_][\w .\-]{0,29}$")


def clean_annotations(body: dict[str, Any]) -> dict[str, Any]:
    """Title, notes and tags of a session, checked the same way as the control plane
    (supabase/functions/agentmeter/src/sessions.ts cleanAnnotations)."""
    from .jobs import JobError
    out: dict[str, Any] = {}
    if "title" in body:
        if not isinstance(body["title"], str):
            raise JobError("the name must be text", "bad_request", 400)
        t = " ".join(body["title"].split())             # one line: no tabs, newlines or runs of spaces
        if len(t) > TITLE_MAX:
            raise JobError(f"a session name is limited to {TITLE_MAX} characters", "bad_request", 400)
        out["title"] = t
    if "notes" in body:
        if not isinstance(body["notes"], str):
            raise JobError("notes must be text", "bad_request", 400)
        n = body["notes"].strip()
        if len(n) > NOTES_MAX:
            raise JobError(f"notes are limited to {NOTES_MAX} characters", "bad_request", 400)
        out["notes"] = n
    if "tags" in body:
        if not isinstance(body["tags"], list) or not all(isinstance(t, str) for t in body["tags"]):
            raise JobError("tags must be a list of words", "bad_request", 400)
        seen, tags = set(), []
        for raw in body["tags"]:
            t = " ".join(raw.split())
            if not t:
                continue
            if not _TAG.match(t):
                raise JobError(f'tag "{t[:40]}": letters, digits, space, _ . - only, up to 30 characters', "bad_request", 400)
            if t.lower() not in seen:
                seen.add(t.lower())
                tags.append(t)
        if len(tags) > TAGS_MAX:
            raise JobError(f"at most {TAGS_MAX} tags", "bad_request", 400)
        out["tags"] = tags
    return out


def matches(row: dict[str, Any], q: str, tag: str) -> bool:
    """Search (every word, any case, in name / models / prepared set / notes / tags / owner / id) and an
    exact tag — the Worker's list filters, on a session_summary row."""
    if tag and tag.lower() not in [t.lower() for t in row.get("tags") or []]:
        return False
    hay = " ".join([row.get("title") or "", *(row.get("models") or []), row.get("run_name") or "", row.get("notes") or "",
                    *(row.get("tags") or []), row.get("owner_username") or "", row.get("session_id") or ""]).lower()
    return all(w in hay for w in q.lower().split()[:8])


def cp_summary(job: dict[str, Any], res: dict[str, Any]) -> dict[str, Any]:
    """The compact per-session record the control plane stores (Phase 47): session_summary +
    identity + the decision helper's facts + the SAW weights used. Compare, Leaderboard and the
    decision helper run on this alone — here (the reference) and in the Worker (a port with
    parity tests: worker/test/parity.test.ts)."""
    from ..session.constraints import facts_for
    out = session_summary(job, res)
    ident = identity(job, res) or {}
    p8 = res.get("phase8") or {}
    out.update(identity=ident, labelled=bool((res.get("session") or {}).get("accuracy_available")),
               provider=ident.get("provider") or ((res.get("environment") or {}).get("provider")),
               facts=facts_for(res),
               weights_used={"weights": p8.get("weights"), "basis": (res.get("notes") or {}).get("saw_mode"),
                             "note": "the weights the stored SAW scores were computed with; presets re-rank "
                                     "in the view only and never change a stored score"},
               owner_username=job.get("user", {}).get("uname") if isinstance(job.get("user"), dict) else None)
    return out


# ---------------------------------------------------------------------------
# Compare (on summaries)
# ---------------------------------------------------------------------------
def _canon(v: Any) -> str:
    import json
    return json.dumps(v, sort_keys=True, default=str)


def validity_s(sa: dict, sb: dict) -> dict[str, Any]:
    ia, ib = sa.get("identity") or {}, sb.get("identity") or {}
    checks = []
    ha, hb = ia.get("prepared_set_sha256"), ib.get("prepared_set_sha256")
    checks.append({"check": "prepared_set", "label": "Same prepared set (flows hash)",
                   "same": bool(ha and ha == hb), "a": (ha or "unknown")[:12], "b": (hb or "unknown")[:12]})
    ga, gb = ia.get("gpu_label"), ib.get("gpu_label")
    checks.append({"check": "gpu", "label": "Same GPU", "same": bool(ga and ga == gb), "a": ga, "b": gb})
    xa, xb = ia.get("settings") or {}, ib.get("settings") or {}
    diff = sorted(k for k in set(xa) | set(xb) if _canon(xa.get(k)) != _canon(xb.get(k)))
    checks.append({"check": "settings", "label": "Same settings (provider, quantisation, generation, "
                                                 "agents, token caps, classes)",
                   "same": not diff and bool(xa), "a": ia.get("settings_fingerprint"),
                   "b": ib.get("settings_fingerprint"), "differs": diff})
    ok = all(c["same"] for c in checks)
    return {"like_for_like": ok, "label": "like-for-like" if ok else "not like-for-like",
            "differences": [c["label"] for c in checks if not c["same"]], "checks": checks}


def compare_s(sa: dict, sb: dict) -> dict[str, Any]:
    va = validity_s(sa, sb)
    ma, mb = sa.get("metrics") or {}, sb.get("metrics") or {}
    cols = ([{"session": sa["session_id"], "side": "A", "model": m} for m in ma]
            + [{"session": sb["session_id"], "side": "B", "model": m} for m in mb])
    rows = []
    for key, label, unit, lower in METRICS:
        vals = [ma[c["model"]].get(key) if c["side"] == "A" else mb[c["model"]].get(key) for c in cols]
        present = [v for v in vals if v is not None]
        best = (min(present) if lower else max(present)) if len(present) > 1 else None
        rows.append({"metric": key, "label": label, "unit": unit, "lower_is_better": lower, "values": vals,
                     "best_index": [i for i, v in enumerate(vals) if best is not None and v == best]})
    if sa.get("labelled") and sb.get("labelled"):
        rows.append({"metric": "accuracy", "label": "Accuracy (context only)", "unit": "share",
                     "lower_is_better": False, "context_only": True,
                     "values": [(ma if c["side"] == "A" else mb)[c["model"]].get("accuracy") for c in cols],
                     "best_index": []})
    strip = lambda s: {k: v for k, v in s.items() if k not in ("identity", "facts")}   # noqa: E731
    return {"a": strip(sa), "b": strip(sb), "validity": va, "columns": cols, "rows": rows,
            "note": ("Like-for-like: same flows, same GPU, same settings — differences are the models'."
                     if va["like_for_like"] else
                     "NOT like-for-like: " + "; ".join(va["differences"]) + " differ, so differences between "
                     "the sessions are not only the models'. Read side by side, not as a ranking.")}


# ---------------------------------------------------------------------------
# Merged compare: every session on the SAME SETUP (same flows hash, same GPU, same settings)
# ---------------------------------------------------------------------------
MERGED_EXTRA = [("saw_composite_100", "SAW composite (stored, fixed targets)", "score", False),
                ("saw_eff_composite_100", "SAW composite, efficiency only (stored)", "score", False)]


def setup_key(s: dict) -> Optional[tuple]:
    """(prepared-set hash, GPU label, settings fingerprint) — None when any part is unknown."""
    i = s.get("identity") or {}
    k = (i.get("prepared_set_sha256"), i.get("gpu_label"), i.get("settings_fingerprint"))
    return k if all(k) else None


LAB6_CLASSES = ("Benign", "Brute Force", "HTTP Flood", "Port Scan", "Slow DoS", "Web Attack")


def wrong_classes(s: dict) -> bool:
    """An own capture (lab-6) whose models were given another list of attack names: no answer could
    match its labels, and its scores used other targets, so it is never ranked. Its results stay."""
    c = ((s.get("identity") or {}).get("settings") or {}).get("classes")
    return s.get("class_scheme") == "lab-6" and isinstance(c, list) and sorted(map(str, c)) != sorted(LAB6_CLASSES)


def not_ranked_s(summaries: list[dict]) -> list[dict]:
    return [{"session_id": s["session_id"], "models": s.get("models"), "n_flows": s.get("n_flows"),
             "finished_at": s.get("finished_at"), "reason": "wrong attack names"} for s in summaries if wrong_classes(s)]


def comparable_s(target: dict, summaries: list[dict]) -> dict[str, Any]:
    """The finished sessions that share target's setup (newest first, as given), target excluded."""
    key = setup_key(target)
    same = [s for s in summaries if key and s.get("session_id") != target.get("session_id") and setup_key(s) == key]
    brief = lambda s: {k: s.get(k) for k in ("session_id", "models", "created_at", "finished_at", "owner_username",  # noqa: E731
                                             "n_flows", "status", "run_name", "input_type")}
    return {"session": brief(target), "setup": _setup(target) if key else None, "sessions": [brief(s) for s in same],
            "rule": "Comparable = the same flows (prepared-set hash), the same GPU and the same settings."}


def _setup(s: dict) -> dict:
    i = s.get("identity") or {}
    return {"prepared_set_sha256": i.get("prepared_set_sha256"), "gpu": i.get("gpu_label"),
            "settings_fingerprint": i.get("settings_fingerprint"), "input_type": s.get("input_type"),
            "input_format": s.get("input_format"), "class_scheme": s.get("class_scheme"),
            "n_flows": s.get("n_flows"), "labelled": bool(s.get("labelled")), "demo": i.get("provider") == "mock"}


def compare_many_s(summaries: list[dict]) -> dict[str, Any]:
    """Every model of every given session side by side (one column per run). All sessions must
    share one setup; values are the stored ones, best per row marked. by_model: each model's
    flow-weighted mean over its runs (a view, never stored)."""
    keys = [setup_key(s) for s in summaries]
    if len(summaries) < 2 or keys[0] is None or any(k != keys[0] for k in keys):
        return {"error": "not_same_setup",
                "differs": [s["session_id"] for s, k in zip(summaries, keys) if k is None or k != keys[0]]}
    labelled = all(s.get("labelled") for s in summaries)
    runs = []
    for s in summaries:
        for m, row in (s.get("metrics") or {}).items():
            runs.append({"session": s["session_id"], "model": m, "created_at": s.get("created_at"),
                         "owner": s.get("owner_username"), "n_flows": row.get("n_flows"), "metrics": row})
    defs = list(METRICS) + MERGED_EXTRA
    rows = []
    for key, label, unit, lower in defs:
        vals = [r["metrics"].get(key) for r in runs]
        present = [v for v in vals if v is not None]
        best = (min(present) if lower else max(present)) if len(present) > 1 else None
        rows.append({"metric": key, "label": label, "unit": unit, "lower_is_better": lower, "values": vals,
                     "best_index": [i for i, v in enumerate(vals) if best is not None and v == best]})
    if labelled:
        rows.append({"metric": "accuracy", "label": "Accuracy (context only)", "unit": "share",
                     "lower_is_better": False, "context_only": True,
                     "values": [r["metrics"].get("accuracy") for r in runs], "best_index": []})
    by_model: dict[str, dict] = {}
    for r in runs:
        b = by_model.setdefault(r["model"], {"model": r["model"], "runs": [], "pairs": {}})
        b["runs"].append(r["session"])
        for key, *_ in defs + [("accuracy", "", "", False)]:
            b["pairs"].setdefault(key, []).append((r["metrics"].get(key), r["n_flows"] or 0))
    models = []
    for b in by_model.values():
        models.append({"model": b["model"], "n_runs": len(b["runs"]), "sessions": b["runs"],
                       "values": {k: _wmean(v) for k, v in b["pairs"].items()}})
    strip = lambda r: {k: v for k, v in r.items() if k != "metrics"}   # noqa: E731
    return {"setup": _setup(summaries[0]), "sessions": [s["session_id"] for s in summaries],
            "runs": [strip(r) for r in runs], "rows": rows, "by_model": models, "labelled": labelled,
            "note": "Same flows, same GPU, same settings: differences are the models'. Values are the stored "
                    "ones; the best per row is marked. A model in several sessions is shown per run, or as its "
                    "flow-weighted mean (a view only — stored scores never change)."}


def validity(a_job: dict, a: dict, b_job: dict, b: dict) -> dict[str, Any]:
    return validity_s(cp_summary(a_job, a), cp_summary(b_job, b))


def compare(a_job: dict, a: dict, b_job: dict, b: dict) -> dict[str, Any]:
    return compare_s(cp_summary(a_job, a), cp_summary(b_job, b))


# ---------------------------------------------------------------------------
# Leaderboard (on summaries)
# ---------------------------------------------------------------------------
def _wmean(pairs: list[tuple[Optional[float], int]]) -> Optional[float]:
    # plain left-to-right additions (not sum(): Python >= 3.12 compensates float sums), so the
    # Worker's port (worker/src/analytics.ts) gets bit-identical results
    tot, acc = 0, 0.0
    for v, n in pairs:
        if v is not None and n:
            tot += n
            acc += v * n
    return acc / tot if tot else None


def _demo(s: dict) -> bool:
    return bool(s.get("demo")) or (s.get("identity") or {}).get("provider") == "mock"


def _pool_answers(items: list[dict]) -> dict[str, Any]:
    """Correctness, Balanced score and safety check of one model over several sessions: the answers are
    added up first, then scored once. Nothing when one of the sessions has no labelled answers."""
    got = [r.get("answers") for r in items]
    none = {"macro_f1": None, "balanced": None, "accuracy": None, "safety": None}
    if not got or any(not a for a in got):
        return none
    cm: dict[str, dict[str, int]] = {}
    for a in got:
        for c, row in a["confusion"].items():
            t = cm.setdefault(c, {})
            for p, n in row.items():
                t[p] = (t.get(p) or 0) + n
    f1 = macro_f1(cm)
    eff = _wmean([(r.get("saw_eff_composite_100"), r.get("n_flows") or 0) for r in items])
    out = {"macro_f1": f1, "balanced": balanced_score(eff, f1),
           "accuracy": _wmean([(r.get("accuracy"), r.get("n_flows") or 0) for r in items]), "safety": None}
    lim = got[0]["limits"]
    if any(a[k] is None for a in got for k in ("missed", "n_attacks", "fe", "n_benign")) or any(v is None for v in lim.values()):
        return out
    na, nb = sum(a["n_attacks"] for a in got), sum(a["n_benign"] for a in got)
    miss = sum(a["missed"] for a in got) / na if na else None
    fe = sum(a["fe"] for a in got) / nb if nb else None
    valid = _wmean([(a["valid_rate"], r.get("n_flows") or 0) for a, r in zip(got, items)])
    out["safety"] = {"missed": miss, "false_alarms": fe, "valid_rate": valid, "limits": lim,
                     "pass": (miss is None or miss <= lim["max_missed_attack_rate"] + 1e-9)
                             and (fe is None or fe <= lim["max_false_escalation_rate"] + 1e-9)
                             and (valid is None or valid >= lim["min_valid_rate"] - 1e-9)}
    return out


def _ranked_rows(models: dict[str, list[tuple[str, dict]]], key: str) -> tuple[list[dict], str]:
    """The models of one setup, best first, and the measure they were ranked on. Without labels there is
    no Balanced score, so a Balanced ranking falls back to efficiency there."""
    rows = []
    for m, items in models.items():
        agg = {k: _wmean([(r.get(k), r.get("n_flows") or 0) for _, r in items]) for k in LEADERBOARD_SORTS.values()}
        rows.append({"model": m, "n_sessions": len(items), "n_flows": sum(r.get("n_flows") or 0 for _, r in items),
                     "sessions": [sid for sid, _ in items], **agg, **_pool_answers([r for _, r in items])})
    if key == "balanced" and all(r["balanced"] is None for r in rows):
        key = "saw_eff_composite_100"
    ranked = [r for r in rows if r.get(key) is not None]
    ranked.sort(key=lambda r: -r[key] if key in HIGHER_IS_BETTER else r[key])
    for i, r in enumerate(ranked, 1):
        r["rank"] = i
    return ranked + [dict(r, rank=None) for r in rows if r.get(key) is None], key


def _pooled(summaries: list[dict], key: str) -> list[dict]:
    """All own captures together: labelled lab sessions on the same GPU and settings but different
    captures, the newest run of each capture. Only models that answered every capture are ranked."""
    pools: dict[tuple, dict] = {}
    for s in summaries:                                    # newest first
        gk = setup_key(s)
        if gk is None or wrong_classes(s) or _demo(s) or not s.get("labelled") or s.get("class_scheme") != "lab-6":
            continue
        p = pools.setdefault(gk[1:], {"setup": _setup(s), "captures": {}})
        p["captures"].setdefault(gk[0], s)
    out = []
    for p in pools.values():
        sets = [(s, {m for m, r in (s.get("metrics") or {}).items() if r.get("answers")}) for s in p["captures"].values()]
        best: list[dict] = []
        want: set = set()
        for _, ms in sets:                                 # the largest set of models, then the most captures
            have = [s for s, x in sets if ms <= x]
            if ms and (len(ms), len(have)) > (len(want), len(best)):
                want, best = ms, have
        if len(best) < 2:
            continue
        models = {m: [(s["session_id"], s["metrics"][m]) for s in best] for m in (best[0].get("metrics") or {}) if m in want}
        rows, by = _ranked_rows(models, key)
        out.append({k: p["setup"][k] for k in ("gpu", "settings_fingerprint", "input_type", "input_format", "class_scheme",
                                               "labelled", "demo")}
                   | {"pooled": True, "prepared_set_sha256": None, "n_flows_per_session": sum(s.get("n_flows") or 0 for s in best),
                      "n_captures": len(best), "n_sessions": len(best), "sessions": [s["session_id"] for s in best],
                      "ranked_by": by, "rows": rows})
    return out


def leaderboard_s(summaries: list[dict], sort: str = "latency") -> dict[str, Any]:
    """Rows are ranked only inside their setup (same prepared-set hash, GPU and settings — the
    rule Compare uses); values are flow-weighted means over that setup's sessions."""
    key = LEADERBOARD_SORTS.get(sort, LEADERBOARD_SORTS["latency"])
    higher = key in HIGHER_IS_BETTER
    groups: dict[tuple, dict] = {}
    for s in summaries:
        gk = setup_key(s)
        if gk is None or wrong_classes(s):
            continue
        g = groups.setdefault(gk, {**_setup(s), "sessions": [], "models": {}})
        g["sessions"].append(s["session_id"])
        for m, row in (s.get("metrics") or {}).items():
            g["models"].setdefault(m, []).append((s["session_id"], row))
    out = []
    for g in groups.values():
        rows, by = _ranked_rows(g["models"], key)
        out.append({k: g[k] for k in ("prepared_set_sha256", "gpu", "settings_fingerprint", "input_type",
                                      "input_format", "class_scheme", "labelled", "demo")}
                   | {"n_flows_per_session": g["n_flows"], "n_sessions": len(g["sessions"]),
                      "sessions": g["sessions"], "ranked_by": by, "rows": rows})
    out.sort(key=lambda g: (g["demo"], -g["n_sessions"]))
    return {"sort": sort, "sort_metric": key, "higher_is_better": higher, "sorts": LEADERBOARD_SORTS, "groups": out,
            "not_ranked": not_ranked_s(summaries), "pooled": _pooled(summaries, key),
            "rule": "Models are ranked only against others on the same flows, GPU and settings. Values are "
                    "flow-weighted means over that setup's sessions."}


def leaderboard_overall_s(summaries: list[dict], by: str = "saw", include_demo: bool = False) -> dict[str, Any]:
    """Which model is #1 most often. Inside every setup with at least two scored models, each
    model is placed (1 + the number of models strictly better); a 1st place is a win. Across
    setups: wins, win rate and the mean share of rivals it beat. A count of stored results —
    no score is recomputed."""
    key = OVERALL_BY.get(by, OVERALL_BY["saw"])
    groups: dict[tuple, dict] = {}
    for s in summaries:
        gk = setup_key(s)
        if gk is None or wrong_classes(s) or (_demo(s) and not include_demo) or (key == "accuracy" and not s.get("labelled")):
            continue
        g = groups.setdefault(gk, {})
        for m, row in (s.get("metrics") or {}).items():
            g.setdefault(m, {"sessions": [], "pairs": []})
            g[m]["sessions"].append(s["session_id"])
            g[m]["pairs"].append((row.get(key), row.get("n_flows") or 0))
    stats: dict[str, dict] = {}
    used, single = 0, 0
    for g in groups.values():
        vals = {m: _wmean(x["pairs"]) for m, x in g.items()}
        vals = {m: v for m, v in vals.items() if v is not None}
        if len(vals) < 2:
            single += 1
            continue
        used += 1
        for m, v in vals.items():
            better = sum(1 for o in vals.values() if o > v)
            worse = sum(1 for o in vals.values() if o < v)
            st = stats.setdefault(m, {"model": m, "setups": 0, "wins": 0, "beaten": [], "sessions": []})
            st["setups"] += 1
            st["wins"] += 1 if better == 0 else 0
            st["beaten"].append(worse / (len(vals) - 1))
            st["sessions"] += [x for x in g[m]["sessions"] if x not in st["sessions"]]
    rows = []
    for st in stats.values():
        acc = 0.0
        for b in st["beaten"]:
            acc += b
        rows.append({"model": st["model"], "wins": st["wins"], "setups": st["setups"],
                     "win_rate": st["wins"] / st["setups"], "rivals_beaten": acc / len(st["beaten"]),
                     "n_sessions": len(st["sessions"]), "few_data": st["setups"] < 2})
    rows.sort(key=lambda r: (-r["wins"], -r["win_rate"], -r["rivals_beaten"], r["model"]))
    for i, r in enumerate(rows, 1):
        r["rank"] = i
    return {"by": by, "metric": key, "bys": OVERALL_BY, "include_demo": include_demo, "n_setups": used,
            "n_setups_single_model": single, "rows": rows,
            "rule": "Counted inside each setup (same flows, GPU and settings) with 2+ models: a win is 1st "
                    "place there. Rivals beaten = the share of the other models it placed above, averaged "
                    "over its setups."}


def leaderboard(entries: list[tuple[dict, dict]], sort: str = "latency") -> dict[str, Any]:
    """entries: (job, result) of finished sessions."""
    return leaderboard_s([cp_summary(j, r) for j, r in entries], sort)


def leaderboard_overall(entries: list[tuple[dict, dict]], by: str = "saw", include_demo: bool = False) -> dict[str, Any]:
    return leaderboard_overall_s([cp_summary(j, r) for j, r in entries], by, include_demo)


# ---------------------------------------------------------------------------
# HTTP routes
# ---------------------------------------------------------------------------
def _benchmark_jobs(mgr) -> list[dict]:
    """The benchmark jobs the caller may read, newest first (with a control plane: a user's own, an
    admin everyone's; runtoken.may_read). The rankings and comparisons below use only these."""
    from . import runtoken
    return [j for j in reversed(mgr._all()) if (j.get("kind") or "benchmark") == "benchmark" and runtoken.may_read(j)]


def _result(mgr, job: dict) -> Optional[dict]:
    if job.get("status") != "done":
        return None
    try:
        return mgr.result(job["job_id"])
    except Exception:  # noqa: BLE001 — a missing/broken results file shows as no data
        return None


def register_sessions(app, get_manager) -> None:
    """GET /api/sessions, /api/sessions/<id>, /api/compare?a=&b=, /api/leaderboard?sort=.
    Read-only; with a control plane they need a read token (access.py) — and the app reads
    persisted sessions from the control plane instead (they survive the GPU being off)."""
    from flask import jsonify, request

    from .jobs import JobError

    def fail(e: JobError):
        return jsonify({"error": str(e), "code": e.code}), e.status

    @app.route("/api/sessions", methods=["GET"])
    def sessions_list():
        mgr = get_manager()
        status = (request.args.get("status") or "").strip().lower()
        itype = (request.args.get("input") or "").strip().upper()
        q, tag = (request.args.get("q") or "").strip(), (request.args.get("tag") or "").strip()
        try:
            limit = max(1, min(200, int(request.args.get("limit", 50))))
        except ValueError:
            limit = 50
        try:                                          # pages: offset into the filtered, newest-first list
            offset = max(0, int(request.args.get("offset", 0)))
        except ValueError:
            offset = 0
        rows, skipped, more = [], 0, False
        for j in _benchmark_jobs(mgr):
            prep = None
            if j.get("after_prepare") and not j.get("run_dir"):
                try:
                    prep = mgr._load(j["after_prepare"])
                except JobError:
                    prep = None
            r = session_summary(j, _result(mgr, j), prep)
            if status and r["status"].lower() != status:
                continue
            if (q or tag) and not matches(r, q, tag):
                continue
            r["can_edit"] = True                     # no control plane: one user (the Worker checks owners)
            if itype and (r["input_type"] or "") != itype:
                continue
            if skipped < offset:
                skipped += 1
                continue
            if len(rows) >= limit:
                more = True
                break
            rows.append(r)
        return jsonify({"sessions": rows, "statuses": ["Done", "Demo", "Running", "Failed"],
                        "next_offset": offset + len(rows) if more else None})

    @app.route("/api/sessions/<job_id>", methods=["GET"])
    def session_one(job_id):
        mgr = get_manager()
        from . import runtoken
        try:
            job = mgr.get(job_id)
        except JobError as e:
            return fail(e)
        if (job.get("kind") or "benchmark") != "benchmark" or not runtoken.may_read(job):
            return fail(JobError(f"no such session: {job_id}", "not_found", 404))
        out = session_summary(job, _result(mgr, job))
        out["identity"] = identity(job, _result(mgr, job)) if job.get("status") == "done" else None
        out["can_delete"] = out["can_edit"] = True          # no control plane: one user (it checks owners)
        return jsonify(out)

    @app.route("/api/sessions/<job_id>", methods=["PATCH"])
    def session_annotate(job_id):
        """Name, notes and tags (no control plane; with one, the control plane serves this and the backend
        refuses writes it does not know — access.required)."""
        mgr = get_manager()
        try:
            job = mgr.get(job_id)
            if (job.get("kind") or "benchmark") != "benchmark":
                raise JobError(f"{job_id} is not a benchmark session", "not_found", 404)
            c = clean_annotations(request.get_json(silent=True) or {})
            if c:
                mgr._update(job_id, **c)
        except JobError as e:
            return fail(e)
        return jsonify(session_summary(mgr.get(job_id), _result(mgr, mgr.get(job_id))))

    @app.route("/api/compare", methods=["GET"])
    def sessions_compare():
        mgr = get_manager()
        a, b = request.args.get("a", ""), request.args.get("b", "")
        if not a or not b or a == b:
            return fail(JobError("pick two different sessions (?a=<id>&b=<id>)", "bad_request", 400))
        from . import runtoken
        try:
            ja, jb = mgr.get(a), mgr.get(b)
            if not (runtoken.may_read(ja) and runtoken.may_read(jb)):
                raise JobError("no such session", "not_found", 404)
            ra, rb = mgr.result(a), mgr.result(b)
        except JobError as e:
            return fail(e)
        if "per_model" not in ra or "per_model" not in rb:
            return fail(JobError("both must be finished benchmark sessions", "bad_request", 400))
        return jsonify(compare(ja, ra, jb, rb))

    def _sessions_info(mgr, ss: list[dict]) -> dict[str, dict]:
        """Per session in a ranking: whose, its name, when it finished, its measured rows (the
        control plane sends the same), so the Leaderboard can show the sessions behind a model."""
        out = {}
        for x in ss:
            try:
                j = mgr.get(x["session_id"])
            except JobError:
                j = {}
            u = j.get("user") if isinstance(j.get("user"), dict) else {}
            out[x["session_id"]] = {"owner": u.get("uname"), "title": j.get("title") or "", "run_name": x.get("run_name"),
                                    "finished_at": x.get("finished_at") or x.get("created_at"), "gpu": x.get("gpu"),
                                    "metrics": x.get("metrics") or {}, "variant": x.get("variant")}
        return out

    def _summaries(mgr) -> list[dict]:
        out = []
        for j in _benchmark_jobs(mgr):
            r = _result(mgr, j)
            if r and "per_model" in r:
                out.append(cp_summary(j, r))
        return out

    @app.route("/api/compare/candidates", methods=["GET"])
    def compare_candidates():
        mgr = get_manager()
        sid = request.args.get("session", "")
        allsum = _summaries(mgr)
        target = next((x for x in allsum if x["session_id"] == sid), None)
        if target is None:
            return fail(JobError("pick a finished benchmark session", "bad_request", 400))
        return jsonify(comparable_s(target, allsum))

    @app.route("/api/compare/merged", methods=["GET"])
    def compare_merged():
        mgr = get_manager()
        ids = [x for x in (request.args.get("sessions") or "").split(",") if x]
        if len(ids) < 2 or len(set(ids)) != len(ids) or len(ids) > 20:
            return fail(JobError("pick 2 to 20 different sessions (?sessions=a,b,…)", "bad_request", 400))
        byid = {x["session_id"]: x for x in _summaries(mgr)}
        if any(i not in byid for i in ids):
            return fail(JobError("every session must be a finished benchmark session", "bad_request", 400))
        out = compare_many_s([byid[i] for i in ids])
        if out.get("error"):
            return jsonify({"error": "These sessions do not share the same flows, GPU and settings.", "code": "not_same_setup",
                            "differs": out["differs"]}), 400
        return jsonify(out)

    @app.route("/api/leaderboard", methods=["GET"])
    def sessions_leaderboard():
        mgr = get_manager()
        view = request.args.get("view", "per_setup")
        if view == "overall":
            by = request.args.get("by", "saw")
            if by not in OVERALL_BY:
                return fail(JobError(f"by must be one of {sorted(OVERALL_BY)}", "bad_request", 400))
            return jsonify(leaderboard_overall_s(_summaries(mgr), by, request.args.get("demo") == "1"))
        if view != "per_setup":
            return fail(JobError("view must be per_setup or overall", "bad_request", 400))
        sort = request.args.get("sort", "latency")
        if sort not in LEADERBOARD_SORTS:
            return fail(JobError(f"sort must be one of {sorted(LEADERBOARD_SORTS)}", "bad_request", 400))
        ss = _summaries(mgr)
        return jsonify({**leaderboard_s(ss, sort), "sessions_info": _sessions_info(mgr, ss)})
