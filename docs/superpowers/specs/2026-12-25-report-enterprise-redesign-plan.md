# Implementation plan — session report enterprise redesign

Date: 2026-12-25
Design: `docs/superpowers/specs/2026-12-25-report-enterprise-redesign-design.md` (approved)
Mockups: `docs/design/mockups/report-{a-improved-example-v5,b-improved-example-v2,c-combined-matrix-example}.html`

Target files: `agentmeter/session/report_html.py`, `report_templates/report.css`,
`agentmeter/session/report_charts.py`, `scripts/vast_onstart.sh`, `requirements.txt` (confirm only).
Out of scope / not modified: `agentmeter/session/pdf_report.py` (reportlab fallback).

## Prerequisites (do first)

- **P1. Dev environment: install WeasyPrint** so the designed path can be rendered and verified
  locally. On Windows this needs the GTK/Pango runtime; if that is painful, do rendering
  verification in WSL or a Linux box. Confirm: `python -c "import weasyprint; weasyprint.HTML(string='<p>ok</p>').write_pdf()"`.
- **P2. Test fixtures for each shape.** Report B's stored results are not local. Instead of
  reproducing the exact two PDFs, pick local runs under `results/` (and the mock provider) that
  exercise each shape: one multi-model single-setup run (comparison), one single-model
  size/agent sweep (sweep), one multi-model+sweep run or a synthesized fixture (matrix), one
  single run (single). Record the chosen run ids in the plan as we go.
- **P3. Snapshot current output.** Before any change, render the current designed report for the
  chosen fixtures and save the HTML/PDF as a baseline, so "no number dropped" can be diffed.

## Phase 0 — WeasyPrint on every box (deploy)  [DONE 2026-12-25]

Files: `scripts/vast_up.sh` (not `vast_onstart.sh` — on-start calls vast_up, which is where
`pip install -r requirements.txt` already runs). `requirements.txt` already has `weasyprint>=62`.
- Replaced the old `ctypes.util.find_library` presence check with: apt install of
  `libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz0b` (fallback to the pango pair), then a real
  WeasyPrint **render** self-check.
- On success: `say "2/6 WeasyPrint OK: full PDF report enabled"`. On failure: a loud red banner in
  the log (non-fatal; the box still runs and the report still falls back, but the failure is visible).
- Verified: `bash -n scripts/vast_up.sh` passes. Independent of the report code; commitable on its own.
- Not yet run on a live box (local dev has no WeasyPrint / no GPU); confirm on the next rental.

## Phase 1 — CSS reskin  [DONE 2026-12-25]

Files: `report_templates/report.css`.
- Port the mockups' shared visual system (navy `#111D33`, blue `#2878D0`, grey `#F1F4F8`,
  severity colours, Inter/Aptos/Arial, tabular numerals) into `report.css`.
- Add component styles: `.kpi` tiles, `.recpanel`, two-column `.toc2`, `.finding` cards +
  severity badges, `.heat` graded cells (`.h1`…`.h5`), running header/footer via `@page` with
  page counters.
- Keep existing class hooks that `report_html.py` emits working; where a class must change, change
  it in both files in the same phase.
- Verify: re-render a fixture; visual check in the browser pane + a WeasyPrint PDF; confirm
  `page-break-inside: avoid` holds.

## Phase 2 — Section re-sequence, cover, contents  [DONE 2026-12-25]

Files: `report_html.py`.
- Refactor the section assembly (currently inline) into an ordered list of section builders.
- Add a **cover** builder (title by shape, run id, compute, axes/sample, generated date, framing
  line) and a **two-column table of contents** builder with page references.
- Re-sequence into: cover → contents → exec → scope & method → data & detection → hero → evidence
  → findings → conclusion → appendix. No content removed in this phase — only moved.
- Verify: diff the set of numbers/sections against the P3 baseline; every value still present.

## Phase 3 — Findings & Remediation  [DONE 2026-12-25]

Files: `report_html.py` (new findings builder; may live in a small helper).
- Build finding objects `{id, severity, title, observation, impact, action}` from existing signals:
  gate failure(s) → High; abnormal GPU state (`environment`) → High; 10-agent validity drop →
  Medium; quantization recall/cost → Medium; phantom taxonomy class → Medium; token-budget
  head-room + detector framing → Informational. Draw wording from `Insights` sentences where one
  exists; never assert anything the data does not already state.
- Render severity-ranked cards, each finding once; replace the repeated recommendation text
  elsewhere with references ("see F-2").
- Verify: each finding appears exactly once; severities render; no duplicate recommendation prose.

## Phase 4 — Shape detection + hero sections  [DONE 2026-12-25; matrix heatmap is data-driven and dormant until the backend emits a `matrix` block]

Files: `report_html.py`, `report_charts.py`.
- Shape selector from `per_model` count and the Size & agents group / `variant` spread:
  comparison / sweep / matrix / single (rules in design §7.2).
- Comparison hero: per-metric leaders + full comparison table (existing content, restyled).
- Sweep hero: configuration table ordered by gate distance (existing group data).
- Matrix hero: SAW heatmap, cost heatmap, gate-distance heatmap, leaderboard, axis-effect +
  interaction blocks. Render only cells that exist in `session_results` (anti-goal: no invented cells).
- Add heatmap renderer to `report_charts.py` (SVG graded fill, or graded HTML `<td>` — either if it prints).
- Verify: each fixture renders its correct hero; matrix with a non-factorial run shows only real cells.

## Phase 5 — Taxonomy safeguard  [DONE 2026-12-25]

Files: `report_html.py`.
- Compute phantom classes = label-set members with zero benchmarked flows. If non-empty: render
  the §04 methodology callout and emit the taxonomy finding; confusion matrix still prints real
  classes only.
- Verify: triggers on a run with a stale menu; does not trigger on a clean-taxonomy run.

## Phase 6 — Layout marker + rebuild + full verification  [DONE 2026-12-25; LAYOUT bumped to 6. HTML-path tests verified locally by replicating the test assertions (the test module self-skips without WeasyPrint installed). The WeasyPrint PDF render and `rebuild_pdfs.py --stale-only` run on a GPU box, not locally.]

Files: `report_html.py` (`LAYOUT` bump), run `scripts/rebuild_pdfs.py --stale-only`.
- Bump `LAYOUT` so stored PDFs rebuild.
- Full pass: render all four shapes; confirm against P3 baseline that no number was dropped, each
  finding once, taxonomy safeguard correct, page breaks intact.
- Run the repo test suite (`.github/workflows/tests.yml` locally) — especially any report / brief /
  card_facts parity tests, since `card_facts.py` imports `report_html`.

## Risks / watch-items

- `report_html.py` is 1261 lines and section-coupled; the Phase 2 refactor is the riskiest step —
  keep it mechanical (move, don't rewrite) and diff against baseline.
- `card_facts.py` depends on `report_html` section headings; renaming headings may break it — check.
- WeasyPrint `@page` counter support varies by version; confirm `NN / NN` renders on the pinned version.
- Heatmap must print under WeasyPrint (no canvas/JS); use static SVG or styled table cells.

## Sequencing note

Phases 0 and 1 are independent of each other and of 2–6. Phases 2→3→4→5→6 are mostly sequential
(each builds on the re-sequenced structure). A reasonable split if parallelised: Phase 0 (deploy)
and Phase 1 (CSS) can run alongside the Phase 2 refactor. Default: land as one PR unless staging
is preferred.
