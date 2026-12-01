# Fair setup comparison in the Leaderboard and the Cost planner

Status: approved by the owner on 2026-12-01 ("recheck the idea again, if okay, proceed to build"), after the mockup
"Fair setup comparison".

## Intent

Runs at another model size or number of agents were each their own Leaderboard setup with one model, so every one said
"Not enough", and the Cost planner read only standard runs. Users could not compare setups there. The comparison must be
fair: only the model size and the number of agents may differ.

## Rules (both pages)

- R1 Same base: setups are compared only inside one Size & agents group (one upload, run together: same alerts, GPU and
  settings). Code checks the GPU, the prepared set and the number of alerts against the group; a run that differs is
  left out and said so.
- R2 Same model: a setup is compared with the same model. With several models: a model x setup matrix, best per model;
  a setup a model did not run is "not run", never a loss.
- R3 Fair measures: time per flow, total GPU memory (with weights), tokens, cost, energy. No SAW score.
- R4 One price: cost = GPU time x one price per hour (the median the group's runs paid; the planner lets the user change it).
- R5 Ties: within 10% (time, cost, energy) or 5% (tokens, memory) of the leader of its band, setups share a place ("=1").
- R6 Usable first: a setup more than 5 points below the group's best usable-answer rate is flagged and never named best,
  fastest or cheapest.
- R7 Sample size: under 20 alerts, "too few alerts to be sure". Label match shown, never ranked.

## Leaderboard

By setup gets a "Models | Size & agents" switch. Models is today's view (model size and agents filters stay there).
Size & agents lists the groups (demo groups only when there are no real ones), with GPU, data set, input and owner
filters; the panel shows what is the same, a one-sentence answer, a measure switch, a ranked table (one model) or a
matrix (several), the notes, and a link to the group page. Overall and Consistency do not change.

## Cost planner

"Plan from": each model's standard run (default, as today) or one Size & agents group. A group shows one row per model
and setup at one editable price per hour. "Cheapest" goes to every usable row with the lowest cost per day (a tie when
they need the same GPUs); "Fastest" to the lowest time per alert among usable rows.

## Approaches considered

- Group by Size & agents group (chosen): no server change, fair by construction, matches the session page's group.
- A server-side base fingerprint (settings without size and agents): merges runs made at different times; rejected for
  now as riskier (per-agent token budgets change with the agent count).

## Non-goals

PDF, Overall, Consistency, server changes.
