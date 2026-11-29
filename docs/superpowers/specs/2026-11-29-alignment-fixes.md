# Alignment fixes after the experiment features (2026-11-29)

Found by reviewing the code (79bad0e..a5d6ef9) and the live site (agentmeter.win, sessions of
Tests 2 to 5: 4-bit 2/4 agents, 8-bit 2/4 agents, 16-bit 1/10 agents). Since the experiment
features, a session is no longer always 4-bit with 4 agents, the prepared set holds only IDS
alerts, and the explanation is written before Done. Several pages still assume the old world.

## Decisions to confirm (proposals)

| | Proposal | Why |
|---|---|---|
| D1 | Cross-session pages (Leaderboard, Overall, Cost planner, projected cost, New benchmark estimate) count **standard runs only** (4-bit, 4 agents). Experiment runs stay in Size & agents and are always labelled. | One experiment must not change a ranking or a price. |
| D2 | Experiment runs get **no SAW status** (Good/Degraded) against the 4-bit/4-agent study targets; the score is shown with "targets set for the standard pipeline". | An 8-bit or 10-agent run can never meet 4-bit targets. |
| D3 | The 10-agent *decide* failures (40% not a label) are **reported as a finding** now; changing the decide prompt or budget waits until after the presentation (it changes the measurement, so a new prompt version). | Keeps today's runs comparable. |

## Fit with experiment phases 2 and 3 (no work done twice)

Phase 2 (cost prediction: fit time from tokens per model, precision and GPU; sliders; "Measure
this") and phase 3 (identical extra RTX 3090s take cells from the queue) both read measured cells
by their full identity. Three fixes are therefore built the way those phases need them:

- **A1** is not a "drop experiment runs" filter. It adds one helper, `measuredCells(sessions)`,
  that keys every finished run by (model, GPU, precision, agents, prepared set). The planner,
  projected cost and the estimate pick the standard cell from it now; phase 2's predictor fits on
  all of its cells; "reuse a measured cell" (deferred) looks cells up in it.
- **A7** stores each run's effective settings (per-agent budgets, precision, agents) in the
  session. Phase 2 needs exactly these as model inputs.
- **B5** stores the experiment and variant on the control plane's session row when the job is
  created, not when it finishes. Phase 3 has the control plane hand out cells, so it creates these
  rows itself and keeps the same fields.
- **B1**'s experiment card has a slot for "predicted" next to "measured", filled in phase 2.

The rest (A2 to A6, B2 to B4, B6, all of phase C) is independent of phases 2 and 3: phase 3 runs
the same GPU server on each machine (its restart and stop fixes carry over), and identical GPUs
share a GPU label, so the Leaderboard setups already merge them.

## Phase A: wrong numbers and broken behaviour (before Friday)

| # | Where | Problem | Fix |
|---|---|---|---|
| A1 | `web/insights.js` measuredModels, projectCost, runEstimate | Cost planner, "Projected LLM cost" and the New benchmark estimate use the latest run of a model, including 8/16-bit and 1-10 agent runs (live: Qwen 14.08 s/alert, 60% usable, from the 16-bit 10-agent run; standard is about 4.4 s). | Use standard runs only (D1); the estimate scales by agents and precision once, from standard runs. |
| A2 | `web/insights.js` pipeLabel, compareSetups; `web/js/compare.js` Overall | Leaderboard shows several identical "cicids_full_300, 10 flows, Only Qwen2.5 7B" cards (one per experiment cell) labelled "Default (4 agents)"; Overall counts each cell as a win. | Label each setup with its variant; Overall and the default view count standard setups only (D1); a Size/Agents filter. |
| A3 | Output Reliability, IDS card (web + PDF) | With alerts-only prepared sets it says "IDS cleared 0 of 50, saving 0%", false-positive rate 100%, "sent 50 to the LLM" (5 were triaged), plus a tau curve and per-1,000-incoming projection built on that. | Read the upload's IDS analysis (all flows scored, alerts, false alarms) and the triaged count; hide the tau curve and the incoming projection when the pool is alerts only. |
| A4 | report_html.py 217/514, pdf_report.py 275, session.js 702, compare.js 66, analysis.js 819 | "4-bit NF4" printed for every session. | Print the session's precision and number of agents from session.variant. |
| A5 | `agentmeter/server/jobs.py` _recover | A server restart while the explanation is written marks a scored session "interrupted"; Resume re-measures. | A running job with results and explanation "writing" becomes done. |
| A6 | `agentmeter/session/explain.py` _try_models | A Stop in the first seconds of the explanation is reset and ignored. | Reset the stop flag when the job enters the explanation phase. |
| A7 | `agentmeter/session/experiment.py` apply_variant; Agent Analysis budgets | New roles (enrich, compare, verify, triage, analyse, ...) run with a 200/220-token cap but the report says "no budget", so "Are the token budgets right? Yes" is unfounded. | Write the effective per-agent budgets into the session config. |

## Phase B: experiment runs read correctly

| # | Where | Problem | Fix |
|---|---|---|---|
| B1 | Overview | An experiment run says "No earlier session ran these models on the same flows" although its sibling runs did; no link to the comparison except a chip. | An "Experiment" card first: run i of N, size and agents, the difference from the standard run of the same experiment, Compare runs. |
| B2 | Overview, Ranking, PDF | SAW status judged against 4-bit/4-agent targets (8-bit "not on speed and GPU memory", 10-agent "Degraded"). | D2. |
| B3 | Overview key findings, Agent Analysis (1 agent) | "The triage step takes 100%", "hand-off 0%", a hand-off diagram that is one large box. | For one agent: say there is one step and nothing is passed on; hide the hand-off and removal cards. |
| B4 | Reliability, Agent Analysis (10 agents) | decide fails on 40% of flows (1,462 tokens of history, 12-token budget); nothing ties it to the pipeline length. | A callout in Reliability and Size & agents: valid answers fall as the history grows (D3). |
| B5 | Sessions list | Stopped or running experiment runs show as separate rows (they have no summary, so no experiment). | Store the experiment with the session row when the job starts; group by it. |
| B6 | Sessions list | "Experiment: 3 runs, 3 finished" counts rows in the filtered list; a lone run loses Delete. | Count finished runs by status; group only two or more rows. |

## Phase C: display and wording

| # | Where | Problem | Fix |
|---|---|---|---|
| C1 | Agent Analysis hand-off diagram | 10 agents give 45 overlapping arcs with unreadable labels. | Above 4 agents: a compact matrix (who re-reads whom, tokens) instead of arcs. |
| C2 | Agent colours | 8 colours: perceive and justify, enrich and act share colours at 10 agents. | 10 distinct agent colours. |
| C3 | Agent names | Built-in roles in lower case ("compare", "verify"). | Title case for every built-in role. |
| C4 | "What are the prompts made of?" | Headline "Mostly the flow itself" while earlier answers are 53% and features 35%. | Headline names the largest part. |
| C5 | Recommendations, PDF "What to do next" | Generic advice; does not use measured experiment results. | When the session belongs to an experiment, cite its measured effect of fewer agents and of model size. |
| C6 | Data & Exports | "Upload the same file and pick the same number of flows" is no longer enough. | Also the number of alerts, the classes and the IDS threshold. |
| C7 | Login, Home, How to use, glossary, landing, wizard, telemetry ("Load model (4-bit)") | "a fixed 4-agent task", "models (4-bit)", "The agents are Perceive, Reason, Decide and Act". | Describe the standard pipeline and the comparison options. |
| C8 | Explainer statements | The written explanation does not know the size or number of agents. | Add the variant to the digest and the statements. |
| C9 | Small fixes from the code review | Explainer error trace can show an earlier run's log; restart kills an upload being prepared; stale "explanation still being written" notice. | Read the log from this run's offset; skip the prep restart while it prepares; remove the notice. |

## Phase D: after the presentation (deferred earlier)

Load a model once per size within an experiment; reuse measured cells; cost prediction before a run;
parallel GPUs; live capture; resume an upload after a page reload; decide prompt/budget for long
pipelines (D3).
