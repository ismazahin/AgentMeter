"""The session PDF report: a short story first, then every session tab in full (2026-11-24 design).

Design: docs/superpowers/specs/2026-11-24-session-report-design.md. The page look follows the
approved mockup in docs/superpowers/specs/2026-11-24-report-mockup/.

Rules that keep the report honest:
- every number is read from the stored session_results.json (plus input.json, selection_audit.json
  and the prepared-set manifest, as the old report did). Nothing is measured or scored again.
- the plain sentences come from the web app's own rules (web/insights.js, run through QuickJS by
  report_js.Insights), so the PDF says what the session pages say. The few sentences written here
  only restate a stored number or the session's own comparison result.
- "Best" appears only where the session's own head-to-head comparison found a real difference.
  Measures the comparison does not test carry an outlined "not tested" tag.
- a missing value says "not measured" with its reason, never zero and never a guess.

The HTML is turned into a PDF by WeasyPrint. When WeasyPrint or the JS engine is missing, the
caller (server.jobs_api.report_pdf_bytes) falls back to the plain ReportLab report.
"""
from __future__ import annotations

import math
import re
from datetime import datetime, timezone
from html import escape
from pathlib import Path
from typing import Any, Optional

from . import report_charts as ch
from .report_js import Insights


_LOGO: Optional[str] = None


def _logo_uri() -> str:
    """The AgentMeter logo (report_templates/logo-mark.png) as a data URI, read once."""
    global _LOGO
    if _LOGO is None:
        import base64
        f = Path(__file__).with_name("report_templates") / "logo-mark.png"
        _LOGO = "data:image/png;base64," + base64.b64encode(f.read_bytes()).decode() if f.exists() else ""
    return _LOGO

_DIR = Path(__file__).resolve().parent / "report_templates"
# Written into every PDF's metadata (Keywords). scripts/rebuild_pdfs.py --stale-only rebuilds a stored
# PDF only when it lacks the current marker, so each rental redoes nothing that is already current.
# Raise the number whenever the report's layout or content rules change.
LAYOUT = "agentmeter-report-layout-6"   # 6: enterprise redesign, cover and contents, scope before evidence, findings and remediation


# ---------------------------------------------------------------- number formats (as the web shows them)
def _ag(name: Any) -> str:
    """A built-in agent's name as the page shows it (perceive -> Perceive)."""
    t = str(name or "")
    return t[:1].upper() + t[1:]


def _num(v: Any) -> Optional[float]:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def ftime(v: Any) -> str:
    v = _num(v)
    if v is None:
        return "not measured"
    a = abs(v)
    if 0 < a < 0.0001:
        return f"{v * 1e6:.1f} µs"
    if a < 1:
        return f"{v * 1000:.{2 if a < 0.01 else 1}f} ms" if a >= 0.001 or a == 0 else f"{v * 1000:.2f} ms"
    return f"{v:.2f} s"


def ftime_iso(v: Any) -> str:
    """An ISO-8601 instant (lab capture start/end) shown plainly: '2026-12-07 10:15:00 UTC'."""
    if not v:
        return "–"
    return str(v).replace("T", " ").replace("Z", " UTC")


def fint(v: Any) -> str:
    v = _num(v)
    return "–" if v is None else f"{v:,.0f}"


def fnum(v: Any, d: int = 1) -> str:
    v = _num(v)
    return "–" if v is None else f"{v:,.{d}f}"


def fmb(v: Any) -> str:
    v = _num(v)
    return "not measured" if v is None else f"{v:,.0f} MB"


def fpct(v: Any, d: int = 1) -> str:
    v = _num(v)
    return "–" if v is None else f"{v * 100:.{d}f}%"


def fusd(v: Any) -> str:
    v = _num(v)
    if v is None:
        return "not measured"
    return f"${v:.4f}" if v < 0.01 else f"${v:,.2f}"


def fwh(v: Any) -> str:
    v = _num(v)
    return "not measured" if v is None else (f"{v:.3f} Wh" if v < 1 else f"{v:,.2f} Wh")


def fp(v: Any) -> str:
    v = _num(v)
    return "–" if v is None else (f"{v:.3f}" if v >= 0.001 else "< 0.001")


def _proc(x: Any) -> str:
    """One other program on the GPU: recorded as {"pid", "used_mb"} (power.py), or a plain name."""
    if isinstance(x, dict):
        mb = _num(x.get("used_mb"))
        return f"process {x.get('pid', '?')}" + (f" ({fint(mb)} MB)" if mb is not None else "")
    return str(x)


def e(s: Any) -> str:
    return escape("" if s is None else str(s))


# ---------------------------------------------------------------- the report
class Report:
    def __init__(self, res: dict[str, Any], *, job: Optional[dict] = None, input_meta: Optional[dict] = None,
                 audit: Optional[dict] = None, prepared: Optional[dict] = None, decision: Optional[dict] = None,
                 explanation: Optional[dict] = None, group: Optional[list] = None):
        self.res, self.job = res, job or {}
        self.group = group or []          # Across the runs: every run of this run's Size & agents group
        # the reading paragraphs the session's explainer wrote and checked (explanation.json "report")
        self.ex = ((explanation or {}).get("report")) or {}
        self.input_meta, self.audit, self.prepared = input_meta or {}, audit or {}, prepared or {}
        self.decision = decision
        self.s = res.get("session") or {}
        self.pm = res.get("per_model") or []
        self.models = [m["model"] for m in self.pm]
        self.rel = res.get("relative_comparison")
        self.env = res.get("environment") or {}
        self.real = self.env.get("provider") == "real"
        self.I = Insights(res)
        self.ex = self._checked(self.ex)
        self.color = ch.model_colors(self.models)
        self.answers = self.I.call("sectionAnswers", default={}) or {}
        self.summ = self.I.call("tabSummaries", default={}) or {}
        self._by = {}
        for key in ("cost_energy", "memory", "output_reliability", "latency_distribution", "triage", "cold_start"):
            self._by[key] = {self._bare(r.get("model")): r for r in ((res.get(key) or {}).get("per_model") or [])}

    def _checked(self, ex: dict) -> dict:
        """The written paragraphs without the sentences that contradict the measured values (an
        explanation saved before the explainer checked its own speed and cost claims)."""
        out = dict(ex)
        for part in ("cards", "why"):
            kept = {}
            for k, c in (ex.get(part) or {}).items():
                sents = [x for x in c.get("sentences") or [] if not self.I.call("claimProblem", x.get("text") or "")]
                if sents:
                    kept[k] = {**c, "sentences": sents}
            if part in ex:
                out[part] = kept
        return out

    # ---- helpers
    @staticmethod
    def _bare(m: Any) -> str:
        return re.sub(r"^mock:", "", str(m or ""))

    def nick(self, m: Any) -> str:
        return self.I.nick(self._bare(m))

    def plain(self, t: Any) -> str:
        # "(6% apart but could be chance (p = 0.168))" -> "(6% apart but could be chance, p = 0.168)"
        return re.sub(r"\(([^()]*?)\s*\(([^()]*)\)\)", r"(\1, \2)", self.I.plain(t))

    def row(self, key: str, model: str) -> dict:
        return self._by.get(key, {}).get(self._bare(model)) or {}

    def e2e(self, model: str) -> dict:
        m = next((x for x in self.pm if x["model"] == model), {})
        return ((m.get("efficiency") or {}).get("end_to_end")) or {}

    def saw(self, model: str) -> dict:
        m = next((x for x in self.pm if x["model"] == model), {})
        return m.get("saw_efficiency_only") or m.get("saw") or {}

    def metric(self, key: str) -> Optional[dict]:
        return next((m for m in (self.rel or {}).get("metrics") or [] if m.get("metric") == key), None)

    def swatch(self, m: str) -> str:
        return f'<i class="sw" style="background:{self.color.get(m, "#6B7690")}"></i>'

    def mname(self, m: str) -> str:
        return f'<span class="mn">{self.swatch(m)}{e(self.nick(m))}</span>'

    def table(self, head: list[str], rows: list[list[Any]], num: tuple[int, ...] = (), cls: str = "") -> str:
        if not rows:
            return ""
        th = "".join(f'<th class="{"num" if i in num else ""}">{h}</th>' for i, h in enumerate(head))
        body = "".join("<tr>" + "".join(f'<td class="{"num" if i in num else ""}">{c}</td>' for i, c in enumerate(r)) + "</tr>"
                       for r in rows)
        return f'<table class="{cls}"><thead><tr>{th}</tr></thead><tbody>{body}</tbody></table>'

    def card(self, q: str, body: str, *, intro: str = "", answer: Optional[str] = None, note: str = "",
             key: Optional[str] = None, keep: bool = True, keep_note: bool = False) -> str:
        """One web card: its question, the web's one-line answer, a short intro, then the content."""
        a = self.answers.get(key or q) if answer is None else answer
        reading = self.reading(q)
        if not body and not a and not intro and not reading:
            return ""
        return (f'<section class="q{" keep" if keep else ""}"><h3>{e(q)}</h3>'
                + (f'<p class="ans">{e(self.plain(a))}</p>' if a and not reading else "")
                + (f'<p class="intro">{e(self.plain(intro))}</p>' if intro else "")
                + body + reading
                + (f'<p class="note">{e(self.plain(note))}</p>' if note and keep_note else "") + "</section>")

    def reading(self, q: str) -> str:
        """The section's reading paragraph, when the explainer wrote one that passed its checks.
        A sentence resting on a model's design is highlighted as a likely reason."""
        from .card_facts import slug
        c = (self.ex.get("cards") or {}).get(slug(q))
        if not c:
            return ""
        return '<p class="read">' + " ".join(self._sent(x) for x in c.get("sentences") or []) + "</p>"

    def _sent(self, x: dict, refs: Optional[dict] = None) -> str:
        t = e(x.get("text"))
        sup = ""
        if refs is not None:
            marks = [refs[u] for u in x.get("uses") or [] if u in refs]
            if marks:
                cls = "d" if all(m.startswith("D") for m in marks) else "r"
                sup = f'<sup class="{cls}">{e(", ".join(dict.fromkeys(marks)))}</sup>'
        if x.get("likely"):
            return f'<span class="likely">{t}</span>{sup}'
        return t + sup

    def lead(self, tab: str) -> str:
        sm = self.summ.get(tab)
        if not sm:
            return ""
        return f'<div class="lead"><p class="lh">{e(self.plain(sm.get("h")))}</p><p>{e(self.plain(sm.get("s")))}</p></div>'

    def part(self, title: str, what: str, tab: Optional[str], cards: list[str]) -> str:
        cards = [c for c in cards if c]
        if not cards:
            return ""
        return (f'<div class="part"><h2 class="ph">{e(title)}</h2>' + (self.lead(tab) if tab else "") + "".join(cards) + "</div>")

    # ---- page furniture
    def head(self, first: bool = False) -> str:
        env, s = self.env, self.s
        gpu = env.get("gpu_name") if self.real else "Demo run (mock), no GPU"
        date = (self.job.get("finished_at") or self.job.get("created_at") or "")[:10]
        if first:
            meta = (f'<b>Session report</b>{" · " + e(date) if date else ""}<br>{e(gpu or "GPU unknown")} · '
                    f'{e(self.setup_text() if self.real else "no quantisation (demo)")} · {fint(s.get("n_flows"))} flows<br>'
                    f'{e(self.job.get("job_id") or s.get("run_id") or "")}')
        else:
            meta = (f'<b>Session report</b> · {e(" vs ".join(self.nick(m) for m in self.models[:4]))}<br>'
                    f'{e(self.job.get("job_id") or s.get("run_id") or "")}')
        return (f'<header class="top"><div class="brand"><img class="brand-mark" src="{_logo_uri()}" alt="">AgentMeter</div>'
                f'<div class="meta">{meta}</div></header>')

    # ================================================================ FRONT
    # ---- the triage gate first (the same rule as the website), then efficiency
    def gate_name(self) -> str:
        """The subject of a one-model verdict: "Qwen2.5 7B, 4-bit, 2 agents"."""
        lab = ((self.s.get("variant") or {}).get("label")) if isinstance(self.s.get("variant"), dict) else None
        return self.nick(self.models[0]) + (f", {lab}" if lab else "") if self.models else ""

    def gate_verdict(self) -> Optional[dict]:
        if not hasattr(self, "_gv"):
            self._gv = self.I.call("gateVerdict", self.gate_name() if len(self.models) == 1 else None, default=None)
        return self._gv

    def group_gate(self) -> Optional[dict]:
        """This run's place in its Size & agents group's gate (None outside a group or before its other runs finish)."""
        g = self.group
        if len(g) < 2:
            return None
        lim = next((r.get("gate_limits") for r in g if r.get("gate_limits")), None) or (self.res.get("triage") or {}).get("gate")
        cells = [{"key": r.get("session_id") + "|" + str(i), "label": r.get("label"), "missed": r.get("missed"), "n_attacks": r.get("n_attacks"),
                  "fe": r.get("fe"), "n_benign": r.get("n_benign"), "valid_rate": r.get("valid"), "n_flows": r.get("n_flows"), "saw": r.get("saw"),
                  "me": bool(r.get("me"))} for i, r in enumerate(g)]
        me = next((c["key"] for c in cells if c["me"]), None)
        return self.I.call("groupGateLine", cells, lim, me, default=None, with_res=False)

    def gate_block(self) -> str:
        """Page one under the verdict: the three gate checks, sample warnings and the group's gate table."""
        v = self.gate_verdict()
        if not v:
            return ""
        r, g = v["row"], v["g"]
        L = g["limits"]
        ck = r["checks"]

        def box(c, label, val, lim):
            if c["na"]:
                return f'<div class="gck na"><span class="k">{e(label)}</span><span class="v">nothing to check</span><span class="l">{e(lim)}</span></div>'
            return (f'<div class="gck {"ok" if c["ok"] else "no"}"><span class="k">{e(label)}</span><span class="v">{e(val)}</span>'
                    f'<span class="l">{e(lim)} {"✓" if c["ok"] else "✗"}</span></div>')
        pct = lambda x: fpct(x, 0) if x is not None and abs(x * 100 - round(x * 100)) < 1e-6 else fpct(x)   # noqa: E731
        boxes = (box(ck["missed"], "Attacks missed", f'{r["missed"]} of {r["n_attacks"]}', f'{pct(ck["missed"]["value"])}, limit at most {pct(L["missed"])}')
                 + box(ck["fe"], "Benign escalated", f'{r["fe"]} of {r["n_benign"]}', f'{pct(ck["fe"]["value"])}, limit at most {pct(L["fe"])}')
                 + box(ck["valid"], "Usable answers", pct(r.get("valid_rate")), f'limit at least {pct(L["valid"])}'))
        who = (f'<p class="gwho">{self.mname(r["key"])}</p>' if len(self.models) > 1 else "")
        warn = []
        if g.get("small"):
            warn.append(f'Small sample ({fint(g.get("n_flows"))} flows), the gate needs {self.I._ctx.eval("INSIGHTS.SMALL_N")} to be firm')
        if g.get("few_benign"):
            warn.append(f'Only {fint(g.get("n_benign"))} benign alert{"" if g.get("n_benign") == 1 else "s"}')
        chips = ('<p class="gwarn">' + "".join(f"<span>{e(w)}</span>" for w in warn) + "</p>") if warn else ""
        out = f'{who}<div class="gchecks">{boxes}</div>{chips}'
        gg = self.group_gate()
        if gg:
            rows = []
            for c in gg["g"]["rows"]:
                k = c["checks"]
                cell = lambda x, t: (f'<span class="gx">{e(t)}</span>' if not x["ok"] and not x["na"] else ("nothing to check" if x["na"] else e(t)))  # noqa: E731
                lab = e(c.get("label") or "") + (" (this run)" if c.get("me") else "")
                rows.append([f"<b>{lab}</b>" if c.get("me") else lab,
                             cell(k["missed"], f'{c["missed"]} of {c["n_attacks"]}'), cell(k["fe"], f'{c["fe"]} of {c["n_benign"]}'),
                             cell(k["valid"], pct(c.get("valid_rate"))),
                             "passes" if c["pass"] else (f'{c["away"]} alert{"" if c["away"] == 1 else "s"} away'),
                             fnum(c.get("saw"), 1) if c.get("saw") is not None else "–"])
            out += ('<div class="ggroup"><p class="kicker">In its Size &amp; agents group</p>'
                    f'<p class="gline">{e(gg["line"])}</p>'
                    + self.table(["Setup", f"Attacks missed<small>at most {pct(L['missed'])}</small>", f"Benign escalated<small>at most {pct(L['fe'])}</small>",
                                  f"Usable answers<small>at least {pct(L['valid'])}</small>", "Gate", "SAW efficiency"], rows, num=(1, 2, 3, 5), cls="gtable")
                    + "</div>")
        return out

    def balance(self) -> Optional[dict]:
        """The main result (web/insights.js balance): the same headline, score and safety note as the website."""
        if not hasattr(self, "_bal"):
            b = self.I.call("balance", default=None)
            self._bal = b if b and b.get("kind") in ("balanced", "not_ranked") else None
        return self._bal

    def balance_top(self) -> str:
        b = self.balance()
        if not b:
            return ""
        score = b.get("score")
        side = (f'<div class="bscore"><b>{score:.1f}</b> of 100<small>{e(b["label"])}</small></div>' if score is not None else "")
        rows = []
        if b["kind"] == "balanced" and len(b["rows"]) > 1:
            for r in b["rows"]:
                g = r.get("gate")
                rows.append([self.mname(r["key"]), f'<b>{fnum(r.get("balanced"))}</b>', fnum(r.get("efficiency")),
                             fnum(None if r.get("f1") is None else 100 * r["f1"]), fpct(r.get("accuracy"), 0),
                             "not checked" if not g else "passes" if g.get("pass") else '<span class="gx">fails</span>'])
        note = ("Balanced = 2 × efficiency × correctness ÷ (efficiency + correctness), both out of 100. Correctness is macro-F1, which counts every "
                "attack type the same. Accuracy is not in the score. The formula was chosen on 28 December 2026, after the first lab benchmarks "
                "were seen, and stays fixed for the next ones.")
        return (f'<div class="btop"><div><h1>{e(b["head"])}</h1><p class="gsub">{e(b["sub"])}</p></div>{side}</div>'
                + (f'<p class="bwarn">{e(b["warn"])}</p>' if b.get("warn") else "")
                + self.table(["Model", "Balanced score", "Efficiency", "Correctness", "Accuracy", "Safety check"], rows, num=(1, 2, 3, 4), cls="gtable")
                + (f'<p class="bnote">{e(note)}</p>' if b["kind"] == "balanced" else ""))

    def headline(self) -> str:
        v = self.gate_verdict()
        if v:
            return v["head"]
        return self.efficiency_headline()

    def efficiency_headline(self) -> str:
        rel = self.rel
        if not rel:
            return f"{self.nick(self.models[0])} on its own. One model, so no head-to-head comparison."
        ev = rel.get("efficiency_verdict") or {}
        n = len(rel.get("models") or [])
        if ev.get("verdict") == "more_efficient":
            w = ev["model"]
            wins = [self.metric_label(k) for k in (ev.get("wins") or {}).get(w) or []]
            if n > 2:
                return f"{self.nick(w)} is the most resource-efficient of the {n} models."
            other = next(m for m in rel["models"] if m != w)
            return (f"{self.nick(w)} is more resource-efficient than {self.nick(other)}"
                    + (f", ahead on {self.andlist(wins)}." if wins else "."))
        if ev.get("verdict") == "mixed":
            return "Mixed result. Each model is ahead on a different measure." if n == 2 else \
                f"Mixed result. No model beats all {n - 1} others."
        return ("The two models" if n == 2 else f"All {n} models") + " are tied on resource efficiency."

    _MLABEL = {"mean_latency_s": "speed", "mean_peak_vram_mb": "working memory", "mean_tokens_per_flow": "token use"}

    def metric_label(self, k: str) -> str:
        return self._MLABEL.get(k, k.replace("_", " "))

    @staticmethod
    def andlist(xs: list[str]) -> str:
        xs = [x for x in xs if x]
        return xs[0] if len(xs) < 2 else ", ".join(xs[:-1]) + " and " + xs[-1]

    def tag(self, key: Optional[str]) -> tuple[str, str]:
        """(tag html, plain meaning) from the session's own head-to-head result for this measure."""
        if not self.rel:
            return "", ""
        if key is None:
            return '<span class="tag nt">Shown for context, not tested</span>', ""
        m = self.metric(key)
        if not m or not m.get("available"):
            return '<span class="tag nt">Not measured</span>', self.plain((m or {}).get("note") or "")
        if m.get("winner") == "tie":
            return '<span class="tag tie">Tie</span>', self.plain(m.get("note") or "within the tie range")
        w = m.get("winner")
        pct = _num(m.get("pct_better"))
        txt = f"Best: {self.nick(w)}" + (f", {pct:.1f}% better" if pct is not None else "")
        ru = m.get("runner_up")
        return f'<span class="tag best">{e(txt)}</span>', (f"Compared with {self.nick(ru)}." if ru else "")

    def bars(self, vals: list[tuple[str, Optional[float], str]], higher_better: bool = False,
             target: Optional[tuple[str, float, str]] = None) -> str:
        """vals: (model, value, text). One bar per model, scaled to the largest value."""
        nums = [v for _, v, _ in vals if v is not None] + ([target[1]] if target else [])
        mx = max(nums) if nums else 0
        out = []
        rows = list(vals) + ([("__target__", target[1], target[2])] if target else [])
        for m, v, t in rows:
            w = 0 if v is None or not mx else max(1.5, 100 * v / mx)
            if m == "__target__":
                out.append(f'<div class="bar tgt"><span class="n">{e(target[0])}</span><span class="t"><i style="width:{w:.1f}%"></i></span><span class="v">{e(t)}</span></div>')
            else:
                out.append(f'<div class="bar"><span class="n">{e(self.nick(m))}</span><span class="t"><i style="width:{w:.1f}%;background:{self.color[m]}"></i></span>'
                           f'<span class="v{" na" if v is None else ""}">{e(t)}</span></div>')
        return "".join(out)

    def measures(self) -> list[dict]:
        """The eight front-page measures, each with its values, tag and one plain line."""
        out = []
        ms = self.models
        cp = self.I.call("criteriaProfile", default={}) or {}
        tg = cp.get("targets") or {}

        def add(title, better, why, getter, fmt, key, means, target=None):
            vals = [(m, _num(getter(m)), fmt(getter(m))) for m in ms]
            tag, tmeans = self.tag(key) if len(ms) > 1 else ("", "")
            if all(v is None for _, v, _ in vals):
                reason = next((r for r in (self.na_reason(title),) if r), "not recorded in this run")
                means = f"Not measured in this run ({reason})."
                tag = '<span class="tag nt">Not measured</span>' if len(ms) > 1 else ""
            out.append(dict(title=title, better=better, why=why, vals=vals, tag=tag,
                            means=means(vals, tmeans) if callable(means) else means,
                            target=target if len(ms) == 1 else None))

        def leader(vals, lower=True):
            got = [(m, v) for m, v, _ in vals if v is not None]
            if len(got) < 2:
                return None, None, None
            got.sort(key=lambda x: x[1], reverse=not lower)
            return got[0][0], got[1][0], (got[1][1] - got[0][1]) if lower else (got[0][1] - got[1][1])

        lat = self.metric("mean_latency_s")

        def lat_means(vals, tm):
            if len(ms) == 1:
                v = vals[0][1]
                return f"A flow took {ftime(v)} on average, against the score's target of {ftime(tg.get('latency_s'))}."
            a, b, gap = leader(vals)
            if lat and lat.get("winner") not in (None, "tie"):
                return f"{self.nick(a)} answered a flow {ftime(gap)} quicker on average, and the gap passed the test."
            return f"{self.nick(a)} was {ftime(gap)} quicker on average, but {tm or 'the gap is within the tie range'}."
        add("Latency per flow", "lower is better", "Mean time for all agents to answer one flow",
            lambda m: self.e2e(m).get("mean_latency_s"), ftime, "mean_latency_s", lat_means,
            ("Target", tg.get("latency_s"), ftime(tg.get("latency_s"))) if tg.get("latency_s") else None)

        def p95_means(vals, tm):
            if len(ms) == 1:
                return f"Only 1 flow in 20 took longer than {ftime(vals[0][1])}."
            a, b, gap = leader(vals)
            return (f"On its slowest flows {self.nick(a)} finished {ftime(gap)} sooner. The slow tail is not tested "
                    "on its own, so treat this as a hint.")
        add("Slowest 5% of flows", "lower is better", "p95 latency, the wait on a hard flow",
            lambda m: self.e2e(m).get("p95_latency_s"), ftime, None, p95_means)

        vr = self.metric("mean_peak_vram_mb")

        def vram_means(vals, tm):
            if len(ms) == 1:
                return f"Working memory is what answering adds on top of the model weights, {fmb(vals[0][1])} here."
            a, b, gap = leader(vals)
            if vr and vr.get("winner") not in (None, "tie"):
                return f"{self.nick(a)} leaves {fmb(gap)} more room on the GPU for longer inputs or more agents."
            return f"The gap of {fmb(gap)} is {tm or 'within the tie range'}."
        add("Working GPU memory", "lower is better", "Memory used while answering, on top of the weights",
            lambda m: self.e2e(m).get("mean_peak_vram_mb"), fmb, "mean_peak_vram_mb", vram_means)

        def tot_means(vals, tm):
            top = max((v for _, v, _ in vals if v is not None), default=None)
            fits = next((g for g in (8, 12, 16, 24, 40, 48, 80) if top is not None and top <= g * 1024), None)
            return ("Most of this is the model weights. " +
                    (f"{'Every model fits' if len(ms) > 1 else 'It fits'} on a {fits} GB GPU." if fits else ""))
        add("Total peak GPU memory", "lower is better", "Weights plus working memory, the GPU size you need",
            lambda m: self.row("memory", m).get("total_peak_mb"), fmb, None, tot_means,
            ("Target", tg.get("vram_mb"), fmb(tg.get("vram_mb"))) if tg.get("vram_mb") else None)

        tk = self.metric("mean_tokens_per_flow")

        def tok_means(vals, tm):
            if len(ms) == 1:
                return f"The agents read and wrote {fint(vals[0][1])} tokens per flow, against a target of {fint(tg.get('tokens_total'))}."
            a, b, gap = leader(vals)
            if tk and tk.get("winner") not in (None, "tie"):
                return f"{self.nick(a)} used {fint(gap)} fewer tokens per flow, a real gap."
            return f"Both use about the same amount of text per flow, {tm or 'within the tie range'}."
        add("Tokens per flow", "lower is better", "Text read and written by all agents",
            lambda m: self.e2e(m).get("mean_tokens_per_flow"), fint, "mean_tokens_per_flow", tok_means,
            ("Target", tg.get("tokens_total"), fint(tg.get("tokens_total"))) if tg.get("tokens_total") else None)

        def cost_means(vals, tm):
            if len(ms) == 1:
                return f"Running 1,000 flows costs {fusd(vals[0][1])} at the GPU price paid for this run."
            a, b, gap = leader(vals)
            return f"Cost is GPU rental time, so it follows speed. The gap is {fusd(gap)} per 1,000 flows."
        add("Cost per 1,000 flows", "lower is better", "GPU rental time at the price paid for this run",
            lambda m: self.row("cost_energy", m).get("cost_per_1k_flows_usd"), fusd, None, cost_means)

        def en_means(vals, tm):
            if len(ms) == 1:
                return f"The GPU board used {fwh(vals[0][1])} per flow."
            a, b, gap = leader(vals)
            hi = max(v for _, v, _ in vals if v is not None)
            rel_gap = gap / hi if hi else 0
            return ("Both draw about the same energy for the same work." if rel_gap < 0.05 else
                    f"{self.nick(a)} used {fwh(gap)} less per flow. Energy is not tested on its own.")
        add("Energy per flow", "lower is better", "GPU board energy, sampled during the run",
            lambda m: self.row("cost_energy", m).get("wh_per_flow"), fwh, None, en_means)

        def saw_means(vals, tm):
            return ("One number out of 100 that sums up speed, memory and tokens. It is handy for ranking, "
                    "so check the single measures before deciding.")
        add("Efficiency score", "higher is better", "Weighted mix of latency, memory and tokens, 0 to 100",
            lambda m: self.saw(m).get("composite_100"), lambda v: fnum(v, 2), None, saw_means)
        out[-1]["higher"] = True
        return out

    def na_reason(self, title: str) -> str:
        src = {"Cost per 1,000 flows": ("cost_energy", "cost_reason"), "Energy per flow": ("cost_energy", "energy_reason"),
               "Total peak GPU memory": ("memory", "reason"), "Working GPU memory": ("memory", "reason")}.get(title)
        if not src:
            return ""
        r = next((self.row(src[0], m).get(src[1]) for m in self.models if self.row(src[0], m).get(src[1])), "")
        return self.plain(r)

    def takeaways(self) -> str:
        items = []
        for tab, label in (("performance", "Speed"), ("ranking", "Efficiency score"), ("reliability", "Usable answers"),
                           ("cost", "Cost and energy")):
            sm = self.summ.get(tab)
            if not sm:
                continue
            chips = sm.get("chips") or []
            big = chips[0]["value"] if chips else ""
            items.append(f'<div><p class="tk">{e(label)}</p><span class="big">{e(big)}</span>'
                         f'<h4>{e(self.plain(sm.get("h")))}</h4><p>{e(self.plain(sm.get("s")))}</p></div>')
        return f'<div class="takes">{"".join(items)}</div>' if items else ""

    _PRIO = [("speed", "speed per flow"), ("tail", "a short slow tail"), ("cost", "cost"), ("memory", "GPU memory"),
             ("tokens", "token use"), ("validity", "usable answers")]

    def picks(self) -> str:
        if len(self.models) < 2:
            fit = self.I.call("deploymentFit", default={}) or {}
            m0 = (fit.get("models") or [{}])[0]
            n = len(fit.get("profiles") or [])
            line = (f"{self.nick(self.models[0])} fits {m0.get('passes')} of {n} common deployment setups (memory, speed, "
                    "daily volume and cost). The Recommendations part lists each one.") if n else ""
            return ('<p class="kicker">Is this model a fit</p><div class="pick one"><div>'
                    f'<p>{e(line)} Add a second model to the next benchmark for a head-to-head comparison.</p></div></div>')
        best: dict[str, list[str]] = {}
        # first, what the session's own head-to-head test decided (e.g. working memory)
        for m in (self.rel or {}).get("metrics") or []:
            if m.get("available") and m.get("winner") not in (None, "tie") and m.get("metric") in self._MLABEL:
                best.setdefault(m["winner"], []).append(self._MLABEL[m["metric"]])
        for key, label in self._PRIO:
            r = self.I.call("recommend", key, 0.9, default=None)
            if r and r.get("best") and not r.get("tie") and r["best"].get("model"):
                if label == "GPU memory" and "working memory" in sum(best.values(), []):
                    continue                          # already said, from the tested measure
                best.setdefault(r["best"]["model"], []).append(label)
        cells = []
        for m in self.models:
            ws = best.get(m)
            if not ws:
                continue
            cells.append(f'<div><h4>{self.swatch(m)}Pick {e(self.nick(m))} if</h4><p>{e(self.andlist(ws)).capitalize()} '
                         f'{"matter" if len(ws) > 1 else "matters"} most to you.</p></div>')
        if not cells:
            cells = ['<div><p>No model is clearly ahead on any single priority. Choose by what else matters to you, '
                     'such as the model licence or the answers it gives.</p></div>']
        lat = self.metric("mean_latency_s")
        note = ""
        if lat and lat.get("winner") == "tie":
            ss = self.I.call("sampleSize", default={}) or {}
            need = next((x.get("flows") for x in ss.get("needed") or [] if abs((x.get("target") or 0) - 0.05) < 1e-9), None)
            note = ("The speed gap did not pass the test, so the speed pick is a lean, not a result. "
                    + (f"Telling apart a 5% gap takes about {fint(need)} flows per model." if need else ""))
        return ('<p class="kicker">Which one to pick</p><div class="pick">' + "".join(cells) + "</div>"
                + (f'<p class="pick-note">{e(note)}</p>' if note else ""))

    _OLD_STUDY = re.compile(r"locked|\bL4\b|NON-VALIDATED|absolute numbers are not comparable", re.I)

    def session_caveats(self) -> list[str]:
        """The session's caveats without the retired locked-study (NVIDIA L4) comparison."""
        out = []
        for c in (self.rel or {}).get("caveats") or self.s.get("caveats") or []:
            c = re.sub(r"[,;]?\s*it does not use the fixed L4 targets \(the absolute SAW does\)", "", c)
            c = re.sub(r"\s*\([^()]*\bL4\b[^()]*\)", "", c)
            if not self._OLD_STUDY.search(c):
                out.append(c)
        return out

    def caveats(self) -> str:
        cav = self.session_caveats()
        rules = [(r"^Relative view", "Fair comparison", False),
                 (r"^NON-VALIDATED", "Exploratory run", True), (r"^Efficiency only", "No labels, efficiency only", True),
                 (r"^PCAP features", "PCAP features approximate", True), (r"^Balanced sample", "Balanced sample", False),
                 (r"^6-class run", "6 classes", False), (r"^No VRAM readings", "No memory readings", True),
                 (r"^MOCK provider", "Demo data", True), (r"^Small sample \((\d+) flows", "Small sample", True),
                 (r"^SAW targets are placeholders", "Score targets provisional", True)]
        items = []
        for c in cav:
            lab, warn = next(((l, w) for p, l, w in rules if re.search(p, c)), (re.split(r"[:.;]", c)[0][:40], False))
            first = re.split(r"(?<=[.])\s", self.plain(c), maxsplit=1)[0]       # the first sentence; the full text is in Overview
            items.append(f'<div class="{"warn" if warn else ""}"><b>{e(lab)}</b>{e(first)}</div>')
        return ('<p class="kicker">Keep in mind</p><div class="cav">' + "".join(items) + "</div>") if items else ""

    def page1(self) -> str:
        demo = ("" if self.real else '<p class="demo">Demo run. The mock provider is a fixed heuristic, not a language model. '
                'The numbers show how the report works and are not model measurements.</p>')
        sub = (f"{'Each model' if len(self.models) > 1 else 'The model'} ran the same "
               f"{len((self.res.get('agents') or {}).get('per_model', [{}])[0].get('agents') or []) or 4}-agent triage on the same "
               f"{fint(self.s.get('n_flows'))} network flows, one model at a time on the same "
               f"{'GPU' if self.real else 'machine'}. A difference only counts when it holds up statistically.")
        key = (f'<p class="key"><span class="tag best">Best</span> a gap that passed the session\'s test (over {self.tie_pct()} and p below '
               f'{self.alpha():g}). <span class="tag tie">Tie</span> within {self.tie_pct()} or could be chance. '
               '<span class="tag nt">Not tested</span> shown for context.'
               + (' <span class="likely">Highlighted text</span> is a likely reason from a model\'s design, not a measurement.'
                  if self.ex.get("cards") or self.ex.get("why") else "") + '</p>')
        v = self.gate_verdict()
        if v:
            # the gate decides the headline: what the run did against it, then speed and cost, then the efficiency head-to-head
            r = v["row"]
            pm = next((m for m in self.pm if m.get("model") == r["key"]), {})
            lat = ((pm.get("efficiency") or {}).get("end_to_end") or {}).get("mean_latency_s")
            cost = next((c.get("cost_per_1k_flows_usd") for c in (self.res.get("cost_energy") or {}).get("per_model") or [] if c.get("model") == r["key"]), None)
            pace = (f" {ftime(lat)}" + (f" and {fusd(cost)} per 1,000 flows." if cost is not None else " per flow.")) if lat is not None else ""
            eff = (f'<p class="vnote">On resource efficiency alone: {e(self.efficiency_headline())}</p>' if self.rel else "")
            top = (f'<h1>{e(self.headline())}</h1><p class="gsub">{e(self.plain(v["sub"]))}{e(pace)}</p>' + self.gate_block() + eff)
        else:
            top = (f'<h1>{e(self.headline())}</h1>'
                   + (f'<p class="vnote">{e(self.plain(self.I.call("verdictVsScore")))}</p>' if self.I.call("verdictVsScore") else ""))
        bal = self.balance_top()
        if bal:                                    # the Balanced score leads, the safety check and efficiency follow
            top = bal + top.replace("<h1>", '<h2 class="h1b">', 1).replace("</h1>", "</h2>", 1)
        return (f'<section class="page front">{self.head(True)}{demo}<p class="kicker">{"Main result" if bal else "Verdict"}</p>'
                + top
                + f'<p class="sub">{e(sub)}</p>'
                f'<p class="kicker">In plain words</p>{self.takeaways()}{self.picks()}{key}{self.setup()}{self.caveats()}</section>')

    def alpha(self) -> float:
        return _num(((self.rel or {}).get("thresholds") or {}).get("significance_alpha")) or 0.05

    def setup(self) -> str:
        """This session's own setup: what was held equal (the only method text the report keeps)."""
        env, s = self.env, self.s
        sid = self.res.get("session_identity") or {}
        sha = (sid.get("prepared_set_sha256") or "")[:12]
        gpu = (f"{env.get('gpu_name')}, driver {env.get('driver_version') or 'unknown'}, CUDA {env.get('cuda_runtime_version') or 'unknown'}, {self.setup_text()}"
               if self.real else "Demo machine, no GPU, no quantisation")
        caps = {}
        for m in (self.res.get("agents") or {}).get("per_model") or []:
            for a in m.get("agents") or []:
                cap = (a.get("failures") or {}).get("token_cap")
                if cap:
                    caps[a["agent"]] = cap
        cap_t = (", token limits " + ", ".join(f"{a} {fint(c)}" for a, c in caps.items())) if caps else ""
        src = self.input_meta.get("source_file") or str(s.get("source_type") or "").upper()
        return ('<p class="kicker">Setup</p><p class="setup">'
                + e(f"{gpu}. {fint(s.get('n_flows'))} flows from {src}" + (f", prepared set {sha}" if sha else "")
                    + f"{cap_t}. Every model answered the same flows with the same settings and agent pipeline, one model at a time.")
                + "</p>")

    def setup_text(self) -> str:
        from .experiment import setup_text
        return setup_text((self.res.get("session") or {}).get("variant"))

    def tie_pct(self) -> str:
        t = _num(((self.rel or {}).get("thresholds") or {}).get("efficiency_tie_rel"))
        return f"{t * 100:g}%" if t is not None else "the tie range"

    def page2(self) -> str:
        charts = []
        for m in self.measures():
            charts.append(f'<div class="chart"><h3>{e(m["title"])} <small>{e(m["better"])}</small></h3>'
                          f'<p class="why">{e(m["why"])}</p>{self.bars(m["vals"], m.get("higher", False), m.get("target"))}'
                          f'{m["tag"]}<p class="means">{e(m["means"])}</p></div>')
        legend = "".join(f'<span>{self.swatch(m)}{e(self.nick(m))}</span>' for m in self.models)
        return (f'<section class="page">{self.head()}<h2>Every measure, one chart each</h2>'
                f'<div class="legend">{legend}<span class="note">Tags as on page 1</span></div>'
                f'<div class="grid">{"".join(charts)}</div>{self.together() if len(self.models) <= 2 else ""}</section>')

    def together(self) -> str:
        if not self.rel:
            return ""
        ms = [m for m in self.rel.get("metrics") or [] if m.get("metric") != "accuracy"]
        won = [m for m in ms if m.get("available") and m.get("winner") not in (None, "tie")]
        tie = [m for m in ms if m.get("available") and m.get("winner") == "tie"]
        na = [m for m in ms if not m.get("available")]
        parts = []
        if won:
            parts.append("Tested and decided, " + self.andlist([f"{self.metric_label(m['metric'])} ({self.nick(m['winner'])} ahead)" for m in won]) + ".")
        if tie:
            parts.append("Tested and tied, " + self.andlist([self.metric_label(m["metric"]) for m in tie]) + ".")
        if na:
            parts.append("Not measured, " + self.andlist([self.metric_label(m["metric"]) for m in na]) + ".")
        parts.append("The slow tail, total memory, cost, energy and the score are shown for context and not tested on their own.")
        return f'<div class="sum"><b class="h">Putting it together</b>{e(" ".join(parts))}</div>'

    def why_part(self) -> str:
        why = self.ex.get("why") or {}
        if not why:
            return ""
        facts, design = self.ex.get("facts") or {}, self.ex.get("design") or {}
        blocks = []
        for w in why.values():
            refs, nm, nd = {}, 0, 0
            for x in w.get("sentences") or []:
                for u in x.get("uses") or []:
                    k = (facts.get(u) or {}).get("kind")
                    if u in refs or k == "context":
                        continue
                    if k == "design":
                        nd += 1
                        refs[u] = f"D{nd}"
                    else:
                        nm += 1
                        refs[u] = str(nm)
            m = next((x for x in self.models if self.nick(x) == w.get("model")), None)
            story = " ".join(self._sent(x, refs) for x in w.get("sentences") or [])
            ev_m = "".join(f'<div><sup class="r">{r}</sup> {e(facts[u]["text"])}</div>' for u, r in refs.items() if not r.startswith("D"))
            ev_d = "".join(f'<div><sup class="d">{r}</sup> {e(facts[u]["text"])}</div>' for u, r in refs.items() if r.startswith("D"))
            blocks.append(f'<div class="wmodel" style="border-top-color:{self.color.get(m, "#0F1B33")}">'
                          f'<div class="wstory"><h3>{self.swatch(m) if m else ""}{e(w.get("model"))}</h3><p class="read">{story}</p></div>'
                          f'<div class="wev"><h5>Measured in this session</h5>{ev_m or "<div>None cited.</div>"}'
                          + (f'<h5 class="dh">From the model\'s design</h5>{ev_d}' if ev_d else "") + "</div></div>")
        dtab = ""
        dm = {self.nick(k): v for k, v in design.items()}
        if dm:
            rows_def = [("Parameters", "params_b", lambda v: f"{v:.2f} B"), ("Layers", "layers", fint),
                        ("Key-value heads per layer", "kv_heads", fint), ("Attention cache per token", "kv_cache_per_token", fint),
                        ("Vocabulary", "vocab_size", fint), ("Context window", "context_window", fint)]
            names = [self.nick(x) for x in self.models if self.nick(x) in dm]
            rows = [[label] + [fn(dm[n].get(k)) if dm[n].get(k) is not None else "–" for n in names] for label, k, fn in rows_def]
            dtab = ('<h3 class="wh">The design facts, side by side</h3>'
                    + self.table(["Design fact"] + [e(n) for n in names], rows, num=tuple(range(1, len(names) + 1))))
        return (f'<section class="page whyp">{self.head()}<h2>Why each model performed this way</h2>'
                '<p class="key">Numbers¹ point to values measured in this session. <span class="likely">Highlighted text</span> '
                'with a D reference rests on the model\'s published design and is a likely reason, not a measurement.</p>'
                + "".join(blocks) + dtab
                + '<p class="note">Written by the session\'s explainer model from the facts listed beside each model. '
                  'Every number and model name was checked against them.</p></section>')

    def page3(self) -> str:
        ef = self.I.call("efficiencyFrontier", default={}) or {}
        costs = {m: _num(self.row("cost_energy", m).get("cost_per_1k_flows_usd")) for m in self.models}
        if len(self.models) > 1 and all(v is not None for v in costs.values()):
            pts = [dict(label=self.nick(m), x=costs[m], y=_num(self.e2e(m).get("mean_latency_s")), color=self.color[m]) for m in self.models]
            svg = ch.scatter(pts, x_label="Cost per 1,000 flows", y_label="Latency per flow", x_fmt=lambda v: f"${v:.2f}",
                             y_fmt=ftime, good_corner="fast and cheap", labels=len(self.models) <= 2)
            title, expl = "Speed against cost", "Lower left is fast and cheap."
        elif len(self.models) > 1 and ef.get("points"):
            pts = [dict(label=self.nick(p["model"]), x=_num(p["x"]), y=_num(p["y"]), color=self.color.get(p["model"], "#6B7690"))
                   for p in ef["points"]]
            svg = ch.scatter(pts, x_label="Latency per flow", y_label=ef.get("y_label") or "Tokens per flow", x_fmt=ftime,
                             y_fmt=lambda v: f"{v:,.0f}", good_corner="fast and lean", labels=len(self.models) <= 2)
            title, expl = "Speed against token use", "Cost was not measured, so tokens stand in for it. Lower left is best."
        else:
            svg, title, expl = "", "", ""
        frontier = self.plain(self.answers.get("Which models are never beaten on two costs at once?") or "")
        nxt = f'<h2>What to do next</h2>{self.next_steps()}'
        if svg:
            legend = ("" if len(self.models) <= 2 else
                      '<div class="legend col">' + "".join(f'<span>{self.swatch(m)}{e(self.nick(m))}</span>' for m in self.models) + "</div>")
            top = (f'<h2>{e(title)}</h2><div class="two"><div class="panel">{svg}</div>'
                   f'<div>{legend}<p class="explain">{e(expl)} {e(frontier)}</p>{nxt}</div></div>')
        else:
            top = nxt
        many = len(self.models) > 2
        return f'<section class="page">{self.head()}{self.together() if many else ""}{top}{self.agent_split()}</section>'

    def agent_split(self) -> str:
        ag = (self.res.get("agents") or {}).get("per_model") or []
        if not ag:
            return ""
        blocks = []
        for m in ag:
            parts = [dict(label=f'{_ag(a["agent"])} {ftime(a.get("mean_latency_s"))}', value=_num(a.get("mean_latency_s")) or 0,
                          color=ch.AGENT[j % len(ch.AGENT)]) for j, a in enumerate(m.get("agents") or [])]
            o = m.get("overhead") or {}
            ans = self.answers.get("@agent:" + self._bare(m["model"]))
            if len(ag) > 2:
                blocks.append(f'<div class="ag"><p class="agm">{self.mname(m["model"])} <span>{e(self.plain(ans or ""))}</span></p>{ch.stacked(parts, height=16)}</div>')
                continue
            blocks.append(f'<div class="ag"><p class="agm">{self.mname(m["model"])} <span>{e(self.plain(ans or ""))}</span></p>'
                          f'{ch.stacked(parts)}' + (f'<p class="small">Hand-offs, where an earlier answer is sent again to the next agent, are '
                                                    f'{fpct(o.get("handoff_share_of_total"))} of all tokens, about {fint(o.get("handoff_tokens_per_flow"))} per flow (an estimate).</p>'
                                                    if o.get("handoff_tokens_per_flow") is not None else "") + "</div>")
        keys = "".join(f'<span><i class="sw" style="background:{ch.AGENT[j % len(ch.AGENT)]}"></i>{e(a["agent"].capitalize())}</span>'
                       for j, a in enumerate(ag[0].get("agents") or []))
        return f'<h2>Where the time goes, agent by agent</h2><div class="panel">{"".join(blocks)}<div class="akeys">{keys}</div></div>'

    def next_steps(self) -> str:
        from . import brief
        items = []
        ss = self.I.call("sampleSize", default={}) or {}
        if self.rel and ss and not ss.get("gap_detectable"):
            need = next((x.get("flows") for x in ss.get("needed") or [] if abs((x.get("target") or 0) - 0.05) < 1e-9), None)
            items.append(("Settle speed.", f"Run the same models again on about {fint(need)} flows per model." if need else "Run the same models again on more flows."))
        hint = (brief.optimisation_hint(self.res, None) or {}).get("text")
        if hint:
            items.append(("Optimise.", self.plain(hint)))
        if not self.real:
            items.append(("Measure for real.", "Run the benchmark on a GPU. This demo run has no real timings, memory or energy."))
        items.append(("Compare fairly.", f"Check these numbers only against runs on the same {'GPU' if self.real else 'setup'}, on Consistency in the app."))
        return '<ol class="next">' + "".join(f"<li><b>{e(a)}</b> {e(b)}</li>" for a, b in items) + "</ol>"

    # ================================================================ DETAIL PARTS
    def overview(self) -> str:
        s, im, pr = self.s, self.input_meta, self.prepared
        fm = s.get("feature_match") or {}
        kv = [["Source", e(f"{str(s.get('source_type', '')).upper()} ({im.get('source_file', '–')})")],
              ["Labels", "Labelled, so answers are also checked against reference labels" if s.get("accuracy_available") else "Unlabelled, efficiency and validity only"],
              ["Flows benchmarked", fint(s.get("n_flows"))],
              ["Candidate pool", fint(im.get("rows_total"))],
              ["Labels the agents choose from", e(", ".join(s.get("class_set") or []))],
              ["Feature match", e(self.plain(f"{fm.get('status', '–')}" + (f". {fm['note']}" if fm.get("note") else "")))],
              ["Selection mode", e(str(s.get("selection_mode") or "–").replace("_", " "))]]
        samp = pr.get("sampling") or {}
        if samp.get("description"):
            kv.append(["Sampling", e(self.plain(samp["description"]))])
        if pr.get("id"):
            kv.append(["Prepared set", e(pr["id"])])
        env = self.env
        kv.append(["Measured on", e(f"{env.get('gpu_name')}, driver {env.get('driver_version') or '–'}, CUDA {env.get('cuda_runtime_version') or '–'}, "
                                     f"torch {env.get('torch') or '–'}, transformers {env.get('transformers') or '–'}" if self.real
                                     else "Demo (mock provider), no GPU")])
        sid = self.res.get("session_identity") or {}
        if sid.get("prepared_set_sha256"):
            kv.append(["Prepared set fingerprint (SHA-256)", f'<span class="mono">{e(sid["prepared_set_sha256"])}</span>'])
        kv.append(["Models", e(", ".join(m["model"] + ("" if m.get("canonical", True) else " (extra model, not in the validated baseline)") for m in self.pm))])
        inp = self.card("What went into this run?", self.table(["", ""], kv, cls="kv"), answer="")
        rules = self.audit.get("rules") or []
        sel = ""
        if rules:
            rr = [[e(r["id"]), e("constraint" if r.get("kind") == "constraint" else r.get("type")),
                   "yes" if r.get("fired") else ("disabled" if not r.get("enabled", True) else "no"),
                   "–" if r.get("kind") == "constraint" else fint(r.get("admitted"))] for r in rules]
            sel = self.card("How were the flows picked?", self.table(["Rule", "Type", "Fired", "Flows admitted"], rr, num=(3,)),
                            answer="", intro=f"{len(self.audit.get('rules_fired') or [])} of {len(rules)} rules fired. "
                                             f"{fint(self.audit.get('selected'))} of {fint(self.audit.get('total_flows'))} flows were selected, "
                                             f"with a budget of {fint(self.audit.get('max_flows'))}.")
        kf = self.I.call("keyFindings", default=[]) or []
        find = self.card("Key findings", '<ul class="find">' + "".join(f"<li>{e(self.plain(x.get('text')))}</li>" for x in kf) + "</ul>",
                         answer="", note="Each line restates one stored number of this session.") if kf else ""
        trust = self.card("Can these results be trusted?", self.gpu_health_html(), answer=None)
        verdict = self.card("The session's full verdict", f'<p class="explain">{e(self.plain(self.rel["verdict"]))}</p>', answer="") if self.rel else ""
        return self.part("Overview", "What was run, the headline numbers and how far to trust them.", None,
                         [inp, self.lab_provenance_card(), self.lab_dataset_card(), self.lab_detectors_card(), verdict, sel, find, trust])

    # ---- labelled captures (Phase 7): where the data came from, and the data set ----
    def lab_provenance_card(self) -> str:
        p = self.res.get("data_provenance")
        if not p:
            return ""
        cap, ver, ids = p.get("capture") or {}, p.get("versions") or {}, p.get("ids") or {}
        from ..ingest.lab import class_with_technique
        kv = [["Capture", e(p.get("lab_run_id") or "–")],
              ["Classes", e(", ".join(class_with_technique(c) for c in (p.get("scenario_set") or [])) or "benign only")]]
        if p.get("purpose") and p["purpose"] != "benchmark":
            kv.append(["Purpose", e(p["purpose"])])
        kv += [["Captured", e(f"{ftime_iso(cap.get('start'))} to {ftime_iso(cap.get('end'))}" if cap.get("start") else "–")],
               ["Packets", fint(cap.get("packets")) + (f", {fint(cap.get('dropped'))} dropped" if cap.get("dropped") else ", none dropped")]]
        # the earlier laptop lab recorded these; an uploaded capture usually does not
        if cap.get("laptop_cpu_mean") is not None:
            kv.append(["Laptop CPU during capture", fpct(cap.get("laptop_cpu_mean"), 0)])
        if ver.get("suricata") or ver.get("et_open_rules"):
            kv.append(["Suricata", e(ver.get("suricata") or "–") + (f", ET Open {e(ver['et_open_rules'])}" if ver.get("et_open_rules") else "")])
        if ver.get("nginx") or ver.get("juice_shop"):
            kv.append(["Nginx / Juice Shop", e((ver.get("nginx") or "–") + " / " + (ver.get("juice_shop") or "–"))])
        kv += [["IDS model", e(ids.get("version") or "–") + (" (demo)" if ids.get("demo") else "") +
                (f", threshold {fnum(ids['threshold'], 3)}" if ids.get("threshold") is not None else "")]]
        return self.card("Where did this data come from?", self.table(["", ""], kv, cls="kv"), answer="",
                         note="This traffic was captured from staged attacks and each flow was labelled from the attack log, never from a detector. The models were measured later on the GPU.")

    def lab_dataset_card(self) -> str:
        d = self.res.get("lab_dataset")
        if not d:
            return ""
        det = d.get("detectors") or {}
        det_line = ", ".join(f"{fint(det[k])} {k}" for k in ("rf", "suricata", "both") if det.get(k)) or "–"
        cls = d.get("classes") or {}
        cls_rows = [[e(k), fint(cls[k])] for k in sorted(cls, key=lambda x: -cls[x])]
        excl = d.get("excluded") or {}
        excl_rows = [[e(k.replace("_", " ")), fint(excl[k])] for k in sorted(excl, key=lambda x: -excl[x]) if excl[k]]
        body = (f'<p class="read">The agents triaged these flows. A flow is an alert when the IDS Random Forest flags it '
                f'or Suricata raises an alert: {e(det_line)}.</p>')
        if cls_rows:
            body += self.table(["Class", "Flows"], cls_rows, num=(1,), cls="kv")
        if excl_rows:
            body += (f'<p class="read">{fint(d.get("excluded_total"))} flow(s) were excluded from labelling (no trustworthy class) '
                     f'and never benchmarked:</p>' + self.table(["Excluded", "Flows"], excl_rows, num=(1,), cls="kv"))
        return self.card("What was in the data set?", body, answer="")

    def lab_detectors_card(self) -> str:
        d = self.res.get("lab_dataset") or {}
        g = d.get("gate") or {}
        det = g.get("detectors") or {}
        if not det:
            return ""
        names = [("rf", "Random Forest"), ("suricata", "Suricata"), ("combined", "Either (the gate)")]
        rows = [[nm, fint(det[k].get("flagged")), fpct(det[k].get("recall"), 0), fpct(det[k].get("precision"), 0), fpct(det[k].get("false_positive_rate"), 1)]
                for k, nm in names if isinstance(det.get(k), dict)]
        if not rows:
            return ""
        intro = (f"A flow becomes an alert when the Random Forest flags it (score at or above {fnum(g.get('rf_threshold'), 3)}) "
                 f"or Suricata raises an alert. These figures are the detectors measured against the held-out labels, "
                 f"attack against benign. AgentMeter measures the models that triage the alerts, not the detectors.")
        return self.card("How did each detector do?", self.table(["Detector", "Flagged", "Recall", "Precision", "False alarms"], rows, num=(1, 2, 3, 4)),
                         answer="", intro=intro)

    def fmt_unit(self, v, unit):
        return {"s": ftime, "MB": fmb, "tokens": fint, "USD": fusd, "Wh": fwh, "%": fpct}.get(unit, lambda x: fnum(x, 2))(v)

    def gpu_health_html(self) -> str:
        g = self.res.get("gpu_health") or {}
        if not g.get("available"):
            return f'<p class="small">{e(self.plain(g.get("reason") or "GPU state was not recorded."))}</p>'
        rows = [[self.mname(m.get("model")), e(m.get("status")), fpct(m.get("clock_share"), 0), fnum(m.get("max_temp_c"), 0) + " °C" if m.get("max_temp_c") is not None else "–",
                 fpct(m.get("throttled_share"), 0), e(", ".join(_proc(x) for x in m.get("other_processes") or []) or "none")] for m in g.get("per_model") or []]
        return self.table(["Model", "GPU state", "Clock (share of max)", "Highest temperature", "Slowed down", "Other processes"], rows, num=(2, 3, 4))

    def ranking(self) -> str:
        pm = sorted(self.pm, key=lambda m: -(_num(self.saw(m["model"]).get("composite_100")) or 0))
        bars = self.bars([(m["model"], _num(self.saw(m["model"]).get("composite_100")), fnum(self.saw(m["model"]).get("composite_100"), 2)) for m in pm], True)
        p8 = self.res.get("phase8_efficiency_only") or {}
        rows = []
        for r in p8.get("saw_table") or []:
            rows.append([e(self.nick(r.get("model"))), fnum(r.get("composite_100") or r.get("saw_100"), 2), e(r.get("tier") or "–"), fint(r.get("rank"))])
        scores = self.card("What is each model's efficiency score?", '<div class="bars">' + bars + "</div>",
                           answer=(self.summ.get("ranking") or {}).get("h") or "",
                           )
        w = p8.get("weights") or {}
        weights = self.card("How much does each criterion count?",
                            self.table(["Criterion", "Weight"], [[e(k.replace("vram", "memory").capitalize()), f"{float(v):.2f}"] for k, v in w.items() if k != "accuracy"], num=(1,)))
        rs = self.res.get("rank_stability") or {}
        rk = ""
        if rs.get("per_model"):
            rows = [[self.mname(r["model"]), fpct(r.get("p_first"), 0), fnum(r.get("mean_rank"), 2), f'{fint(r.get("rank_p5"))} to {fint(r.get("rank_p95"))}',
                     fpct((r.get("p_lowest") or {}).get("latency"), 0), fpct((r.get("p_lowest") or {}).get("tokens"), 0)] for r in rs["per_model"]]
            rk = self.card("How sure is the ranking?", self.table(["Model", "First", "Mean rank", "Rank (90% of resamples)", "Fastest", "Fewest tokens"], rows, num=(1, 2, 3, 4, 5)),
                           note=rs.get("method"))
        ws = self.I.call("weightStability", default={}) or {}
        wsr = ""
        if ws.get("rows"):
            rows = []
            for r in ws["rows"]:
                if r.get("no_data"):
                    rows.append([e(r["criterion"].replace("vram", "memory").capitalize()), f'{fnum(r.get("stored"), 2)}', "no data", "–"])
                    continue
                st = r.get("stable") or [None, None]
                rows.append([e(r["criterion"].replace("vram", "memory").capitalize()), fnum(r.get("stored"), 2),
                             e(self.nick(r["leader"]) if r.get("leader") else "tie"), f"{fnum(st[0], 2)} to {fnum(st[1], 2)}"])
            wsr = self.card("How far can the weights move?", self.table(["Criterion", "Stored weight", "First at stored weight", "Stays first for weights"], rows, num=(1, 3)))
        ef = self.I.call("efficiencyFrontier", default={}) or {}
        fr = ""
        if ef.get("points") and len(self.models) > 1:
            pts = [dict(label=self.nick(p["model"]), x=_num(p["x"]), y=_num(p["y"]), color=self.color.get(p["model"], "#6B7690")) for p in ef["points"]]
            svg = ch.scatter(pts, x_label="Latency per flow", y_label=ef.get("y_label") or "", x_fmt=ftime, y_fmt=lambda v: f"{v:,.0f}", good_corner=None, height=220, labels=len(self.models) <= 2)
            rows = [[self.mname(p["model"]), ftime(p["x"]), fint(p["y"]), "yes" if p.get("frontier") else "no, beaten by " + e(", ".join(self.nick(x) for x in p.get("dominated_by") or []))] for p in ef["points"]]
            fr = self.card("Which models are never beaten on two costs at once?", f'<div class="two"><div>{svg}</div><div>' + self.table(["Model", "Latency / flow", e(ef.get("y_label") or ""), "On the frontier"], rows, num=(1, 2)) + "</div></div>")
        return self.part("Ranking", "Which model ranks first on the efficiency score, and how robust that order is.", "ranking",
                         [scores, weights, rk, wsr, fr])

    def reliability(self) -> str:
        orl = self.res.get("output_reliability") or {}
        cards = []
        ids = self.res.get("ids")
        if ids:
            i, lab = ids.get("ids") or {}, bool(ids.get("labelled"))
            gt = None if ids.get("sampled") else self.I.call("gateTotals")
            rows = [[self.mname(r["model"]), fint(r.get("alerts"))] + ([f'{fint(r.get("false_alarms_dismissed"))} of {fint(r.get("false_alarms"))}',
                    f'{fint(r.get("attacks_dismissed_by_llm"))} ({fpct(r.get("attacks_dismissed_by_llm_rate"))})',
                    (fpct(r.get("missed_total_rate")) if r.get("missed_total") is None else f'{fint(r.get("missed_total"))} ({fpct(r.get("missed_total_rate"))})')] if lab else []) +
                    [ftime((r.get("per_1k_incoming") or {}).get("time_s")), fusd((r.get("per_1k_incoming") or {}).get("cost_usd"))] for r in ids.get("per_model") or []]
            cards.append(self.card("What did the IDS pass on to the agents?", self.table(["Model", "Alerts"] + (["False alarms dismissed", "Attacks it dismissed", "Missed end to end"] if lab else []) + ["Time / 1,000 incoming", "Cost / 1,000 incoming"], rows, num=tuple(range(1, 8))),
                                   answer="", intro=(f"{gt['line']}. The gate cleared {gt['cleared_text']} of the flows without an LLM call." if gt else f"The IDS flagged {fint(ids.get('n_alerts'))} of the upload's {fint(ids.get('n_flows_in'))} flows, so {fpct(ids.get('llm_calls_saved_share'))} of LLM calls were saved. This run triaged {fint(ids.get('n_triaged'))} of the alerts."
                                          if ids.get("sampled") else f"The IDS flagged {fint(ids.get('n_alerts'))} of {fint(ids.get('n_flows_in'))} flows, so {fpct(ids.get('llm_calls_saved_share'))} of LLM calls were saved.")
                                   + (f" IDS recall {fpct(i.get('recall'))}, precision {fpct(i.get('precision'))}." if lab and not gt else "")))
        if orl.get("per_model"):
            rows = [[self.mname(r["model"]), fpct(r.get("valid_rate")), fint(r.get("unparseable")), fint(r.get("empty")), fint(r.get("truncated")),
                     fpct((r.get("verdict_consistency") or {}).get("rate"))] + ([fpct((r.get("reference_agreement") or {}).get("rate"))] if orl.get("labelled") else [])
                    for r in orl["per_model"]]
            cards.append(self.card("Did every flow get a usable answer?", self.table(["Model", "Valid answers", "Not a label", "Empty answer", "Hit token budget", "Verdict agrees"] + (["Matches reference label"] if orl.get("labelled") else []), rows, num=tuple(range(1, 7)))))
        acc = self.res.get("accuracy_stats") or {}
        if acc.get("labelled") and acc.get("per_model"):
            rows = [[self.mname(r["model"]), fpct(r.get("accuracy")), f'{fpct((r.get("ci95") or [None, None])[0], 0)} to {fpct((r.get("ci95") or [None, None])[1], 0)}', f'{fint(r.get("correct"))} of {fint(r.get("n"))}'] for r in acc["per_model"]]
            prs = [[e(f'{self.nick(p["a"])} vs {self.nick(p["b"])}'), fpct(p.get("difference")), f'{fint(p.get("only_a_right"))} / {fint(p.get("only_b_right"))}', fp(p.get("p_holm")), e(self.plain(p.get("verdict")))] for p in acc.get("pairs") or []]
            cards.append(self.card("Are the accuracy differences real?", self.table(["Model", "Accuracy", "95% range", "Correct"], rows, num=(1, 2, 3)) + self.table(["Pair", "Difference", "Only A right / only B right", "p (Holm)", "Verdict"], prs, num=(1, 2, 3)),
                                   note=acc.get("method")))
        cm = self.I.call("classMetrics", default={}) or {}
        if cm.get("available"):
            blocks = []
            for m in cm.get("models") or []:
                rows = [[e(c["cls"]), fint(c.get("support")), fpct(c.get("precision"), 0), fpct(c.get("recall"), 0), fnum(c.get("f1"), 2)] for c in m.get("classes") or []]
                mix = "; ".join(f'{x["truth"]} answered as {x["predicted"]} ({fint(x["count"])})' for x in (m.get("mixups") or [])[:3])
                blocks.append(f'<div class="sub"><p class="agm">{self.mname(m["model"])}</p>' + self.table(["Class", "Flows", "Precision", "Recall", "F1"], rows, num=(1, 2, 3, 4))
                              + (f'<p class="small">Most common mix-ups, {e(self.plain(mix))}.</p>' if mix else "") + "</div>")
            cards.append(self.card("Which classes does each model mix up?", '<div class="cols">' + "".join(blocks) + "</div>"))
        tri = self.res.get("triage") or {}
        if tri.get("per_model"):
            from ..pipeline.triage import effective_gate
            from .pdf_report import gate_text
            pri, lab = list(tri.get("priorities") or []), bool(tri.get("labelled"))
            rows = [[self.mname(r["model"]), e(self.plain(gate_text(effective_gate(r))))] + [fint((r.get("queue") or {}).get(p)) for p in pri]
                    + ([f'{fint(r.get("missed_attacks"))} ({fpct(r.get("missed_attack_rate"))})', f'{fint(r.get("false_escalations"))} ({fpct(r.get("false_escalation_rate"))})'] if lab else [])
                    for r in tri["per_model"]]
            pol = ", ".join(f"{c} to {p}" for c, p in (tri.get("policy") or {}).items())
            g = tri.get("gate") or {}
            cards.append(self.card("What would an analyst have to do?", self.table(["Model", "Triage gate"] + pri + (["Missed attacks", "False escalations"] if lab else []), rows, num=tuple(range(2, 2 + len(pri) + 2))),
                                   intro=f"The priority comes from the session's policy table ({pol}), not from the model. Context only, it does not change the score.",
                                   keep_note=True, note=(f"Gate, recommended only if missed attacks are at most {fpct(g.get('max_missed_attack_rate'))}, false escalations at most "
                                         f"{fpct(g.get('max_false_escalation_rate'))} and valid answers at least {fpct(g.get('min_valid_rate'))}.") if g else ""))
        socs = [(r["model"], self.I.call("socProjection", r, 0.99, 10000, with_res=False)) for r in tri.get("per_model") or []]
        socs = [(m, x) for m, x in socs if x]
        if socs:
            rows = [[self.mname(m), fint(x.get("escalations")), fint(x.get("escalate_attacks")), fint(x.get("investigations")), fint(x.get("analyst_queue")), fint(x.get("missed_attacks"))] for m, x in socs]
            cards.append(self.card("What would this look like in a real SOC?", self.table(["Model", "Escalated", "of which real attacks", "To investigate", "Analyst queue", "Missed attacks"], rows, num=(1, 2, 3, 4, 5)),
                                   intro="Out of 10,000 flows with 1% attacks, using each model's measured triage rates."))
        if orl.get("per_model") and any(r.get("format") or r.get("mitre") for r in orl["per_model"]):
            rows = [[self.mname(r["model"]), fpct((r.get("format") or {}).get("exact_rate")), fpct((r.get("mitre") or {}).get("consistent_rate")), fpct((r.get("mitre") or {}).get("match_rate"))] for r in orl["per_model"]]
            cards.append(self.card("Are the answers consistent?", self.table(["Model", "Reply is just a label", "Same technique per label", "Technique as configured"], rows, num=(1, 2, 3))))
        cards.append(self.card("Do the explanations match the verdict?", "", intro=""))
        fails = []
        for m in (self.res.get("agents") or {}).get("per_model") or []:
            for a in m.get("agents") or []:
                f = a.get("failures") or {}
                fails.append([self.mname(m["model"]), e(a["agent"]), fint(f.get("empty_output")), fint(f.get("hit_token_cap")), fint(f.get("unparseable_label")) if f.get("unparseable_label") is not None else "–", fpct(a.get("failure_rate"))])
        if fails:
            cards.append(self.card("Where do answers fail?", self.table(["Model", "Agent", "Empty", "At token budget", "Not a label", "Failure rate"], fails, num=(2, 3, 4, 5))))
        return self.part("Output reliability", "Whether the answers are usable, how they compare with reference labels, and what an analyst would face.", "reliability", cards)

    def performance(self) -> str:
        cards = []
        pc = self.res.get("per_class") or {}
        if pc.get("table"):
            rows = [[e(self.nick(r.get("model"))), e(r.get("class")), fint(r.get("n")), ftime(r.get("mean_latency_s")), fint(r.get("mean_tokens")), fmb(r.get("mean_vram_mb")), fpct(r.get("accuracy"), 0)] for r in pc["table"]]
            cards.append(self.card("Does the attack class change the cost?", self.table(["Model", "Class", "Flows", "Latency", "Tokens", "Working memory", "Accuracy"], rows, num=(2, 3, 4, 5, 6)), answer="", note=pc.get("note"), keep=False))
        ld = self.res.get("latency_distribution") or {}
        if ld.get("per_model"):
            h = self.I.call("latencyHistogram", default={}) or {}
            svg = ch.histograms([dict(label=self.nick(m["model"]), color=self.color.get(m["model"], "#6B7690"), bins=[b.get("count", 0) if isinstance(b, dict) else b for b in m.get("bins") or []],
                                      marks=[dict(label=k["key"], x=k["value"]) for k in m.get("marks") or [] if k["key"] in ("p50", "p95")]) for m in h.get("models") or []],
                                edges=h.get("edges") or [], x_fmt=ftime)
            rows = [[self.mname(r["model"]), fint(r.get("n")), ftime(r.get("p50")), ftime(r.get("p95")), ftime(r.get("p99")), ftime(r.get("mean_s")),
                     ftime((r.get("warmup") or {}).get("mean_steady_s")), e(self.plain((r.get("warmup") or {}).get("note") or "–"))] for r in ld["per_model"]]
            cards.append(self.card("How fast is each model?", svg + self.table(["Model", "Flows", "p50", "p95", "p99", "Mean", "Mean without the first 5", "Warm-up check"], rows, num=(1, 2, 3, 4, 5, 6))))
        lt = self.res.get("latency_trend") or {}
        if lt.get("per_model"):
            series = [dict(color=self.color.get(m["model"], "#6B7690"), points=[(p[0], p[2]) for p in m.get("points") or []],
                           faint_points=[(p[0], p[1]) for p in m.get("points") or []]) for m in lt["per_model"]]
            svg = ch.lines(series, y_fmt=ftime, x_label="Flow, in run order", y_label="latency")
            rows = [[self.mname(m["model"]), e({"stable": "steady", "slows_down": "slows down", "speeds_up": "speeds up"}.get((m.get("drift") or {}).get("verdict"), "not tested")), fnum((m.get("drift") or {}).get("ratio"), 2) + "×", e(self.plain((m.get("drift") or {}).get("note") or ""))] for m in lt["per_model"]]
            cards.append(self.card("Does it slow down during the run?", svg + self.table(["Model", "Trend", "Last quarter against first", "Detail"], rows, num=(2,))))
        cov = (self.res.get("advanced") or {}).get("latency_cov") or []
        if cov:
            rows = [[e(self.nick(r["model"])), ftime(r.get("mean_latency_s")), ftime(r.get("std_latency_s")), fnum(r.get("cov"), 3)] for r in cov]
            cards.append(self.card("How predictable is it?", self.table(["Model", "Mean", "Spread (SD)", "Coefficient of variation"], rows, num=(1, 2, 3)), answer=""))
        pdx = ((self.res.get("advanced") or {}).get("prefill_decode") or {}).get("per_model") or []
        if pdx:
            rows = [[e(self.nick(r["model"])), ftime(r.get("mean_prefill_s")), ftime(r.get("mean_decode_s"))] for r in pdx]
            cards.append(self.card("Reading or writing, where does the time go?", self.table(["Model", "Reading the prompt (prefill)", "Writing the answer (decode)"], rows, num=(1, 2)), answer=""))
        q = self.I.call("queueSim", 60, default={}) or {}
        if q.get("models"):
            rows = [[self.mname(m["model"]), fnum(m.get("capacity_per_min"), 1), fpct(min(1, m.get("utilisation") or 0)), "yes" if m.get("keeps_up") else "no",
                     ftime(m.get("mean_wait_s")), ftime(m.get("p95_wait_s")), fint(m.get("max_queue"))] for m in q["models"]]
            cards.append(self.card("How many flows can one GPU handle?", self.table(["Model", "Capacity / min", "GPU busy", "Keeps up?", "Mean wait", "p95 wait", "Longest queue"], rows, num=(1, 2, 4, 5, 6)),
                                   answer="", intro=f"At {fint(q.get('flows_per_min'))} incoming flows a minute, the web's default. One GPU handles one flow at a time, as measured.",
                                   note=q.get("method")))
        cs = self.res.get("cold_start") or {}
        if cs.get("per_model"):
            rows = [[self.mname(r["model"]), ftime(r.get("load_s")), ftime(r.get("first_flow_s")), ftime(r.get("median_rest_s")), ftime(r.get("first_flow_penalty_s"))] for r in cs["per_model"]]
            cards.append(self.card("How much does the first flow cost?", self.table(["Model", "Load time", "First flow", "Median of the rest", "First-flow penalty"], rows, num=(1, 2, 3, 4)), note=cs.get("note")))
        dr = self.res.get("drivers") or {}
        if dr.get("per_model"):
            blocks = []
            for m in dr["per_model"]:
                rows = [[e(f["feature"]), fnum(f.get("rho_latency"), 2), fnum(f.get("rho_tokens"), 2), fp(f.get("p_latency"))] for f in (m.get("features") or [])[:6]]
                blocks.append(f'<div class="sub"><p class="agm">{self.mname(m["model"])}</p>' + self.table(["Flow feature", "With latency", "With tokens", "p (latency)"], rows, num=(1, 2, 3)) + "</div>")
            cards.append(self.card("Which flows are slow, and why?", '<div class="cols">' + "".join(blocks) + "</div>"))
        mem = self.res.get("memory") or {}
        if mem.get("per_model"):
            rows = [[self.mname(r["model"]), fmb(r.get("weights_mb")), fmb(r.get("working_mean_mb")), fmb(r.get("working_peak_mb")), fmb(r.get("total_peak_mb")), fmb(r.get("device_peak_nvml_mb"))] for r in mem["per_model"]]
            cards.append(self.card("How much GPU memory does it need?", self.table(["Model", "Model weights", "Working, mean", "Working, highest", "Total peak", "Device peak (NVML)"], rows, num=(1, 2, 3, 4, 5)),
                                   note=" ".join(v for v in (mem.get("notes") or {}).values() if v)))
        tp = (self.res.get("advanced") or {}).get("throughput") or []
        if tp:
            rows = [[e(self.nick(r["model"])), fnum(r.get("tokens_per_s"), 1), fint(r.get("mean_output_tokens"))] for r in tp]
            cards.append(self.card("How fast does it write?", self.table(["Model", "Output tokens per second", "Output tokens per flow"], rows, num=(1, 2)), answer=""))
        ef = self.res.get("effect_sizes") or {}
        if ef.get("metrics") and not ef.get("skipped"):
            lab = {"latency_s": "Latency per flow", "peak_vram_mb": "Working memory", "tokens_per_flow": "Tokens per flow"}
            rows = []
            for r in ef["metrics"]:
                if not r.get("available"):
                    rows.append([e(lab.get(r["metric"], r["metric"])), "–", "–", "–", e(self.plain(r.get("reason") or "not available")), "–"])
                    continue
                f = ftime if r["metric"] == "latency_s" else (fmb if "vram" in r["metric"] else lambda v: fnum(v, 1))
                rows.append([e(lab.get(r["metric"], r["metric"])), f"{r['cliffs_delta']:+.2f}", e(r.get("magnitude")), f(r.get("diff_mean_a_minus_b")),
                             f"{f(r.get('ci95_low'))} to {f(r.get('ci95_high'))}", fp(r.get("kruskal_wallis_p"))])
            cards.append(self.card("Is the difference real?", self.table(["Measure", "Cliff's delta", "Size", "Mean gap A minus B", "95% range", "Kruskal-Wallis p"], rows, num=(1, 3, 4, 5)),
                                   intro=f"Compared, A = {self.nick(ef.get('model_a'))} and B = {self.nick(ef.get('model_b'))}.", note=ef.get("method")))
        ss = self.I.call("sampleSize", default={}) or {}
        if ss.get("needed") and len(self.models) > 1:
            rows = [[fpct(x.get("target"), 0), fint(x.get("flows")), fint(self.s.get("n_flows"))] for x in ss["needed"]]
            cards.append(self.card("How many flows are needed to tell models apart?", self.table(["To detect a latency difference of", "Flows per model", "This session"], rows, num=(1, 2)),
                                   note="80% power at the 5% level, from each model's measured spread."))
        return self.part("Performance", "How fast each model is, how steady, what drives it, and whether the gaps are real.", "performance", cards)

    def agents(self) -> str:
        ag = (self.res.get("agents") or {}).get("per_model") or []
        cards = []
        for m in ag:
            rows = [[e(a["agent"]), ftime(a.get("mean_latency_s")), fpct(a.get("latency_share")), fint(a.get("mean_input_tokens")), fint(a.get("mean_output_tokens")),
                     fpct(a.get("token_share")), fmb(a.get("mean_peak_vram_mb"))] for a in m.get("agents") or []]
            parts = [dict(label=_ag(a["agent"]), value=_num(a.get("mean_latency_s")) or 0, color=ch.AGENT[j % len(ch.AGENT)]) for j, a in enumerate(m.get("agents") or [])]
            cards.append(self.card(f"{self.nick(m['model'])}: where does the time go?", ch.stacked(parts) + self.table(["Agent", "Latency", "Share of flow time", "Tokens in", "Tokens out", "Token share", "Working memory"], rows, num=(1, 2, 3, 4, 5, 6)),
                                   key="@agent:" + self._bare(m["model"])))
        hg = self.I.call("handoffGraph", default={}) or {}
        if hg.get("per_model"):
            rows = [[self.mname(m["model"]), e(_ag(x["from"])), e(_ag(x["to"])), fint(x.get("tokens"))] for m in hg["per_model"] for x in m.get("edges") or []]
            if rows:
                cards.append(self.card("What do agents pass to each other?", self.table(["Model", "From", "To", "Tokens re-sent per flow"], rows, num=(3,))))
        pc = self.res.get("prompt_composition") or {}
        if pc.get("per_model"):
            rows = [[self.mname(m["model"]), e(_ag(a["agent"])), fint(a.get("input_tokens")), fint(a.get("system_tokens")), fint(a.get("feature_tokens")), fint(a.get("handoff_tokens")),
                     fint(a.get("other_tokens")), fpct(a.get("cacheable_share"), 0)] for m in pc["per_model"] for a in m.get("agents") or []]
            cards.append(self.card("What are the prompts made of?", self.table(["Model", "Agent", "Input", "System", "Features", "Hand-off", "Other", "Cacheable"], rows, num=(2, 3, 4, 5, 6, 7)), note=pc.get("note")))
        ra = self.I.call("removeAgent", default={}) or {}
        if ra.get("per_model"):
            rows = [[self.mname(m["model"]), e(_ag(a["agent"])), ftime(a.get("saves_s")), fpct(a.get("saves_share"), 0), fint(a.get("saves_tokens")),
                     e(", ".join(a.get("readers") or []) or "nobody")] for m in ra["per_model"] for a in m.get("agents") or [] if a.get("agent") != ra.get("label_agent")]
            if rows:
                cards.append(self.card("What if one agent were removed?", self.table(["Model", "Remove", "Time saved / flow", "Share of flow time", "Tokens saved / flow", "Who loses its answer"], rows, num=(2, 3, 4)),
                                   intro=f"The {ra.get('label_agent')} agent gives the answer, so it cannot be removed."))
        bt = self.I.call("budgetTuning", default=[]) or []
        if bt:
            rows = [[self.mname(m["model"]), e(a["agent"]), fint(a.get("budget")), fpct(a.get("hit_rate"), 0), f'{fint(a.get("p50"))}, {fint(a.get("p95"))}, {fint(a.get("max"))}',
                     e(("lower to about " + fint(a.get("suggest"))) if a.get("advice") == "lower" else ("raise it" if a.get("advice") == "raise" else "keep"))] for m in bt for a in m.get("agents") or []]
            cards.append(self.card("Are the token budgets right?", self.table(["Model", "Agent", "Budget", "Hits it", "Writes (median, p95, max)", "Advice"], rows, num=(2, 3))))
        ca = self.I.call("classAgentTime", default={}) or {}
        if ca.get("per_model"):
            agents = ca.get("agents") or []
            rows = [[self.mname(m["model"]), e(r["cls"])] + [ftime(next((p["s"] for p in r.get("parts") or [] if p["agent"] == a), None)) for a in agents] + [ftime(r.get("total")), e(r.get("slowest_agent"))]
                    for m in ca["per_model"] for r in m.get("rows") or []]
            cards.append(self.card("Which attack classes take longest, agent by agent?", self.table(["Model", "Class"] + [e(a) for a in agents] + ["Total", "Slowest step"], rows, num=tuple(range(2, 3 + len(agents)))), keep=False))
        return self.part("Agents", "How each agent in the pipeline spends time and tokens, and where the pipeline could be trimmed.", "agents", cards)

    def cost(self) -> str:
        ce = self.res.get("cost_energy") or {}
        cards = []
        if ce.get("per_model"):
            rows = [[self.mname(r["model"]), fusd(r.get("cost_per_1k_flows_usd")) if r.get("cost_per_1k_flows_usd") is not None else e(self.plain(r.get("cost_status"))),
                     fwh(r.get("wh_per_flow")) if r.get("wh_per_flow") is not None else e(self.plain(r.get("energy_status"))), fwh(r.get("wh_per_flow_net_idle")),
                     fwh(r.get("wh_per_1k_flows")), (fnum(r.get("mean_power_w"), 0) + " W") if r.get("mean_power_w") is not None else "–",
                     (fnum(r.get("idle_power_w"), 0) + " W") if r.get("idle_power_w") is not None else "–"] for r in ce["per_model"]]
            pr = ce.get("price") or {}
            pl = (f"GPU price ${pr['usd_per_hour']:.3f} an hour, from {pr.get('source')}, fetched {pr.get('fetched_at')}." if pr.get("usd_per_hour") is not None
                  else f"No GPU price ({self.plain(pr.get('reason') or 'not set')}).")
            cards.append(self.card("What does it cost per 1,000 flows?", self.table(["Model", "Cost / 1,000 flows", "Energy / flow (board)", "Energy / flow (net of idle)", "Energy / 1,000 flows", "Mean power", "Idle power"], rows, num=(1, 2, 3, 4, 5, 6)),
                                   intro=pl, note=" ".join(v for k, v in (ce.get("notes") or {}).items() if v)))
        ee = self.I.call("energyEfficiency", default={}) or {}
        if ee.get("measured"):
            rows = [[self.mname(m["model"]), fwh(m.get("wh_per_flow")), fint(m.get("flows_per_kwh")), fnum(m.get("tokens_per_wh"), 0)] for m in ee.get("models") or []]
            cards.append(self.card("How energy-efficient is each model?", self.table(["Model", "Energy / flow", "Flows per kWh", "Tokens per Wh"], rows, num=(1, 2, 3))))
        gt = self.I.call("gpuTimeline", default=None)
        if gt and gt.get("sampled") and gt.get("points"):
            pts = gt["points"]
            series = [dict(color="#E8742A", points=[(p["t"], p["power_w"]) for p in pts])]
            svg = ch.lines(series, y_fmt=lambda v: f"{v:.0f} W", x_label="Seconds into the run", y_label="board power", y_min=0)
            wins = "; ".join(f'{self.nick(w["model"])} {fnum(w["from_s"], 0)} to {fnum(w["to_s"], 0)} s' for w in gt.get("windows") or [])
            cards.append(self.card("What did the GPU do during the run?", svg, answer="", intro=f"Board power over the whole run, sampled every {fnum(gt.get('interval_s'), 1)} s. Each model's turn, {wins}."))
        ic = self.I.call("idleCost", default={}) or {}
        if ic.get("measured") and self.answers.get("How much does an idle GPU cost?"):
            cards.append(self.card("How much does an idle GPU cost?", f'<p class="small">{e(self.plain(self.answers.get("How much does an idle GPU cost?") or ""))}</p>', answer=""))
        wp = self.I.call("workloadProjection", {"flows_per_day": 10000}, default={}) or {}
        if wp.get("models"):
            rows = [[self.mname(m["model"]), fnum(m.get("gpu_hours_per_day"), 2), fint(m.get("capacity_per_gpu_day")), fint(m.get("gpus_needed")), fusd(m.get("cost_per_day")), fusd(m.get("cost_per_month"))] for m in wp["models"]]
            cards.append(self.card("What would my volume cost?", self.table(["Model", "GPU-hours / day", "Max flows / GPU / day", "GPUs needed", "Cost / day", "Cost / 30 days"], rows, num=(1, 2, 3, 4, 5)),
                                   answer="", intro="At 10,000 flows a day, the web's default, at this run's measured speed and GPU price."))
        cv = self.I.call("costPerValid", default=[]) or []
        if cv:
            rows = [[self.mname(r["model"]), fpct(r.get("valid_rate")), fnum(r.get("flows_per_valid"), 2), ftime(r.get("gpu_s_per_valid")), fusd(r.get("usd_per_1k_valid")), fwh(r.get("wh_per_valid"))] for r in cv]
            cards.append(self.card("What does each usable answer cost?", self.table(["Model", "Valid answers", "Flows per valid answer", "GPU time / valid", "Cost / 1,000 valid", "Energy / valid"], rows, num=(1, 2, 3, 4, 5))))
        return self.part("Cost and energy", "What the run cost in money and energy, and what a real workload would cost.", "cost", cards)

    def recommendations(self) -> str:
        from .pdf_report import recommendation_lines
        cards = []
        rec = recommendation_lines(self.res)
        cards.append(self.card("Which model should I deploy?", '<ul class="find">' + "".join(f"<li>{e(self.plain(l))}</li>" for l in rec["lines"]) + "</ul>"
                               + (f'<p class="small">{e(self.plain(rec["hint"]))}</p>' if rec.get("hint") else ""), answer=""))
        rows = []
        for key, label in self._PRIO:
            r = self.I.call("recommend", key, 0.9, default=None)
            if not r or not r.get("best"):
                continue
            rows.append([e(label[0].upper() + label[1:]), e(self.nick(r["best"]["model"])), self.fmt_unit(r["best"].get("value"), r.get("unit")),
                         e(self.nick((r.get("runner_up") or {}).get("model")) if r.get("runner_up") else "–"), "yes" if r.get("tie") else "no"])
        if rows:
            cards.append(self.card("Which model is best for my priority?", self.table(["Priority", "Best", "Value", "Next", "Too close to call"], rows),
                                   answer="", intro="Among models with at least 90% usable answers."))
        fit = self.I.call("deploymentFit", default={}) or {}
        if fit.get("profiles"):
            rows = []
            for i, p in enumerate(fit["profiles"]):
                cells = []
                for m in fit.get("models") or []:
                    c = (m.get("cells") or [])[i] if i < len(m.get("cells") or []) else {}
                    r = c.get("result")
                    cells.append({"pass": "fits", "fail": "does not fit", "no_data": "no data"}.get(r, e(r or "–")))
                rows.append([e(p.get("label"))] + cells)
            cards.append(self.card("Which deployment setups does each model fit?", self.table(["Setup"] + [self.mname(m["model"]) + f'<br><small>{fint(m.get("passes"))} of {len(fit["profiles"])} fit</small>' for m in fit.get("models") or []], rows)))
        dh = self.decision or self.res.get("decision_helper")
        if dh:
            if not dh.get("limits_set"):
                body = '<p class="small">No limits were set for this PDF. Set them on the session\'s Recommendations page and download the PDF from there to include them.</p>'
            else:
                lims = ", ".join(f"{v.get('label')} {v['value']:g} {v.get('unit', '')}".strip() for v in (dh.get("inputs") or {}).values() if v.get("value") is not None)
                rows = [[self.mname(m["model"]), e(m.get("result")), e(self.plain(", ".join(f"{r['rule']} {r['result']}" for r in m.get("rows") or [] if r["result"] != "not_set")))] for m in dh.get("per_model") or []]
                body = f'<p class="small">Limits, {e(lims)}.</p>' + self.table(["Model", "Result", "Details"], rows)
            cards.append(self.card("Does a model fit your limits?", body, answer="", note=dh.get("framing")))
        s3 = self.res.get("recommendation_stage3") or {}
        if s3:
            allr = s3.get("rules") or []
            rows = [[e(r["rule"]), e(self.nick(r["model"])), e(r.get("condition")), e(r["result"]), e(", ".join(r.get("sources") or [])), e(r.get("fetched_at") or "–")]
                    for r in allr if r.get("result") != "no_data"]
            nod = len(allr) - len(rows)
            notes = "".join(f"<li>{e(self.plain(n.get('note')))}</li>" for n in s3.get("notes") or [])
            ids = sorted({r["rule"] for r in allr if r.get("result") == "no_data"})
            nd = (f'<p class="small">{nod} of {len(allr)} context rule checks had no data'
                  + (f" (Hugging Face metadata {e(s3.get('metadata_status'))})" if s3.get("metadata_status") not in (None, "ok") else "")
                  + f'. Rules without data, {e(", ".join(ids))}.</p>') if nod else ""
            cards.append(self.card("What is known about these models?", (f'<ul class="find">{notes}</ul>' if notes else "") + self.table(["Rule", "Model", "Condition", "Result", "Source", "Fetched at"], rows) + nd,
                                   answer="", intro="Context from the Hugging Face model pages. It never changes a score, a rank or the verdict.", keep=False))
        return self.part("Recommendations", "Which model to deploy for which need, and what is known about each model.", "recommendations", cards)

    def across(self) -> str:
        """Every run of this run's Size & agents group side by side (the web's Across the runs cards)."""
        g = self.group
        if len(g) < 2:
            return ""
        rows = [[e(r["label"]) + (" (this run)" if r.get("me") else ""), fint(r.get("agents")), ftime(r.get("latency_s")), ftime(r.get("p95_s")),
                 (e(_ag(r.get("slowest"))) + f' {fpct(r.get("slowest_share"))}') if r.get("slowest") else "–",
                 fint(r.get("tokens")), fpct(r.get("resent")), fpct(r.get("valid")), fusd(r.get("cost_1k")),
                 fint(r.get("wh_1k"))] for r in g]
        lo = min(g, key=lambda r: (r.get("agents") or 0)); hi = max(g, key=lambda r: (r.get("agents") or 0))
        intro = (f"The same alerts, GPU and threshold, at {len(g)} model sizes and numbers of agents."
                 + (f" From {lo['agents']} to {hi['agents']} agents the time per flow goes from {ftime(lo.get('latency_s'))} to {ftime(hi.get('latency_s'))}."
                    if lo is not hi and lo.get("agents") != hi.get("agents") and lo.get("latency_s") and hi.get("latency_s") else ""))
        card = self.card("Across the runs", self.table(["Run", "Agents", "Time / flow", "p95", "Slowest step", "Tokens / flow", "Re-sent context",
                                                         "Valid answers", "Cost / 1,000", "Wh / 1,000"], rows, num=(1, 2, 3, 5, 6, 7, 8, 9)),
                         answer="", intro=intro)
        return self.part("Across the runs", "Every run of this comparison of model size and number of agents.", None, [card])

    # ================================================================ COVER + CONTENTS (2026-12-25 redesign)
    def _shape(self) -> str:
        """Which layout shape this run is: comparison / sweep / matrix / single. Full use in a later phase."""
        many = len(self.models) > 1
        sweep = len(self.group) >= 2
        if many and sweep:
            return "matrix"
        if many:
            return "comparison"
        if sweep:
            return "sweep"
        return "single"

    def cover(self) -> str:
        s, env = self.s, self.env
        date = (self.job.get("finished_at") or self.job.get("created_at") or "")[:10]
        gpu = (env.get("gpu_name") if self.real else "Mock provider (demo), no GPU") or "GPU unknown"
        titles = {"matrix": ("Combined matrix report", "Model &amp; Configuration<br>Benchmark"),
                  "comparison": ("Model comparison report", "Model Comparison<br>Benchmark"),
                  "sweep": ("Configuration sweep report", "Configuration<br>Sweep"),
                  "single": ("Session report", "Session<br>Benchmark Report")}
        dt, title = titles[self._shape()]
        st = ("Resource efficiency and triage quality of LLM agents triaging network flows, "
              "measured on one capture under matched conditions.")
        if len(self.models) > 1:
            models_v = (f"{len(self.models)} (" + e(", ".join(self.nick(m) for m in self.models[:3]))
                        + (", …" if len(self.models) > 3 else "") + ")")
        else:
            lab = ((s.get("variant") or {}).get("label")) if isinstance(s.get("variant"), dict) else None
            models_v = e(self.nick(self.models[0]) + (f" · {lab}" if lab else "")) if self.models else "–"
        sweep = len(self.group) >= 2
        meta = [("Run identifier", e(self.job.get("job_id") or s.get("run_id") or "–")),
                ("Evaluation date", e(date or "–")),
                ("Compute", e(gpu)),
                ("Setup", e(self.setup_text() if self.real else "no quantisation (demo)")),
                ("Models", models_v),
                ("Sample", f"{fint(s.get('n_flows'))} flows" + (f" · {len(self.group)} configurations" if sweep else ""))]
        rows = "".join(f'<div class="c"><span class="l">{e(l)}</span><span class="v">{v}</span></div>' for l, v in meta)
        chip = ('<span class="chip warn">Demo · mock provider</span>' if not self.real
                else '<span class="chip">Internal · Benchmark deliverable</span>')
        frame = ("This report measures the resource cost and output validity of the triage workload. Triage "
                 "disposition is operational context, not a certified threat-detection result.")
        return (f'<section class="cover"><div class="cbrand"><img class="mark" src="{_logo_uri()}" alt="">AgentMeter</div>'
                f'<div class="hero"><div class="dt">{dt}</div><div class="tt">{title}</div><div class="st">{e(st)}</div></div>'
                f'<div class="cmeta">{rows}</div>'
                f'<div>{chip}<div class="cframe">{e(frame)}</div></div></section>')

    def contents(self, has_across: bool, has_context: bool, has_findings: bool) -> str:
        items = [("Overview", "Executive Summary", "Verdict, gate and recommendation", "sec-summary", True),
                 ("Approach", "Scope, Data & Detection", "Setup, dataset and detectors", "sec-scope", True),
                 ("Evidence", "Across the Runs", "Every size and agent configuration", "sec-across", has_across),
                 ("Evidence", "Every Measure", "Per-metric charts and targets", "sec-charts", True),
                 ("Evidence", "Agent Timing", "Where the time goes per agent", "sec-agenttime", True),
                 ("Evidence", "Efficiency Ranking", "SAW score and criterion weights", "sec-ranking", True),
                 ("Evidence", "Triage & Reliability", "Accuracy, disposition and validity", "sec-reliability", True),
                 ("Evidence", "Performance Detail", "Latency, memory and throughput", "sec-performance", True),
                 ("Evidence", "Agents", "Per-agent breakdown", "sec-agents", True),
                 ("Evidence", "Cost & Energy", "Unit cost, power and volume", "sec-cost", True),
                 ("Action", "Findings & Remediation", "Ranked issues with actions", "sec-findings", has_findings),
                 ("Guidance", "Recommendations", "Deployment guidance", "sec-recommendations", True),
                 ("Reference", "Model Context", "Hugging Face model context", "sec-context", has_context)]
        cells = "".join(f'<a class="tocitem" href="#{a}"><span class="lead">{e(lead)}</span>'
                        f'<span class="ti">{e(t)}</span><span class="ds">{e(d)}</span></a>'
                        for lead, t, d, a, present in items if present)
        return f'<section class="page"><h1>Contents</h1><div class="toc2">{cells}</div></section>'

    # ================================================================ TAXONOMY SAFEGUARD (Phase 5)
    def phantom_classes(self) -> list:
        """Label-menu classes the capture does not contain (zero benchmarked flows)."""
        cs = self.s.get("class_set") or []
        classes = (self.res.get("lab_dataset") or {}).get("classes") or {}
        if not cs or not classes:
            return []
        present = {k for k, v in classes.items() if (v or 0) > 0}
        return [c for c in cs if c not in present]

    def taxonomy_callout(self) -> str:
        ph = self.phantom_classes()
        if not ph:
            return ""
        names = self.andlist([e(c) for c in ph])
        return (f'<div class="callout"><b>Taxonomy note.</b> The label menu offered to the agents included '
                f'{names}, which this capture does not contain. The accuracy and confusion figures below were '
                f'produced against this wider menu and understate the accuracy that is actually reachable. The '
                f'label set should be corrected to the capture taxonomy and the run repeated.</div>')

    # ================================================================ FINDINGS AND REMEDIATION (Phase 3)
    def _findings(self) -> list:
        """Honest, data-tied findings. Each guarded so a missing signal just omits its finding."""
        F = []
        al = self.andlist
        # Gate (High)
        tri = (self.res.get("triage") or {}).get("per_model") or []
        gated = [(m.get("model"), (m.get("gate") or {}).get("passed"))
                 for m in tri if isinstance(m.get("gate"), dict) and m["gate"].get("passed") is not None]
        if gated:
            passing = [n for n, p in gated if p]
            failing = [n for n, p in gated if p is False]
            if failing and not passing:
                who = "No model" if len(gated) > 1 else "The model"
                F.append(dict(sev="high", title="No configuration meets the triage gate",
                              obs=f"{who} passed the triage acceptance gate on this run ({len(failing)} of {len(gated)} evaluated did not).",
                              impact="Autonomous triage is not supported. Any deployment must keep an analyst in the loop.",
                              action="Treat the closest configuration as a tuning baseline and re-evaluate against the gate after tuning."))
            elif failing:
                F.append(dict(sev="high", title="Some configurations fail the triage gate",
                              obs=f"{al([self.nick(n) for n in failing])} did not pass the gate, while {al([self.nick(n) for n in passing])} did.",
                              impact="Only the passing configurations are candidates for supervised triage.",
                              action="Carry the passing configurations forward and drop or tune the ones that fail."))
        # Measurement validity: GPU not clean (High)
        gh = (self.res.get("gpu_health") or {}).get("per_model") or []
        if any(m.get("other_processes") or ((m.get("clock_share") or 1) < 0.9) or ((m.get("throttled_share") or 0) > 0.0) for m in gh):
            F.append(dict(sev="high", title="Measurement validity: the GPU was not in a clean state",
                          obs="At least one model ran while the GPU was shared, below full clock, or throttled. Timing and energy figures are affected.",
                          impact="Latency, cost and throughput are not comparable to an exclusive-GPU baseline.",
                          action="Re-run on a dedicated GPU and treat the current timing figures as provisional."))
        # Agent-count effect (Medium), sweep only
        g = self.group
        if len(g) >= 2:
            hi = max(g, key=lambda r: r.get("agents") or 0)
            lo = min(g, key=lambda r: r.get("agents") or 0)
            if (hi.get("agents") or 0) > (lo.get("agents") or 0) and hi.get("valid") is not None and lo.get("valid") is not None and hi["valid"] < lo["valid"]:
                F.append(dict(sev="med", title="More agents reduced valid answers without improving the gate",
                              obs=f"At {hi.get('agents')} agents the valid-answer rate fell to {fpct(hi.get('valid'))} from {fpct(lo.get('valid'))} at {lo.get('agents')} agents.",
                              impact="Deeper pipelines add cost and re-sent context with no accuracy pay-off.",
                              action="Cap the production pipeline at the agent count that holds validity high."))
        # Taxonomy (Medium)
        ph = self.phantom_classes()
        if ph:
            F.append(dict(sev="med", title="The label menu carried classes absent from the capture",
                          obs=f"The agents could choose {al([e(c) for c in ph])}, which the capture does not contain.",
                          impact="Accuracy and confusion figures were produced against a mismatched label set and understate reachable accuracy.",
                          action="Correct the label set to the capture taxonomy and re-run for valid class-level accuracy."))
        # Token budget (Informational)
        bt = self.I.call("budgetTuning", default=[]) or []
        low = [a for m in bt for a in (m.get("agents") or []) if a.get("advice") == "lower" and a.get("suggest")]
        if low:
            a = low[0]
            F.append(dict(sev="info", title="Token budgets are over-provisioned",
                          obs=f"The {e(a.get('agent'))} step never approaches its budget of {fint(a.get('budget'))}, and the data suggests about {fint(a.get('suggest'))}.",
                          impact="Some cost head-room is available with no effect on the verdicts.",
                          action="Lower the step token budget toward the suggested value."))
        order = {"high": 0, "med": 1, "info": 2}
        F.sort(key=lambda f: order.get(f["sev"], 3))
        return F

    def findings_section(self) -> str:
        F = self._findings()
        if not F:
            return ""
        badge = {"high": ("high", "High"), "med": ("med", "Medium"), "info": ("neutral", "Informational")}
        sev_cls = {"high": "sev-high", "med": "sev-med", "info": ""}
        cards = []
        for i, f in enumerate(F, 1):
            bc, bl = badge.get(f["sev"], ("neutral", "Note"))
            cards.append(
                f'<div class="finding {sev_cls.get(f["sev"], "")}"><div class="hd"><span class="id">F-{i}</span>'
                f'<span class="ttl">{e(f["title"])}</span><span class="badge {bc}">{bl}</span></div>'
                f'<p><span class="k">Observation.</span> {e(f["obs"])}</p>'
                f'<p><span class="k">Operational impact.</span> {e(f["impact"])}</p>'
                f'<div class="rec"><span class="k">Recommended action.</span> {e(f["action"])}</div></div>')
        return ('<h2>Findings and remediation</h2>'
                '<p class="h2p">Ranked by severity. Each issue is stated once.</p>' + "".join(cards))

    # ================================================================ MATRIX HERO (Phase 4)
    def matrix_hero(self) -> str:
        """Model-by-configuration heatmap. Renders when a cross-model matrix data block is present
        (the backend does not emit one yet for single-session runs; the layout is ready for it)."""
        mx = self.res.get("matrix") or {}
        rows_in, cols = mx.get("rows") or [], mx.get("cols") or []
        if not rows_in or not cols:
            return ""
        vals = [c.get("saw") for r in rows_in for c in (r.get("cells") or []) if c.get("saw") is not None]
        lo, hi = (min(vals), max(vals)) if vals else (0, 1)

        def grade(v):
            if v is None or hi == lo:
                return 3
            return 1 + min(4, int((v - lo) / (hi - lo) * 5))
        head = "".join(f"<th>{e(c)}</th>" for c in cols)
        body = ""
        for r in rows_in:
            cells = ""
            for c in r.get("cells") or []:
                v = c.get("saw")
                cells += f'<td class="h{grade(v)}">{fnum(v, 1) if v is not None else "–"}</td>'
            body += f'<tr><th>{e(self.nick(r.get("model")))}</th>{cells}</tr>'
        tbl = f'<table class="heat"><thead><tr><th>Model</th>{head}</tr></thead><tbody>{body}</tbody></table>'
        return self.part("Model by configuration", "SAW efficiency across every model and configuration. Higher is better.", None, [tbl])

    def html(self) -> str:
        css = (_DIR / "report.css").read_text(encoding="utf-8").replace("{FONTS}", (_DIR / "fonts").as_uri())
        across_html, wp = self.across(), self.why_part()
        hero, findings = self.matrix_hero(), self.findings_section()
        has_across = bool(across_html.strip()) or bool(hero.strip())
        has_context, has_findings = bool(wp.strip()), bool(findings.strip())
        # Professional order: cover -> contents -> exec -> scope/data -> hero -> evidence -> findings -> conclusion -> appendix.
        body = (self.cover()
                + self.contents(has_across, has_context, has_findings)
                + f'<div id="sec-summary">{self.page1()}</div>'
                + f'<section class="detail" id="sec-scope">{self.taxonomy_callout()}{self.overview()}</section>'
                + (f'<div id="sec-across">{hero}{across_html}</div>' if has_across else "")
                + f'<div id="sec-charts">{self.page2()}</div>'
                + f'<div id="sec-agenttime">{self.page3()}</div>'
                + '<section class="detail">'
                + f'<div id="sec-ranking">{self.ranking()}</div>'
                + f'<div id="sec-reliability">{self.reliability()}</div>'
                + f'<div id="sec-performance">{self.performance()}</div>'
                + f'<div id="sec-agents">{self.agents()}</div>'
                + f'<div id="sec-cost">{self.cost()}</div>'
                + '</section>'
                + (f'<section class="detail" id="sec-findings">{findings}</section>' if has_findings else "")
                + f'<section class="detail" id="sec-recommendations">{self.recommendations()}</section>'
                + (f'<div id="sec-context">{wp}</div>' if has_context else ""))
        title = f"AgentMeter session report {self.job.get('job_id') or ''}".strip()
        return (f'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{e(title)}</title>'
                f'<meta name="keywords" content="{LAYOUT}{"-explained" if self.ex.get("cards") else ""}">'
                f'<style>{css}</style></head><body>{body}</body></html>')


def build_report_html(res: dict[str, Any], **kw: Any) -> str:
    return Report(res, **kw).html()


def build_report_pdf(res: dict[str, Any], **kw: Any) -> bytes:
    from weasyprint import HTML
    html = build_report_html(res, **kw)
    return HTML(string=html, base_url=str(_DIR)).write_pdf()
