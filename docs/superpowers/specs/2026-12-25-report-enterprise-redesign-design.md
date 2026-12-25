# Session report — enterprise redesign (cover, findings, shape-aware layout)

Date: 2026-12-25
Status: proposed (awaiting approval)
Supersedes the look, not the data rules, of: 2026-11-24-session-report-design.md
Mockups (not committed): `docs/design/mockups/report-a-improved-example-v5.html`,
`report-b-improved-example-v2.html`, `report-c-combined-matrix-example.html`

---

## 1. Intent and why

The AgentMeter session report is read first by a thesis examiner and must also be usable by a
SOC analyst who needs to act on the findings. The current report (`report_html.py` →
WeasyPrint) is honest and complete but reads as a data dump: it opens straight into a verdict
and tiles, has no cover or table of contents, scatters recommendations, repeats findings across
sections, and has no severity-ranked findings list. A SOC reader cannot quickly see "what did we
learn, how bad is it, what do I do."

The goal is to re-skin and re-sequence the existing report into a professional assessment
document — cover → contents → executive summary → scope & method → data → evidence →
findings & remediation → conclusion → appendix — without losing a single number the current
report carries, and to make the layout adapt to what the run actually varied (one model, one
model swept across sizes/agents, or many models across sizes/agents).

This is a presentation and sequencing change. The data-integrity rules from the 2026-11-24
design are unchanged and binding: every number read verbatim from `session_results.json`
(+ `input.json`, `selection_audit.json`, prepared-set manifest); plain sentences from
`web/insights.js` via QuickJS (`report_js.Insights`); "Best" only where the session's own
head-to-head comparison found a real difference; missing values say "not measured" with a reason.

## 2. What the three mockups established

Three reviewed HTML mockups fix the target look and the three layout shapes:

- **Report A (v5)** — *comparison shape*: multiple models, one setup. 14 pages, every original
  section restored. Per-metric leaders, full comparison table, 5 charts, statistical depth,
  per-agent breakdown, external model context, findings F-1…F-6.
- **Report B (v2)** — *sweep shape*: one model across 3 sizes × 3 agent depths. 14 pages. The
  9-config sweep table is the hero; IDS hand-off, SOC projection, per-class cost, metric-vs-target,
  answer consistency, deployment fit, SAW weights, model context all preserved.
- **Report C** — *matrix shape*: many models × sizes × depths (45 cells). Heatmap + leaderboard +
  axis-effect and interaction analysis. (Projected numbers; layout only.)

Shared visual system: midnight navy `#111D33`, technical blue `#2878D0`, steel `#4a74a6`, cool
grey `#F1F4F8`; severity red `#C0392B` / amber `#C77F1A` / neutral grey; Inter/Aptos/Arial;
tabular numerals; A4 print with running header, `NN / NN` page numbers, document-version footer;
`page-break-inside: avoid` on every finding and table row.

## 3. Goals

1. Adopt the enterprise look in `report_templates/report.css` (and whatever structural HTML in
   `report_html.py` it needs), replacing the current page style.
2. Re-sequence into the professional structure, with a **cover page** and a **two-column table
   of contents**.
3. Add a **severity-ranked Findings & Remediation section**: each finding stated exactly once,
   with Observation / Operational impact / Recommended action and a High/Medium/Informational
   badge. Findings are derived from existing session signals (gate failures, shared-GPU state,
   agent-count/quantization effects, token-budget advice, detector framing), not re-computed.
4. **Shape detection**: pick comparison / sweep / matrix automatically from what varied in the
   run, and render the matching hero section (comparison table / sweep table / heatmap + leaderboard).
5. **Taxonomy safeguard**: when the label set the agents chose from contains a class with zero
   flows in the capture (a phantom/stale class), surface it as a visible report callout and a
   finding, rather than printing a mismatched confusion matrix silently.
6. **Guarantee WeasyPrint is present on every box so the fallback never fires** — and therefore
   do *not* develop the fallback. See §6a.
7. Bump the `LAYOUT` marker so `scripts/rebuild_pdfs.py --stale-only` rebuilds stored PDFs.

## 6a. The fallback: guarantee WeasyPrint, do not develop the fallback

The designed report lives in `report_html.py` → WeasyPrint. The reportlab path
(`pdf_report.py`) is only served when the full report throws — per
`server/jobs_api.report_pdf_bytes`, that happens when (a) `AGENTMETER_PDF_LAYOUT=plain` is set,
or (b) `build_full` raises any exception. The common (b) cause is WeasyPrint's native libraries
(Pango) not loading. `requirements.txt` lists `weasyprint>=62`, and `scripts/vast_up.sh`
(called from `vast_onstart.sh`) does `pip install -r requirements.txt` and attempts a Pango
install — but it only did a *library-presence* check (`ctypes.util.find_library`), which can pass
while WeasyPrint still fails to render, and on failure it dropped silently to the plain layout.
That is why Report A (bench-04) came out plain.

**Decision: make the fallback never fire, and leave `pdf_report.py` untouched by this redesign.**
The reportlab path stays as a dormant safety net — a finished run always has *some* PDF — but
receives no new look, no findings section, no taxonomy safeguard. It is explicitly out of scope.

To guarantee the designed report is always the one served:

1. **Install WeasyPrint's native deps on every box** in `scripts/vast_up.sh` (step 2, where
   `pip install -r requirements.txt` already runs): `apt-get install -y -qq libpango-1.0-0
   libpangoft2-1.0-0 libharfbuzz0b`.
2. **Deploy-time self-check (fail loud, not in a report).** Replace the old library-presence check
   with a real render — `python3 -c "import weasyprint; weasyprint.HTML(string='<p>ok</p>').write_pdf()"`
   — and on failure print a loud red banner in the on-start log so the owner notices before relying
   on a report. (Non-fatal: the box still runs, the report still falls back, but the failure is visible.)
3. **Never set `AGENTMETER_PDF_LAYOUT=plain`** in any deployed environment.

Status: implemented in `scripts/vast_up.sh` (Phase 0, 2026-12-25).

Not chosen: making a WeasyPrint failure a hard `pdf_unavailable` error instead of serving plain.
That trades an ugly PDF for no PDF; the silent fallback is kept precisely as the last-resort net.

## 4. Non-goals

- No new measurements, scores, or statistics. Nothing the session did not already compute.
- No change to `web/insights.js` sentence logic or the QuickJS path.
- No pixel-matching of the mockups; they are direction, not a spec to trace.
- Not fixing the upstream taxonomy *data* (see §8 Dependencies) — the report only surfaces it.
- No interactive/JS behaviour in the PDF (WeasyPrint renders static HTML/CSS).

## 5. Anti-goals (would make this a failure even if it ships)

- Dropping or hiding any number the current report shows. (The "you dropped so many findings"
  feedback is the thing to avoid; Report A v5 / B v2 are the completeness bar.)
- Findings or sentences that assert detection quality the data does not support, or that restate
  a number as if it were a new result.
- A matrix heatmap that invents cells; every rendered cell must correspond to a real run in
  `session_results`. If the run is not a full factorial, render only the cells that exist.

## 6. Approaches considered

**A. Re-skin + re-sequence the existing HTML generator (recommended).**
Keep `report_html.py` + WeasyPrint + `report_charts.py` + `report_js.Insights`. Rewrite
`report.css` for the enterprise look; refactor `report_html.py`'s section assembly into an
ordered list of section builders with a shape selector; add a findings builder and a heatmap
chart. Reuses all data plumbing and the honest-sentence engine untouched.
*Trades*: `report_html.py` is 1261 lines and section-coupled; refactor must be careful.
*Why*: lowest risk to data integrity, reuses the proven pipeline, matches where the designed
layout already lives.

**B. New generator from scratch (rejected).**
A clean HTML template engine (e.g. Jinja) fed by a view-model. Cleaner code, but re-plumbs every
number and re-introduces the risk the current rules were written to remove; throws away the
QuickJS sentence parity with the web app.

**C. Port the design into the reportlab generator (rejected).**
Make `pdf_report.py` the primary and build the look in Platypus. Reportlab can't express the
heatmap/finding-card design cleanly, and it would mean maintaining the full design twice. Keep
reportlab as the plain fallback only.

Recommendation: **A**.

## 7. The design, decided

### 7.1 Section order (all shapes)
1. Cover — title by shape, run id, compute, axes/sample, generated date, honest framing line.
2. Contents — two-column, page numbers.
3. Executive Summary — headline sentence, 4 KPI tiles, ranking/leaderboard, recommendation panel,
   reading note (efficiency ≠ detection).
4. Scope & Methodology — pipeline diagram, env/dataset/criteria cards, acceptance gate,
   taxonomy callout (if triggered), limitations table.
5. Data Set & Detection — provenance, class breakdown, detector table + precision-framing note,
   flow-selection rules.
6. **Hero section (shape-dependent)** — see 7.2.
7. Evidence — efficiency vs accuracy charts, performance detail, cost/energy/memory,
   triage & reliability (the current report's sections, resequenced, nothing dropped).
8. Findings & Remediation — severity-ranked, each once.
9. Conclusion — recommendation panel, numbered action plan, readiness split (recommended now /
   not suitable yet).
10. Appendix — context rules, method notes (and, for the matrix, projection basis if applicable).

### 7.2 Shape detection
Signal already in the data model: `per_model` (model count) and the "Size & agents group"
/ `group` / `variant` blocks (size×agent spread). Decide:
- **comparison**: ≥2 models, no size/agent spread → Report A hero (comparison table + per-metric leaders).
- **sweep**: 1 model, ≥2 size/agent configs → Report B hero (configuration sweep table ordered by gate distance).
- **matrix**: ≥2 models AND ≥2 size/agent configs → Report C hero (SAW heatmap, cost heatmap,
  gate-distance heatmap, leaderboard, axis-effect + interaction analysis).
- **single**: 1 model, 1 config → Report B hero minus the sweep table (verdict + detail only).
Shape affects the hero and cover title only; sections 4–10 are shared.

### 7.3 Findings generation
A findings builder maps existing session signals to finding objects
`{id, severity, title, observation, impact, action}`:
- gate failure(s) → High (no config/model passes; which criterion fails).
- shared/abnormal GPU state (`environment` clock/temp/other-process) → High (measurement validity).
- agent-count effect (10-agent validity drop) → Medium.
- quantization effect (recall vs cost) → Medium.
- phantom taxonomy class detected → Medium.
- token-budget head-room + detector-precision framing → Informational.
Each finding is emitted once; sections elsewhere reference it ("see F-2") rather than repeating it.
Severity ranking is fixed by the mapping above, not inferred.

### 7.4 Taxonomy safeguard
Compute phantom classes = members of the agents' label set with zero benchmarked flows in the
capture. If non-empty: render the §04 methodology callout (name them, state the correct set) and
emit finding F-"taxonomy". The confusion matrix still prints real classes only. This is display
and warning; it does not rewrite stored labels.

### 7.5 Styling
Rewrite `report_templates/report.css` to the shared visual system (§2). Add a `.heat` table style
(graded cells `.h1`…`.h5`), `.finding` cards, `.kpi` tiles, `.recpanel`, two-column `.toc2`,
running header/footer with page counters via CSS `@page`/`counter`. The mockups' CSS is the
reference implementation to port.

### 7.6 Charts
`report_charts.py` gains a heatmap renderer (SVG, graded fill) for the matrix shape and reuses
existing bar/line charts elsewhere. No new chart libraries.

## 8. Dependencies and sequencing

- **Upstream taxonomy data fix** (separate task): the run config that fed Report B carried a
  pre-Suricata class menu. Correcting the class set at capture/label time is out of scope here;
  this report only surfaces the mismatch. Flag as a follow-up.
- **WeasyPrint on every box** (§6a): on-start native-dep install + `pip install -r requirements.txt`
  + deploy-time self-check. This is a prerequisite for the designed report to be the one served.
- `LAYOUT` bump + `scripts/rebuild_pdfs.py --stale-only` rerun so stored PDFs refresh.

## 9. What is left to the builder

- The exact refactor shape of `report_html.py` (section-builder list vs. incremental) — builder's call.
- CSS `@page` counter mechanics for `NN / NN` under the installed WeasyPrint version.
- Whether the heatmap is one SVG or an HTML table with graded `<td>` (mockup uses the latter;
  either is fine if it prints).
- Exact finding wording, drawn from existing `Insights` sentences where one exists.
- The fallback (`pdf_report.py`) is not modified; no builder work there beyond leaving it intact.

## 10. Verification

- Regenerate Report A (bench-04) and Report B (job_20261224_132750) PDFs from stored results;
  confirm every section and number from the current PDFs is present, resequenced, each finding once.
- Trigger the taxonomy callout on Report B (phantom classes present) and confirm it does not
  trigger on Report A (clean taxonomy).
- Confirm the WeasyPrint self-check passes on a fresh box after the on-start deps install, so the
  designed report (not the fallback) is served. The reportlab fallback is left untouched and is
  not re-verified here beyond "still imports and produces a PDF if ever reached."
- Confirm `page-break-inside: avoid` holds findings/rows intact across page boundaries.
