# Triage verdict in the PDF report and the session page

Date: 2026-12-02. Follows `2026-12-02-triage-verdict-design.md` (the Size & agents group page).

## Problem

The group page leads with the triage gate, but the PDF report and a session opened on its own did not:

- PDF page one said "Qwen2.5 7B on its own. One model, so no head-to-head comparison." for every run of a group.
- The session Overview headline was speed and cost ("takes 3.41 s per flow") or the efficiency head-to-head.

## Rule (one place, `web/insights.js`)

- `sessionGate(res)`: the gate per model of one session (`triageGate` over `triage.per_model`,
  `output_reliability` valid rate and SAW efficiency).
- `gateVerdict(res, name)`: `{head, sub, g, row}`.
  - One model: "X does not meet the triage gate. One alert away." or "X meets the triage gate."
  - Several: models that pass come first, the best SAW efficiency among them wins: "X is the best model for triage."
    If none passes: "No model meets the triage gate. Closest: X, one alert away."
  - `sub`: what the model did, failures first ("It escalated 1 of 2 benign alerts. It caught all 8 attacks and every answer was usable.").
  - `null` without labels: the old efficiency headline stays.
- `groupGateLine(cells, limits, me)`: this run's place in its Size & agents group.

The PDF calls the same functions through QuickJS, so the site and the PDF always say the same thing.

## Where it shows

- PDF page one (layout 4): the gate headline, the sub line plus time and cost per 1,000 flows, three check
  boxes (attacks missed, benign escalated, usable answers against their limits), the small-sample and
  few-benign warnings, then "In its Size & agents group" with the group's gate table. The efficiency
  head-to-head follows as "On resource efficiency alone: ...". The rest of the report is unchanged.
- Session Overview: the gate headline and `#svc-gate-line` (sub line, then speed or the efficiency
  head-to-head). On a group page the group verdict replaces both, as before.

## Old reports

- `LAYOUT` is `agentmeter-report-layout-4`, so `rebuild_pdfs.py --stale-only` (run at every GPU start-up)
  rebuilds every stored PDF from its stored results. It now also passes the group's other runs.
- When the last run of a group is done (nothing of the group queued or running), the backend rebuilds the
  other runs' PDFs so each carries the whole group (`ControlPlane.refresh_group_pdfs`).

## Code

`web/insights.js`, `web/js/session.js`, `web/js/experiment.js`, `agentmeter/session/report_html.py`,
`agentmeter/session/report_templates/report.css`, `agentmeter/session/experiment.py` (`across_rows` gate inputs),
`agentmeter/server/control_plane.py`, `scripts/rebuild_pdfs.py`. Tests: `tests/test_insights.py`,
`tests/test_report_html.py`, `tests/test_rebuild_pdfs.py`, `tests/test_control_plane.py`, e2e `app_flow`, `insights_flow`.
