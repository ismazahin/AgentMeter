# Upload flow and analysis speed (design, short)

Status: approved by the owner 2026-11-29 (field label: "Alerts to triage"), for the presentation on Friday 4 December.

## Why
Users hit three upload problems: too few flows reach the LLM after the IDS filters them, the upload
is capped at 50 MB (one Supabase Storage file on the free plan), and "Import from a link" is
awkward. A whole session also takes too long, mostly because the user waits for the explainer.

## Approaches
- **A. Fix the upload flow** (picked): count alerts, compress in the browser, hide the link import.
- B. Switch to live traffic: rejected for now. Live traffic never repeats, so models cannot be
  compared on the same flows, labels must be generated, and the demo depends on a VM network.
- C. Record live traffic to a PCAP and feed it into A: later, as future work.

## What changes
1. **Alerts to triage, not flows.** The IDS scores every flow of the file during preparation;
   the benchmark sample is then N flows the IDS flagged, balanced by class. If the file has fewer
   alerts than N, all of them are used and the page says so.
2. **Compression in the browser.** CSV uploads are gzipped before upload; preparation opens them.
   The 50 MB limit applies to the compressed file. No splitting into parts.
3. **"Import from a link" under More options.**
4. **Results at once.** A session is Done when its measurements are scored; the explanation is
   written afterwards (still holding the GPU, so nothing is measured beside it) and appears on the
   page and in the PDF when ready.
5. **Fewer re-read tokens.** The flow's features go to the first agent and to the agent that gives
   the label; every other agent reads only the earlier agents' outputs (all of them).
6. **Load a model once per size in an experiment** (last; deferred if it is not safe by Friday).
7. Small fixes from the code review: one Telegram message even when an experiment is stopped,
   the Size & agents tab refreshes, the memory estimate grows with the number of agents.

## Not changing
Fair comparison on identical flows, the IDS gate, per-agent measurement, the 20-minute explainer
limit, the experiment cap of 12 runs.

## Built (2026-11-29)
- 1, 2, 3, 4, 5 and 7 as above. The PDF report no longer fails for a session with a single alert.
- 6 (load a model once per size) is deferred until after the presentation: it changes the measuring
  worker and has not run on a real GPU.
