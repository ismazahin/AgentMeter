"""One-to-two-page PDF benchmark report for a finished service run (Phase 42).

Every number is read VERBATIM from the job's session_results.json (plus the
run's own input.json / selection_audit.json for the rule-base section, which
session_results.json does not carry). Nothing is recomputed. The verdict is the
session's own `relative_comparison.verdict` / `comparison.statement`; the
recommendation text reuses brief.recommendation() / brief.optimisation_hint(),
the parity-tested mirror of web/report.js.

Framing: a resource-efficiency benchmark of LLM agents doing a SOC workload (classifying
network flows), not a threat-detection product and not a deployment sign-off. Scores are
efficiency-only; agreement with reference labels is reported as a validity check of the output.
"""
from __future__ import annotations

import io
from datetime import datetime, timezone
from typing import Any, Optional

from . import brief
from ..pipeline.triage import effective_gate

# Characters outside the PDF base fonts' WinAnsi set -> safe equivalents.
_SAFE = {"→": "->", "←": "<-", "≥": ">=", "≤": "<=", "≠": "!=", "×": "x", "�": "?",
         "✓": "yes", "✗": "no", "…": "...", "≈": "~", "µ": "u"}


def _safe(text: Any) -> str:
    s = "" if text is None else str(text)
    for k, v in _SAFE.items():
        s = s.replace(k, v)
    return s.encode("cp1252", "replace").decode("cp1252")


def _x(text: Any) -> str:
    """Safe + escaped for reportlab Paragraph markup."""
    return _safe(text).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def fmt_time(v) -> str:
    if v is None:
        return "-"
    return f"{v * 1000:.{2 if v < 0.01 else 1}f} ms" if v < 1 else f"{v:.2f} s"


def fmt_int(v) -> str:
    return "-" if v is None else f"{v:,.0f}"


def fmt_mb(v) -> str:
    return "not measured" if v is None else f"{v:,.0f} MB"


def fmt_pct(v) -> str:
    return "-" if v is None else f"{v * 100:.1f}%"


_GATE_NAMES = {"missed_attack_rate": "missed attacks", "false_escalation_rate": "false escalations",
               "valid_rate": "valid answers"}


def gate_text(g: Optional[dict]) -> str:
    na = " (" + ", ".join(_GATE_NAMES.get(k, k) for k in g.get("not_applicable") or []) + ": no such flow reached the model)" \
        if g and g.get("passed") is True and g.get("not_applicable") else ""
    if not g:
        return "-"
    if g.get("passed") is True:
        return "passes" + na
    if g.get("passed") is False:
        return "fails: " + ", ".join(_GATE_NAMES.get(k, k) for k in g.get("failed") or [])
    return "not checked"


def gate_line(res: dict[str, Any]) -> Optional[str]:
    """One sentence on the triage gate: which models may be recommended for triage at all."""

    pm = [{**m, "gate": effective_gate(m)} for m in ((res.get("triage") or {}).get("per_model") or []) if m.get("gate")]
    if not pm:
        return None
    fail = [m for m in pm if m["gate"]["passed"] is False]
    ok = [m["model"] for m in pm if m["gate"]["passed"] is True]
    if not fail and not ok:
        return "Triage gate not checked: missed attacks and false escalations need labelled input."
    parts = []
    if ok:
        parts.append(f"passes the triage gate: {', '.join(ok)}")
    if fail:
        parts.append("not recommended for triage as-is (fails the gate): "
                     + "; ".join(f"{m['model']} ({gate_text(m['gate'])[7:]})" for m in fail))
    return "Triage gate - " + "; ".join(parts) + ". The gate does not change the efficiency ranking."


def recommendation_lines(res: dict[str, Any]) -> dict[str, Any]:
    """Plain-language recommendation from the session's own verdicts + report.js logic."""
    s, rel, cmp_ = res["session"], res.get("relative_comparison"), res.get("comparison")
    labelled = bool(s.get("accuracy_available"))
    by_label = {m["db_label"]: m["model"] for m in res["per_model"]}
    to_label = {m["model"]: m["db_label"] for m in res["per_model"]}

    # Which model leads on resource efficiency: the head-to-head verdict (2 models),
    # never an arbitrary SAW rank-1 inside a tie.
    lines: list[str] = []
    lead: Optional[str] = None
    if rel:
        ev = rel["efficiency_verdict"]
        n = len(rel["models"])
        if ev["verdict"] == "more_efficient" and n > 2:
            lead = ev["model"]
            lines.append(f"{lead} is the most resource-efficient of the {n} models on this input "
                         f"(more efficient than each of the other {n - 1} in its head-to-head comparison).")
        elif ev["verdict"] == "more_efficient":
            lead = ev["model"]
            other = next(m for m in rel["models"] if m != lead)
            lines.append(f"{lead} is the more resource-efficient of the two models on this input "
                         f"(it wins on {len(ev['wins'][lead])} efficiency metric(s) and loses none to {other}).")
        elif ev["verdict"] == "mixed" and n > 2:
            lines.append(f"No model is more resource-efficient than all the others: the {n} models each win "
                         "on different efficiency metrics or pairs (see the comparison table) - choose by "
                         "the resource you are most constrained on.")
        elif ev["verdict"] == "mixed":
            a, b = rel["models"]
            lines.append(f"Neither model is more resource-efficient overall: {a} and {b} each win on "
                         "different efficiency metrics (see the comparison table) - choose by the resource "
                         "you are most constrained on.")
        else:
            lines.append(("The two models are" if n == 2 else f"The {n} models are") + " equally resource-efficient "
                         "on this input: every efficiency difference is within the tie threshold or not "
                         "statistically significant.")
    else:
        m = res["per_model"][0]
        e = m.get("saw_efficiency_only") or m["saw"]
        lines.append(f"Single-model run: {m['model']} scored SAW {e['composite_100']} on efficiency "
                     f"({e['tier']}). Add a second model for a head-to-head comparison.")

    # report.js recommendation(): ranked by the head-to-head leader when there is one,
    # otherwise by the SAW table; its headline is used only when SAW has a clear top.
    ranked = None
    # the efficiency-only SAW's top (comparison.more_resource_efficient), never the accuracy-weighted one
    saw_top = ((cmp_ or {}).get("more_resource_efficient") or {}).get("model")
    if lead:
        rows = (efficiency_view(res).get("phase8") or {}).get("saw_table") or []
        ranked = [{"model": to_label[lead]}] + [{"model": r["model"]} for r in rows
                                                if r["model"] != to_label[lead]]
    elif rel and saw_top in (None, "tie"):
        # No clear leader anywhere: rank-1 inside a SAW tie is arbitrary, so give
        # recommendation() no top model -> it names none (same behaviour in report.js).
        ranked = [{"model": None}]
    rec = brief.recommendation(efficiency_view(res), ranked=ranked)
    if rec["headline"] and (lead or saw_top not in (None, "tie")):
        lines.append(_relabel(rec["headline"], by_label))

    lines.append(_relabel(rec["caveat"], by_label) if rec["allCritical"] else rec["caveat"])
    # Output validity — the workload's answers are checked, never ranked.
    rl = {m["model"]: m for m in ((res.get("output_reliability") or {}).get("per_model") or [])}
    if rl:
        lines.append("Output validity: " + ", ".join(f"{m} {fmt_pct(r.get('valid_rate'))} usable answers" for m, r in rl.items())
                     + ". Triaging the flows is the workload the agents perform; this report measures what "
                       "that work costs and does not evaluate threat detection.")
    ids = res.get("ids")
    if ids:
        lines.append((f"IDS gate: {ids['n_alerts']} of the upload's {ids['n_flows_in']} flows flagged, {ids.get('n_triaged')} of them "
                      f"triaged by the LLM ({fmt_pct(ids.get('llm_calls_saved_share'))} of LLM calls saved)" if ids.get("sampled") else
                      f"IDS gate: {ids['n_alerts']} of {ids['n_flows_in']} flows flagged and triaged by the LLM "
                      f"({fmt_pct(ids.get('llm_calls_saved_share'))} of LLM calls saved)")
                     + (f"; IDS recall {fmt_pct((ids.get('ids') or {}).get('recall'))}" if ids.get("labelled") else "")
                     + ". The efficiency results above are per alert triaged.")
    gl = gate_line(res)
    if gl:
        lines.append(gl)
    if not labelled:
        lines.append("No reference labels: the reference-label check is skipped; efficiency and validity are "
                     "measured as usual.")

    hint = brief.optimisation_hint(res, to_label.get(lead) if lead else None)
    return {"lines": lines, "hint": _relabel(hint["text"], by_label) if hint["text"] else ""}


def _relabel(text: str, by_label: dict[str, str]) -> str:
    """DB labels (e.g. 'mock:mock-a') -> the model names the user picked."""
    for db, name in sorted(by_label.items(), key=lambda kv: -len(kv[0])):
        if db != name:
            text = text.replace(db, name)
    return text


def efficiency_view(res: dict[str, Any]) -> dict[str, Any]:
    """The session with its stored efficiency-only SAW as `phase8` (as the app shows it)."""
    e = res.get("phase8_efficiency_only") or {}
    if not e.get("weights"):
        return res
    out = dict(res)
    out["phase8"] = {**(res.get("phase8") or {}), "weights": e["weights"],
                     "saw_table": e.get("saw_table") or (res.get("phase8") or {}).get("saw_table")}
    return out


def _setup_text(res: dict[str, Any]) -> str:
    from .experiment import setup_text
    return setup_text((res.get("session") or {}).get("variant"))


def weights_used_text(res: dict[str, Any]) -> str:
    """Phase 47: the SAW weights of the scores shown (efficiency only: latency, VRAM, tokens)."""
    w = (efficiency_view(res).get("phase8") or {}).get("weights") or {}
    if not w:
        return ""
    parts = " · ".join(f"{k} {float(v):.2f}" for k, v in w.items() if k != "accuracy")
    return (f"SAW weights used for these scores: {parts} (efficiency only; agreement with reference labels is a "
            "validity check, not a criterion). Weight presets in the app re-rank in the view only; they never change a stored score.")


def build_report_pdf(res: dict[str, Any], *, job: Optional[dict] = None,
                     input_meta: Optional[dict] = None, audit: Optional[dict] = None,
                     prepared: Optional[dict] = None, decision: Optional[dict] = None) -> bytes:
    from reportlab.lib import colors
    from reportlab.lib.enums import TA_LEFT
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
    from reportlab.lib.units import mm
    from reportlab.platypus import (KeepTogether, Paragraph, SimpleDocTemplate, Spacer, Table,
                                    TableStyle)

    s = res["session"]
    rel = res.get("relative_comparison")
    cmp_ = res.get("comparison")
    labelled = bool(s.get("accuracy_available"))
    mock = s.get("provider") == "mock"
    pm = res["per_model"]
    names = [m["model"] for m in pm]
    input_meta = input_meta or {}
    audit = audit or {}
    prepared = prepared or {}           # manifest.json prepared_set block (Phase 43b), if any
    run_name = (job or {}).get("run_name") or s.get("run_dir", "").rstrip("/").split("/")[-1]
    generated = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")

    ss = getSampleStyleSheet()
    ink, muted, line = colors.HexColor("#0a0a0a"), colors.HexColor("#5b5b63"), colors.HexColor("#d4d4d8")
    st = {
        "title": ParagraphStyle("t", parent=ss["Title"], fontName="Times-Roman", fontSize=21, leading=25,
                                alignment=TA_LEFT, spaceAfter=2, textColor=ink),
        "sub": ParagraphStyle("s", parent=ss["Normal"], fontSize=8.5, leading=11, textColor=muted),
        "h": ParagraphStyle("h", parent=ss["Heading2"], fontName="Times-Roman", fontSize=13.5,
                            leading=17, spaceBefore=9, spaceAfter=4, textColor=ink),
        "p": ParagraphStyle("p", parent=ss["Normal"], fontSize=9, leading=12.2, textColor=ink),
        "verdict": ParagraphStyle("v", parent=ss["Normal"], fontName="Times-Roman", fontSize=12,
                                  leading=15.5, textColor=ink, spaceAfter=4),
        "small": ParagraphStyle("sm", parent=ss["Normal"], fontSize=7.8, leading=10, textColor=muted),
        "cell": ParagraphStyle("c", parent=ss["Normal"], fontSize=8, leading=10),
        "banner": ParagraphStyle("b", parent=ss["Normal"], fontSize=8.8, leading=11.5,
                                 textColor=colors.HexColor("#8a1c1c")),
    }
    P = lambda t, k="p": Paragraph(_x(t), st[k])                    # noqa: E731
    Pm = lambda markup, k="p": Paragraph(markup, st[k])             # noqa: E731

    def table(rows, widths, num_cols=(), head=True):
        data = [[c if not isinstance(c, str) else Paragraph(_x(c), st["cell"]) for c in r] for r in rows]
        t = Table(data, colWidths=widths, repeatRows=1 if head else 0, hAlign="LEFT")
        style = [("FONTSIZE", (0, 0), (-1, -1), 8), ("VALIGN", (0, 0), (-1, -1), "TOP"),
                 ("LINEBELOW", (0, 0), (-1, -1), 0.4, line),
                 ("TOPPADDING", (0, 0), (-1, -1), 2.5), ("BOTTOMPADDING", (0, 0), (-1, -1), 2.5),
                 ("LEFTPADDING", (0, 0), (-1, -1), 3), ("RIGHTPADDING", (0, 0), (-1, -1), 3)]
        if head:
            style += [("TEXTCOLOR", (0, 0), (-1, 0), muted), ("LINEBELOW", (0, 0), (-1, 0), 0.8, ink)]
        t.setStyle(TableStyle(style))
        return t

    W = A4[0] - 30 * mm
    story: list = []
    story.append(P("AgentMeter — Benchmark Report", "title"))
    story.append(P(f"Run {run_name}  ·  generated {generated}  ·  session run id {s.get('run_id')}"
                   + (f"  ·  job {job['job_id']}" if job else ""), "sub"))
    story.append(P("Resource-efficiency benchmark of LLM agents performing a SOC workload (triaging network "
                   "flows). The answers are checked for validity, not evaluated as threat detection.",
                   "sub"))
    env = res.get("environment") or {}
    if env:
        if env.get("provider") == "real":
            mem = f", {env['gpu_vram_total_mb'] / 1024:.0f} GB" if env.get("gpu_vram_total_mb") else ""
            story.append(P(f"Measured on: REAL GPU {env.get('gpu_name') or 'unknown'}{mem}; NVIDIA driver "
                           f"{env.get('driver_version') or '-'}, CUDA {env.get('cuda_runtime_version') or '-'}; "
                           f"torch {env.get('torch') or '-'}, transformers {env.get('transformers') or '-'}, "
                           f"bitsandbytes {env.get('bitsandbytes') or '-'}; provider real ({_setup_text(res)}); "
                           f"host {env.get('host') or '-'}.", "sub"))
        else:
            story.append(P("Measured on: no GPU — provider mock (demo).", "sub"))
    if mock:
        story.append(Spacer(1, 4))
        story.append(P("DEMO RUN — mock provider: a deterministic heuristic, not a language model. "
                       "The numbers below demonstrate the report, they are not model measurements.", "banner"))

    # --- input ---------------------------------------------------------------------------------
    story.append(P("Input", "h"))
    fm = s.get("feature_match") or {}
    kv = [
        ["Source", f"{str(s.get('source_type', '')).upper()}  ({input_meta.get('source_file', '-')})"],
        ["Labels", "Labelled -> efficiency + reference-label validity check" if labelled else "Unlabelled -> efficiency + validity"],
        ["Candidate pool (after sampling + validation)", fmt_int(input_meta.get("rows_total"))],
        ["Flows selected and benchmarked", fmt_int(s.get("n_flows"))],
        ["Labels the label agent chooses from",
         f"{s.get('class_scheme')}: {', '.join(s.get('class_set') or [])}"],
        ["Feature match", f"{fm.get('status', '-')}" + (f" - {fm['note']}" if fm.get("note") else "")],
        ["Selection mode", str(s.get("selection_mode") or "-").replace("_", " ")],
    ]
    samp = prepared.get("sampling") or {}
    if samp.get("description"):
        kv.append(["Sampling", samp["description"]
                   + (f"; pool: {samp['pool_method']}" if samp.get("pool_capped") else "")])
    if prepared.get("id"):
        kv.append(["Prepared set", prepared["id"]])
    cc = prepared.get("class_counts") or {}
    lost = (cc.get("lost_in_sampling") or []) + (cc.get("lost_in_selection") or [])
    if cc.get("available"):
        kv.append(["Classes absent after sampling", ", ".join(lost) if lost else "none"])
    story.append(table(kv, [52 * mm, W - 52 * mm], head=False))

    # --- labelled captures (Phase 7): provenance and the data set --------------------------------
    prov = res.get("data_provenance")
    if prov:
        cap, ver, ids = prov.get("capture") or {}, prov.get("versions") or {}, prov.get("ids") or {}
        from ..ingest.lab import class_with_technique
        story.append(P("Data provenance (own capture)", "h"))
        pk = [
            ["Capture", prov.get("lab_run_id") or "-"],
            ["Classes", ", ".join(class_with_technique(c) for c in (prov.get("scenario_set") or [])) or "benign only"],
            ["Captured", (f"{cap.get('start')} to {cap.get('end')}" if cap.get("start") else "-")],
            ["Packets", fmt_int(cap.get("packets")) + (f", {fmt_int(cap.get('dropped'))} dropped" if cap.get("dropped") else ", none dropped")],
        ]
        if cap.get("laptop_cpu_mean") is not None:               # the earlier laptop lab only
            pk.append(["Laptop CPU during capture", fmt_pct(cap.get("laptop_cpu_mean"))])
        if ver.get("suricata") or ver.get("et_open_rules"):
            pk.append(["Suricata", (ver.get("suricata") or "-") + (f", ET Open {ver['et_open_rules']}" if ver.get("et_open_rules") else "")])
        if ver.get("nginx") or ver.get("juice_shop"):
            pk.append(["Nginx / Juice Shop", (ver.get("nginx") or "-") + " / " + (ver.get("juice_shop") or "-")])
        pk.append(["IDS model", (ids.get("version") or "-") + (" (demo)" if ids.get("demo") else "")])
        story.append(table(pk, [52 * mm, W - 52 * mm], head=False))
    ds = res.get("lab_dataset")
    if ds:
        det = ds.get("detectors") or {}
        det_line = ", ".join(f"{fmt_int(det[k])} {k}" for k in ("rf", "suricata", "both") if det.get(k)) or "-"
        story.append(P("Data set (flows the agents triaged)", "h"))
        story.append(P(f"A flow is an alert when the IDS Random Forest flags it or Suricata raises an alert: {det_line}.", "small"))
        cls = ds.get("classes") or {}
        if cls:
            rows = [["Class", "Flows"]] + [[k, fmt_int(cls[k])] for k in sorted(cls, key=lambda x: -cls[x])]
            story.append(table(rows, [60 * mm, 30 * mm]))
        excl = ds.get("excluded") or {}
        excl_rows = [[k.replace("_", " "), fmt_int(excl[k])] for k in sorted(excl, key=lambda x: -excl[x]) if excl[k]]
        if excl_rows:
            story.append(P(f"{fmt_int(ds.get('excluded_total'))} flow(s) excluded from labelling (no trustworthy class), never benchmarked:", "small"))
            story.append(table([["Excluded", "Flows"]] + excl_rows, [60 * mm, 30 * mm]))
        gdet = (ds.get("gate") or {}).get("detectors") or {}
        drows = [[nm, fmt_int(gdet[k].get("flagged")), fmt_pct(gdet[k].get("recall")), fmt_pct(gdet[k].get("precision")), fmt_pct(gdet[k].get("false_positive_rate"))]
                 for k, nm in (("rf", "Random Forest"), ("suricata", "Suricata"), ("combined", "Either (the gate)")) if isinstance(gdet.get(k), dict)]
        if drows:
            story.append(P("How each detector did (against the held-out labels, attack vs benign):", "small"))
            story.append(table([["Detector", "Flagged", "Recall", "Precision", "False alarms"]] + drows, [40 * mm, 24 * mm, 22 * mm, 24 * mm, 26 * mm]))

    rules = audit.get("rules") or []
    if rules:
        story.append(P("Flow selection (rule-base)", "h"))
        story.append(P(f"{len(audit.get('rules_fired') or [])} of {len(rules)} rules fired; "
                       f"{fmt_int(audit.get('selected'))} of {fmt_int(audit.get('total_flows'))} flows selected "
                       f"(budget {fmt_int(audit.get('max_flows'))}).", "small"))
        rr = [["Rule", "Type", "Fired", "Flows admitted"]]
        for r in rules:
            constraint = r.get("kind") == "constraint"
            rr.append([r["id"], "constraint" if constraint else r["type"],
                       "yes" if r.get("fired") else ("disabled" if not r.get("enabled", True) else "no"),
                       "-" if constraint else fmt_int(r.get("admitted"))])
        story.append(table(rr, [52 * mm, 38 * mm, 22 * mm, 30 * mm]))

    # --- models ----------------------------------------------------------------------------------
    story.append(P("Models evaluated", "h"))
    story.append(P("; ".join(f"{m['model']}" + ("" if m.get("canonical") else " (extra model, not in the validated baseline)")
                             for m in pm)
                   + f".  Provider {s.get('provider')}, hardware {s.get('hardware')}, quantisation {s.get('quant')}; "
                     "executed sequentially, one model at a time.", "p"))

    # --- comparison table --------------------------------------------------------------------------
    story.append(P("Per-metric comparison", "h"))
    if rel:
        rows = [["Metric"] + names + ["Winner" if len(names) == 2 else "Best"]]
        for m in [x for x in rel["metrics"] if x["metric"] != "accuracy"]:       # efficiency metrics only
            f = fmt_time if m["metric"] == "mean_latency_s" else \
                fmt_mb if m["metric"] == "mean_peak_vram_mb" else fmt_int
            if not m["available"]:
                win = "not available"
            elif m["winner"] == "tie":
                win = "tie" + (f" ({m['note']})" if m.get("note") else "")
            else:
                win = f"{m['winner']} - {m['pct_better']}% better"
            label = m["label"] + (" (working VRAM, excludes model weights)" if m["metric"] == "mean_peak_vram_mb" else "")
            if m.get("runner_up") and m["winner"] not in (None, "tie"):
                win += f" than {m['runner_up']}"
            rows.append([label] + [f(m["values"][x]) for x in names] + [win])
        col = (W - 44 * mm - 40 * mm) / len(names)
        story.append(table(rows, [44 * mm] + [col] * len(names) + [40 * mm]))
    memrows = {r["model"]: r for r in ((res.get("memory") or {}).get("per_model") or [])}
    rl = {r["model"]: r for r in ((res.get("output_reliability") or {}).get("per_model") or [])}
    hdr = ["Model", "Latency/flow", "p95", "Tokens/flow", "Working VRAM (excl. weights)", "Total peak VRAM",
           "Valid answers", "SAW (efficiency)"]
    rows = [hdr]
    for m in pm:
        e = m["efficiency"]["end_to_end"]
        rows.append([m["model"], fmt_time(e["mean_latency_s"]), fmt_time(e["p95_latency_s"]),
                     fmt_int(e["mean_tokens_per_flow"]), fmt_mb(e["mean_peak_vram_mb"]),
                     fmt_mb((memrows.get(m["model"]) or {}).get("total_peak_mb"))]
                    + [fmt_pct((rl.get(m["model"]) or {}).get("valid_rate")),
                       f"{m['saw_efficiency_only']['composite_100']} {m['saw_efficiency_only']['tier']}"])
    widths = [W - 7 * 19 * mm] + [19 * mm] * 7
    story.append(Spacer(1, 5))
    story.append(table(rows, widths))
    wu = weights_used_text(res)
    if wu:
        story.append(P(wu, "small"))

    # --- verdict -----------------------------------------------------------------------------------
    verdict = [P("Verdict", "h"),
               P(rel["verdict"] if rel else "Single-model run - no head-to-head comparison.", "verdict")]
    if cmp_:
        verdict.append(Pm("<b>Absolute SAW</b> (scored against fixed L4-study targets): " + _x(cmp_["statement"])
                        + "  Composites: " + _x(", ".join(f"{m['model']} {m['saw']['composite_100']} "
                                                          f"({m['saw']['tier']})" for m in pm)) + ".", "small"))
    story.append(KeepTogether(verdict))

    # --- recommendation ----------------------------------------------------------------------------
    rec = recommendation_lines(res)
    block = [P("Recommendation", "h")] + [P(l) for l in rec["lines"]]
    if rec["hint"]:
        block.append(P(rec["hint"], "small"))
    story.append(KeepTogether(block))

    # --- rule-base stage 3: measured verdict + external Hugging Face context --------------------
    s3 = res.get("recommendation_stage3")
    if s3:
        story.append(P("Recommendation — stage 3 (measured result + external model context)", "h"))
        story.append(P("Measured head-to-head verdict: " + str((s3.get("verdict") or {}).get("text") or "-")))
        mstat = s3.get("metadata_status")
        if s3.get("notes"):
            for n in s3["notes"]:
                story.append(P(f"- [{n['rule']}] {n['note']}  (source: {', '.join(n.get('sources') or [])}"
                               + (f"; {n['source_url']}, fetched {n['fetched_at']}" if n.get("fetched_at") else "")
                               + ")", "p"))
        else:
            story.append(P("No context rule fired" + ("" if mstat == "ok" else
                           f" (Hugging Face metadata {mstat}: the metadata rules had no data)") + ".", "p"))
        story.append(P("External metadata adds context only: it never changes any score, rank, SAW value "
                       f"or the verdict above. Rule set: {s3.get('rulebase')}.", "small"))
        rows = [["Rule", "Model", "Condition", "Result", "Source", "Fetched at"]]
        for r in s3.get("rules") or []:
            rows.append([r["rule"], r["model"].split("/")[-1], r["condition"],
                         r["result"] + ("" if r["result"] != "no_data" else f" ({r['detail']})"),
                         ", ".join(r.get("sources") or []), r.get("fetched_at") or "-"])
        story.append(P("Rules fired", "h"))
        story.append(table(rows, [28 * mm, 26 * mm, 46 * mm, 30 * mm, 24 * mm, W - 154 * mm]))

    # --- Phase 46: additive analyses (read verbatim from session_results.json) ---------------------
    short = lambda m: str(m).split("/")[-1]                          # noqa: E731
    ag = res.get("agents")
    if ag:
        story.append(P("Agents — per-agent breakdown", "h"))
        rows = [["Model", "Agent", "Latency", "Share", "Tokens in / out", "Token share", "Working VRAM (excl. weights)", "Failures"]]
        for m in ag.get("per_model") or []:
            for a in m.get("agents") or []:
                f = a.get("failures") or {}
                fl = [f"{f.get('empty_output', 0)} empty"]
                if f.get("hit_token_cap") is not None:
                    fl.append(f"{f['hit_token_cap']} at cap")
                if f.get("unparseable_label") is not None:
                    fl.append(f"{f['unparseable_label']} unparseable")
                rows.append([short(m["model"]), a["agent"], fmt_time(a.get("mean_latency_s")),
                             fmt_pct(a.get("latency_share")),
                             f"{fmt_int(a.get('mean_input_tokens'))} / {fmt_int(a.get('mean_output_tokens'))}",
                             fmt_pct(a.get("token_share")), fmt_mb(a.get("mean_peak_vram_mb")), ", ".join(fl)])
        story.append(table(rows, [30 * mm, 16 * mm, 18 * mm, 14 * mm, 26 * mm, 18 * mm, 24 * mm, W - 146 * mm]))
        for m in ag.get("per_model") or []:
            o = m.get("overhead") or {}
            story.append(P(f"{short(m['model'])}: agentic overhead (estimate) {fmt_int(o.get('handoff_tokens_per_flow'))} "
                           f"hand-off tokens per flow = {fmt_pct(o.get('handoff_share_of_total'))} of all tokens "
                           f"({fmt_pct(o.get('handoff_share_of_input'))} of input).", "small"))
        story.append(P("Agentic overhead is an estimate: the output tokens of earlier agents that each later prompt "
                       "re-sends, counted from the recorded output-token numbers, not by re-tokenising the prompts.", "small"))
        story.append(P((ag.get("notes") or {}).get("overhead", "") + " " +
                       (ag.get("notes") or {}).get("failures", ""), "small"))

    ce = res.get("cost_energy")
    if ce:
        story.append(P("Cost and energy", "h"))
        rows = [["Model", "Cost / 1,000 flows", "Energy / flow (whole board)", "Energy / flow (net of idle)",
                 "Energy / 1,000 flows", "Mean / idle power"]]
        for r in ce.get("per_model") or []:
            cost = (f"${r['cost_per_1k_flows_usd']:.4f}" if r.get("cost_per_1k_flows_usd") is not None
                    else f"{r.get('cost_status')}: {r.get('cost_reason') or ''}".strip())
            wh = (f"{r['wh_per_flow']:.4f} Wh" if r.get("wh_per_flow") is not None
                  else f"{r.get('energy_status')}: {r.get('energy_reason') or ''}".strip())
            net = (f"{r['wh_per_flow_net_idle']:.4f} Wh" if r.get("wh_per_flow_net_idle") is not None
                   else ("no idle sample" if r.get("wh_per_flow") is not None else "-"))
            pw = (f"{r['mean_power_w']:.0f} W" if r.get("mean_power_w") is not None else "-") + " / " + \
                 (f"{r['idle_power_w']:.0f} W" if r.get("idle_power_w") is not None else "-")
            rows.append([short(r["model"]), cost, wh, net,
                         f"{r['wh_per_1k_flows']:.2f} Wh" if r.get("wh_per_1k_flows") is not None else "-", pw])
        story.append(table(rows, [30 * mm, 34 * mm, 34 * mm, 30 * mm, 26 * mm, W - 154 * mm]))
        pr, es = ce.get("price") or {}, ce.get("energy_sampling") or {}
        story.append(P("GPU price: " + (f"${pr['usd_per_hour']:.3f}/h, source {pr.get('source')}, fetched "
                                        f"{pr.get('fetched_at')}" if pr.get("usd_per_hour") is not None
                                        else (pr.get("reason") or "not applicable (mock/CPU run)"))
                       + ".  Power sampling: " + (f"{es.get('method')} every {es.get('interval_s')} s, "
                                                 f"{es.get('n_samples')} samples" if es.get("method")
                                                 else "not sampled (no GPU)") + ".", "small"))
        story.append(P("Method. " + (ce.get("notes") or {}).get("cost", "") + " " + (ce.get("notes") or {}).get("energy", "")
                       + " " + (ce.get("notes") or {}).get("energy_net", ""), "small"))

    mem = res.get("memory")
    if mem:
        story.append(P("GPU memory", "h"))
        rows = [["Model", "Weights (after load)", "Working VRAM mean / highest (excl. weights)", "Total peak (weights + working)",
                 "NVML device peak"]]
        for r in mem.get("per_model") or []:
            na = r.get("status") if r.get("status") != "measured" else "-"
            rows.append([short(r["model"]), fmt_mb(r.get("weights_mb")) if r.get("weights_mb") is not None else na,
                         f"{fmt_mb(r.get('working_mean_mb'))} / {fmt_mb(r.get('working_peak_mb'))}",
                         fmt_mb(r.get("total_peak_mb")) if r.get("total_peak_mb") is not None else na,
                         fmt_mb(r.get("device_peak_nvml_mb")) if r.get("device_peak_nvml_mb") is not None else na])
        story.append(table(rows, [30 * mm, 30 * mm, 50 * mm, 40 * mm, W - 150 * mm]))
        story.append(P((mem.get("notes") or {}).get("working", "") + " " + (mem.get("notes") or {}).get("total", ""), "small"))

    dh = decision or res.get("decision_helper")
    if dh:
        story.append(P("Decision helper — your limits (stage-2 fit scoring)", "h"))
        if not dh.get("limits_set"):
            story.append(P("No limits were set. Enter them on the session's Recommendation tab; a PDF downloaded "
                           "from there includes them.", "p"))
        else:
            lims = "; ".join(f"{v.get('label')} {v['value']:g} {v.get('unit', '')}".strip()
                             for v in (dh.get("inputs") or {}).values() if v.get("value") is not None)
            story.append(P("Limits: " + lims + ".", "p"))
            rows = [["Model", "Result", "Details"]]
            for m in dh.get("per_model") or []:
                det = "; ".join(f"{r['rule']}: {r['result']}" + (f" ({r['note']})" if r.get("note") else "")
                                for r in m.get("rows") or [] if r["result"] != "not_set")
                rows.append([short(m["model"]), m["result"], det])
            story.append(table(rows, [34 * mm, 22 * mm, W - 56 * mm]))
        story.append(P(f"{dh.get('framing', '')} Rule set: {dh.get('rulebase')}.", "small"))

    ld, ef = res.get("latency_distribution"), res.get("effect_sizes")
    if ld:
        story.append(P("Statistical depth", "h"))
        rows = [["Model", "Flows", "p50", "p95", "p99", "Warm-up check"]]
        for r in ld.get("per_model") or []:
            rows.append([short(r["model"]), fmt_int(r.get("n")), fmt_time(r.get("p50")), fmt_time(r.get("p95")),
                         fmt_time(r.get("p99")), (r.get("warmup") or {}).get("note", "-")])
        story.append(table(rows, [30 * mm, 12 * mm, 18 * mm, 18 * mm, 18 * mm, W - 96 * mm]))
        if ef and not ef.get("skipped"):
            rows = [["Metric", "Cliff's delta", "Mean diff (A - B) [95% CI]", "Kruskal-Wallis p"]]
            eflab = {"latency_s": "latency per flow", "peak_vram_mb": "working VRAM (excl. weights)",
                     "tokens_per_flow": "tokens per flow"}
            for r in ef.get("metrics") or []:
                r = dict(r, metric=eflab.get(r["metric"], r["metric"]))
                if not r.get("available"):
                    rows.append([r["metric"], "-", r.get("reason", "-"), "-"])
                    continue
                kp = r.get("kruskal_wallis_p")
                g = lambda v, f: "-" if v is None else format(v, f)  # noqa: E731 - one flow: no range
                rows.append([r["metric"], f"{g(r.get('cliffs_delta'), '+.2f')} ({r.get('magnitude') or '-'})",
                             f"{g(r.get('diff_mean_a_minus_b'), '.4g')} [{g(r.get('ci95_low'), '.4g')}, {g(r.get('ci95_high'), '.4g')}]",
                             "-" if kp is None else f"{kp:.3g}"])
            story.append(P(f"A = {ef['model_a']}, B = {ef['model_b']}.", "small"))
            story.append(table(rows, [30 * mm, 34 * mm, 70 * mm, W - 134 * mm]))
            story.append(P(ef.get("method", ""), "small"))
        note = (ld.get("small_sample_note") or (ef or {}).get("small_sample_note"))
        if note:
            story.append(P(note, "p"))

    # --- output reliability: is the output usable? (a validity check, never a detection score) ------
    orl = res.get("output_reliability")
    if orl:
        story.append(P("Output reliability", "h"))
        story.append(P("Each flow should end with one usable answer: a label from the allowed list and no empty "
                       "answer. A validity check of the workload's output, not a detection score.", "small"))
        rows = [["Model", "Valid answers", "Not a label", "Empty", "Hit token budget", "Verdict agrees"]
                + (["Reference-label check"] if orl.get("labelled") else [])]
        for r in orl["per_model"]:
            c = r.get("verdict_consistency")
            rows.append([r["model"], fmt_pct(r.get("valid_rate")), fmt_int(r.get("unparseable")), fmt_int(r.get("empty")),
                         fmt_int(r.get("truncated")), fmt_pct(c["rate"]) if c else "-"]
                        + ([fmt_pct((r.get("reference_agreement") or {}).get("rate"))] if orl.get("labelled") else []))
        n = len(rows[0]) - 1
        story.append(table(rows, [W - n * 22 * mm] + [22 * mm] * n))

    # --- the IDS -> LLM pipeline (agentmeter/ids) ---------------------------------------------------
    ids = res.get("ids")
    if ids:
        m, i, lab = ids.get("model") or {}, ids.get("ids") or {}, bool(ids.get("labelled"))
        story.append(P("IDS -> LLM triage", "h"))
        story.append(P(f"{'DEMO IDS (300 bundled flows). ' if m.get('demo') else ''}The IDS ({m.get('version') or m.get('name')}, "
                       f"Random Forest) scored every flow; {ids['n_alerts']} of {ids['n_flows_in']} were flagged at threshold "
                       f"{ids['threshold']:.3f}" + (f" ({ids.get('n_prepared')} prepared, {ids.get('n_triaged')} triaged by the LLM agents in this run)"
                                                    if ids.get("sampled") else " and triaged by the LLM agents")
                       + f", so {fmt_pct(ids.get('llm_calls_saved_share'))} "
                       f"of LLM calls were saved. Scoring took {fmt_time(ids.get('scoring_s_per_flow'))} per flow."
                       + (f" IDS detection: recall {fmt_pct(i.get('recall'))}, precision {fmt_pct(i.get('precision'))}, "
                          f"false-positive rate {fmt_pct(i.get('false_positive_rate'))} ({i.get('fn')} of {i.get('attacks')} "
                          f"attacks missed, {i.get('fp')} false alarms)." if lab else " No labels: detection quality not measured.")
                       + (f" WARNING: {ids['training_overlap']} flow(s) were in the IDS's training data."
                          if ids.get("training_overlap") else ""), "small"))
        rows = [["Model", "Alerts"] + (["False alarms dismissed", "Attacks it dismissed", "Missed end to end"] if lab else [])
                + ["Time / 1,000 incoming", "Cost / 1,000 incoming"]]
        for r in ids["per_model"]:
            p1 = r.get("per_1k_incoming") or {}
            rows.append([r["model"], fmt_int(r.get("alerts"))]
                        + ([f"{fmt_int(r.get('false_alarms_dismissed'))} of {fmt_int(r.get('false_alarms'))}",
                            f"{fmt_int(r.get('attacks_dismissed_by_llm'))} ({fmt_pct(r.get('attacks_dismissed_by_llm_rate'))})",
                            (fmt_pct(r.get('missed_total_rate')) if r.get('missed_total') is None
                             else f"{fmt_int(r.get('missed_total'))} ({fmt_pct(r.get('missed_total_rate'))})")] if lab else [])
                        + [fmt_time(p1.get("time_s")), "-" if p1.get("cost_usd") is None else f"${p1['cost_usd']:.4f}"])
        n = len(rows[0]) - 1
        story.append(table(rows, [W - n * 24 * mm] + [24 * mm] * n))
        story.append(P(ids["notes"]["per_1k"] + " " + ids["notes"]["missed"], "small"))

    # --- triage (context: the queue and triage errors under the session's policy table) -------------
    tri = res.get("triage")
    if tri and tri.get("per_model"):
        story.append(P("Triage", "h"))
        sv = tri.get("severity") or {}
        pol = "; ".join(f"{c} -> {p}" + (f" ({sv[c]['level']})" if sv.get(c) else "")
                        for c, p in (tri.get("policy") or {}).items())
        story.append(P("What an analyst would do with each model's answers. The priority comes from the "
                       f"session's policy table ({pol}; any other answer -> {tri.get('fallback')}), not "
                       "from the model. Context for the efficiency results: it does not change the score or "
                       "the ranking. The input is network flows, not IDS alerts (flow triage).", "small"))
        pri = list(tri.get("priorities") or [])
        lab = bool(tri.get("labelled"))
        rows = [["Model", "Gate"] + pri + (["Missed attacks", "False escalations", "Cost / attack caught"] if lab else [])]
        for r in tri["per_model"]:
            q = r.get("queue") or {}
            cpa = r.get("cost_per_attack_caught_usd")
            rows.append([r["model"], gate_text(effective_gate(r))] + [fmt_int(q.get(p)) for p in pri]
                        + ([f"{fmt_int(r.get('missed_attacks'))} ({fmt_pct(r.get('missed_attack_rate'))})",
                            f"{fmt_int(r.get('false_escalations'))} ({fmt_pct(r.get('false_escalation_rate'))})",
                            "-" if cpa is None else f"${cpa:.5f}"] if lab else []))
        n = len(rows[0]) - 1
        story.append(table(rows, [W - n * 22 * mm] + [22 * mm] * n))
        if not lab:
            story.append(P("No labels in this input: missed attacks and false escalations need the true class.", "small"))
        g = tri.get("gate")
        if g:
            story.append(P(f"Triage gate: recommended only if missed attacks <= {fmt_pct(g['max_missed_attack_rate'])}, "
                           f"false escalations <= {fmt_pct(g['max_false_escalation_rate'])} and valid answers >= "
                           f"{fmt_pct(g['min_valid_rate'])}. Basis: {g.get('basis')}. Severity: "
                           f"{tri.get('severity_source')}.", "small"))

    # --- caveats ------------------------------------------------------------------------------------
    cav = list((rel or {}).get("caveats") or s.get("caveats") or [])
    story.append(KeepTogether([P("Caveats", "h")] + [P("- " + c, "small") for c in cav] + [
        P("- Scope: this report measures the resource efficiency of LLM agents performing a SOC triage "
          "workload; their answers are checked for validity and their triage is shown as context. It is not "
          "a threat-detection product and not a deployment sign-off.", "small")]))

    def footer(canvas, doc):
        canvas.saveState()
        canvas.setFont("Helvetica", 7)
        canvas.setFillColor(muted)
        canvas.drawString(15 * mm, 9 * mm, _safe(f"AgentMeter benchmark report - {run_name}"
                                                 + (" - DEMO (mock)" if mock else "")))
        canvas.drawRightString(A4[0] - 15 * mm, 9 * mm, f"page {doc.page}")
        canvas.restoreState()

    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=15 * mm, rightMargin=15 * mm,
                            topMargin=14 * mm, bottomMargin=16 * mm,
                            title=f"AgentMeter Benchmark Report - {run_name}", author="AgentMeter",
                            subject="LLM resource-efficiency benchmark (non-validated user run)")
    doc.build(story, onFirstPage=footer, onLaterPages=footer)
    return buf.getvalue()
