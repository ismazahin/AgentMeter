# A Size & agents group as one page, filtered by one run bar

Status: approved by the owner on 2026-12-01 (option A).

## Intent

A session that is one run of a Size & agents group showed a mix: comparison cards (all runs, filtered by the run bar)
and "this run" cards (headline, numbers, header chips, some detail cards) that ignored the filter and did not say which
run they described. Users read the page as a page about the group ("which setup is best"), so every reading on it must
follow the run bar.

## Goals

- One run bar (models and setups) controls every tab. Selection is remembered for the group.
- The opened run is only the way in: no "this run" marks; every setup is equal.
- Header: the group, not the opened run ("4 setups" instead of "8-bit, 4 agents" and "Run 4 of 4").
- Tab headlines and Overview findings are computed from the selected runs.
- Overview: the "against the standard run" numbers and the per-model scores table go; the runs table (one model) or
  the model x setup matrix (several models) and group findings stay.
- Cards that draw one run have a run picker limited to the selected setups. One shared choice: picking a run in any
  detail card switches every detail card on every tab (including the embedded analysis views, the flow explorer and the
  limits check).
- Capacity and cold start get the picker; the Size & agents tab follows the run bar.

## Non-goals

- The PDF report. Sessions that are not part of a group (unchanged).
- The written explanation (LLM text) describes one run, so it is not shown on a group page.

## Approaches considered

- A (chosen): one run bar for the whole page; detail cards use one shared picked run.
- B: a filter in every sub-tab. Rejected: users re-filter on every tab and tabs disagree about which runs they show.

## Builder's calls

- The default picked run is the opened run when it is selected, else the first selected setup in size/agent order.
- Model Ranking of a multi-model run still ranks the models of the opened run (out of scope).
