# Best for triage: gate first, then efficiency (design)

Date: 2 December 2026. Approved layout: mockup option B (funnel) with option A's gate table underneath.

## Problem

The Overview of a Size & agents group named "the fastest and cheapest" setup as its headline. That
reads as "the best", while the triage answers (attacks missed, benign alerts escalated, usable
answers) were left out. A fast setup that misses attacks is not the best for triage.

## Rule

1. **Triage gate** (already in the config, `triage_gate`, SIR-Bench Tier-2 analyst level):
   attacks missed at most 15%, benign alerts escalated at most 30%, usable answers at least 95%.
   A check with nothing to judge (no attack, or no benign alert, reached the model) does not hold a
   setup back.
2. **SAW efficiency** (latency, GPU memory, tokens against fixed targets) ranks the setups that
   pass. The highest is "the best setup for triage".
3. **None pass**: the closest is the setup the fewest alerts away from passing, then the higher
   SAW efficiency. Alerts away = per failed limit, how many alerts would have to change
   (missed attacks over the allowed number, benign escalations over the allowed number, usable
   answers short of the needed number).
4. Unlabelled input (no missed attacks or false escalations to check): no gate verdict, the old
   headline stays.
5. Under 20 flows (`SMALL_N`): the verdict still shows, with a small-sample chip ("the gate needs
   20 flows to be firm"). With 3 or fewer benign alerts, a chip says so (one call is a big rate).

The SAW scores and the ranking elsewhere do not change. The gate already existed as context, this
uses it for the group verdict.

## Where

- Group Overview: the headline (`#svc-headline`) and a new card `#svc-gate` before Key findings:
  one line why, chips, the funnel (1. setups tested, 2. meet the gate with the limit each failed,
  3. most efficient that passes, or the closest), then the gate table (meets or misses per limit,
  alerts away, SAW efficiency, seconds per flow). Key findings start with the gate finding.
- Recommendations tab headline of a group: the same sentence.

## Code

- `web/insights.js` `triageGate(cells, limits, opts)`: pure, returns rows with checks, pass,
  alerts away, the best, the closest and the also-close.
- `web/js/experiment.js` `gateCells(rows)`, `gateCard(rows)`, used by `groupHeads` and `groupPage`.
- Test: `tests/e2e/experiment_flow.js` checks the card, the funnel and the table.

On screen: no em dashes, no semicolons, no "experiment" wording.
