"""The full PDF session report (agentmeter/session/report_html.py, 2026-11-24 design).

Fixtures in tests/fixtures/report/ are real /api/jobs/<id>/result outputs of mock runs (1, 2 and 4
models) plus one with synthetic GPU readings and the RTX 3090 numbers of DESIGN_BRIEF.md section 6
patched in (synth-real-two, TEST ONLY), so every real-GPU code path renders.
"""
import html
import io
import json
import re
from pathlib import Path

import pytest

pytest.importorskip("weasyprint")
pytest.importorskip("quickjs")

from agentmeter.session import report_charts as ch  # noqa: E402
from agentmeter.session.report_html import Report, build_report_html, build_report_pdf, ftime  # noqa: E402

FIX = Path(__file__).parent / "fixtures" / "report"
NAMES = ["mock-one", "mock-two", "mock-four", "synth-real-two"]


def load(name):
    return json.loads((FIX / f"{name}.json").read_text(encoding="utf-8"))


def text_of(h):
    body = h[h.index("<body>"):]
    return html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", body)))


@pytest.fixture(scope="module")
def rendered():
    return {n: build_report_html(load(n), job={"job_id": f"job_{n}"}) for n in NAMES}


@pytest.mark.parametrize("name", NAMES)
def test_every_part_is_there(rendered, name):
    t = text_of(rendered[name])
    for part in ("In plain words", "Setup", "Every measure, one chart each", "What to do next",
                 "Overview", "Ranking", "Output reliability", "Performance", "Agents", "Cost and energy",
                 "Recommendations"):
        assert part in t, part
    # general explanation of the system is not in the report (2026-11-24, the owner's cut)
    for gone in ("How each number is measured", "How a winner is decided", "How the efficiency score works",
                 "Methodology", "Words used in this report", "How to read the charts"):
        assert gone not in t, gone
    assert f"job_{name}" in t


@pytest.mark.parametrize("name", NAMES)
def test_no_leaked_placeholders_or_banned_punctuation(rendered, name):
    t = text_of(rendered[name])
    for bad in (r"\bNone\b", r"\bnan\b", r"\bNaN\b", r"undefined", "—", ";", r"\bL4\b", r"locked", r"NON-VALIDATED"):
        assert not re.search(bad, t), (bad, re.search(r".{60}" + bad + r".{40}", t))


def test_best_only_where_the_session_found_a_real_difference(rendered):
    t = text_of(rendered["synth-real-two"])
    # the only decided measure is working memory (Qwen); speed and tokens are ties
    assert t.count("Best: ") == 1 and "Best: Qwen2.5 7B, 35.5% better" in t
    assert "Tie" in t and "not tested" in t
    assert "Best: " not in text_of(rendered["mock-two"])          # a tie session names no best measure


def test_front_numbers_are_the_stored_ones(rendered):
    res = load("synth-real-two")
    t = text_of(rendered["synth-real-two"])
    for m in res["per_model"]:
        e = m["efficiency"]["end_to_end"]
        assert ftime(e["mean_latency_s"]) in t and ftime(e["p95_latency_s"]) in t
        assert f"{e['mean_tokens_per_flow']:,.0f}" in t
        assert f"{m['saw_efficiency_only']['composite_100']:.2f}" in t
    for r in res["memory"]["per_model"]:
        assert f"{r['total_peak_mb']:,.0f} MB" in t
    for r in res["cost_energy"]["per_model"]:
        assert f"${r['cost_per_1k_flows_usd']:,.2f}" in t
    # the picks include the tested win and the explanation of the untested speed lean
    assert "Pick Qwen2.5 7B if" in t and "working memory" in t
    assert "lean, not a result" in t


def test_missing_values_say_not_measured(rendered):
    t = text_of(rendered["mock-two"])
    assert "not measured" in t and "mock/CPU run" in t
    assert "Demo run" in t                                         # the demo banner on page 1


def test_single_model_report(rendered):
    t = text_of(rendered["mock-one"])
    assert "Is this model a fit" in t and "Pick " not in t and "Best: " not in t
    # the verdict is the triage gate first (labelled input), then speed and cost
    assert "Mistral 7B does not meet the triage gate. 14 alerts away." in t
    assert "It missed 16 of 16 attacks." in t and "limit at most 15%" in t
    assert "One model, so no head-to-head comparison" not in t
    assert "Target" in t                                           # bars compare with the score targets


def test_the_web_rules_word_the_answers(rendered):
    """Section answers come from web/insights.js (sectionAnswers), the same sentences as the web."""
    res = load("mock-two")
    rep = Report(res)
    t = text_of(rendered["mock-two"])
    answers = rep.answers
    assert answers, "insights.js answered nothing"
    for q in ("How fast is each model?", "Is the difference real?", "Did every flow get a usable answer?"):
        assert q in t and rep.plain(answers[q]) in t


def test_pdf_renders_with_page_numbers():
    pdf = build_report_pdf(load("mock-two"), job={"job_id": "job_x"})
    assert pdf[:5] == b"%PDF-"
    pypdf = pytest.importorskip("pypdf")
    r = pypdf.PdfReader(io.BytesIO(pdf))
    assert 10 <= len(r.pages) <= 45
    last = r.pages[-1].extract_text()
    assert f"{len(r.pages)} / {len(r.pages)}" in last          # enterprise footer: "NN / NN"


def test_charts_are_plain_svg():
    s = ch.scatter([dict(label="A", x=1.0, y=2.0, color="#000"), dict(label="B", x=2.0, y=1.0, color="#111")],
                   x_label="x", y_label="y", x_fmt=str, y_fmt=str)
    assert s.startswith("<svg") and s.count("<circle") == 2 and "<script" not in s
    assert ch.scatter([], x_label="x", y_label="y", x_fmt=str, y_fmt=str) == ""
    assert ch.model_colors(["Qwen/Qwen2.5-7B", "meta-llama/Llama-3"]) == {"Qwen/Qwen2.5-7B": "#0B86A6", "meta-llama/Llama-3": "#2E5BD8"}


def test_route_serves_the_full_report_and_falls_back(monkeypatch, tmp_path):
    """report_pdf_bytes: the full report by default, the plain one when it fails or is switched off."""
    from agentmeter.server import jobs_api
    res = load("mock-two")
    run = tmp_path / "run"
    run.mkdir()

    class Mgr:
        def result(self, jid):
            return res

        def get(self, jid):
            return {"job_id": jid, "run_dir": str(run)}

    calls = []
    import agentmeter.session.report_html as rh
    real = rh.build_report_pdf
    monkeypatch.delenv("AGENTMETER_PDF_LAYOUT", raising=False)
    monkeypatch.setattr(rh, "build_report_pdf", lambda r, **kw: calls.append("full") or real(r, **kw))
    full = jobs_api.report_pdf_bytes(Mgr(), "job_a")
    assert calls == ["full"] and full[:5] == b"%PDF-"

    def boom(r, **kw):
        raise RuntimeError("no pango")
    monkeypatch.setattr(rh, "build_report_pdf", boom)
    plain = jobs_api.report_pdf_bytes(Mgr(), "job_a")
    assert plain[:5] == b"%PDF-" and plain != full                  # the plain ReportLab report

    monkeypatch.setattr(rh, "build_report_pdf", lambda r, **kw: calls.append("full2"))
    monkeypatch.setenv("AGENTMETER_PDF_LAYOUT", "plain")
    assert jobs_api.report_pdf_bytes(Mgr(), "job_a")[:5] == b"%PDF-" and "full2" not in calls


def test_a_run_of_a_size_and_agents_group_has_an_across_the_runs_part():
    """Every run of the group side by side in the report; a run outside a group has no such part."""
    import copy
    from agentmeter.session.experiment import across_rows
    a, b = load("mock-one"), copy.deepcopy(load("mock-one"))
    a.setdefault("session", {})["variant"] = {"precision": "4bit", "agents": 1}
    b["session"]["variant"] = {"precision": "4bit", "agents": 10}
    rows = across_rows([("s10", b), ("s1", a)], "s1")
    assert [r["label"] for r in rows] == ["4-bit, 1 agent", "4-bit, 10 agents"] and rows[0]["me"] and not rows[1]["me"]
    t = text_of(build_report_html(a, job={"job_id": "s1"}, group=rows))
    assert "Across the runs" in t and "4-bit, 1 agent (this run)" in t and "4-bit, 10 agents" in t
    assert "Across the runs" not in text_of(build_report_html(load("mock-one"), job={"job_id": "x"}))


def test_page_one_leads_with_the_triage_gate(rendered):
    """Gate first, then the efficiency head-to-head as a second line (it is no longer the headline)."""
    t = text_of(rendered["synth-real-two"])
    assert "No model meets the triage gate. Closest: Qwen2.5 7B, 14 alerts away." in t
    assert "On resource efficiency alone: Qwen2.5 7B is more resource-efficient than Llama 3 8B" in t
    assert "10.80 s and $0.77 per 1,000 flows." in t
    assert 'class="gchecks"' in rendered["synth-real-two"]


def test_unlabelled_session_keeps_the_efficiency_headline():
    res = load("synth-real-two")
    res = {**res, "triage": {**(res.get("triage") or {}),
                             "per_model": [{k: v for k, v in m.items() if k not in ("n_attacks", "missed_attacks")} for m in res["triage"]["per_model"]]}}
    t = text_of(build_report_html(res, job={"job_id": "x"}))
    assert "triage gate" not in t.split("In plain words")[0]
    assert "Qwen2.5 7B is more resource-efficient than Llama 3 8B" in t


def test_group_run_shows_the_groups_gate():
    """A run of a Size & agents group: its place in the group's gate, with the group table."""
    from agentmeter.session.experiment import across_rows
    base = load("mock-one")
    runs = []
    for i, (missed, fe, saw) in enumerate([(0, 1, 100.0), (6, 0, 99.7), (1, 0, 75.2), (3, 1, 69.4)]):
        r = json.loads(json.dumps(base))
        r["session"]["variant"] = {"precision": ["4bit", "4bit", "8bit", "8bit"][i], "agents": [2, 4, 2, 4][i], "label": ["4-bit, 2 agents", "4-bit, 4 agents", "8-bit, 2 agents", "8-bit, 4 agents"][i]}
        r["session"]["n_flows"] = 10
        tm = r["triage"]["per_model"][0]
        tm.update(missed_attacks=missed, n_attacks=8, false_escalations=fe, n_benign=2)
        r["output_reliability"]["per_model"][0]["valid_rate"] = 0.9 if i == 2 else 1.0
        r["per_model"][0]["saw_efficiency_only"] = {**(r["per_model"][0].get("saw_efficiency_only") or {}), "composite_100": saw}
        runs.append((f"job_{i}", r))
    group = across_rows(runs, "job_0")
    h = build_report_html(runs[0][1], job={"job_id": "job_0"}, group=group)
    t = text_of(h)
    assert "Mistral 7B, 4-bit, 2 agents does not meet the triage gate. One alert away." in t
    assert "It escalated 1 of 2 benign alerts. It caught all 8 attacks and every answer was usable." in t
    assert "In its Size & agents group" in t
    assert "No setup meets the triage gate. This one is the closest, one alert away." in t
    assert "Small sample (10 flows), the gate needs 20 to be firm" in t and "Only 2 benign alerts" in t
    assert 'class="gtable"' in h and "4-bit, 2 agents (this run)" in t


def test_other_programs_on_the_gpu_are_listed_by_process():
    # the GPU health block records other programs as {"pid", "used_mb"}: the full report must list
    # them, not fail and leave the session with the plain fallback PDF
    res = load("synth-real-two")
    models = [m["model"] for m in res["per_model"]]
    res = {**res, "gpu_health": {**(res.get("gpu_health") or {}), "available": True,
                                 "per_model": [{"model": m, "other_processes": [{"pid": 4242, "used_mb": 254}]} for m in models]}}
    t = text_of(build_report_html(res, job={"job_id": "x"}))
    assert "process 4242 (254 MB)" in t
