# AgentMeter: project context and progress (handoff)

Last updated: 2 December 2026. Written so a new Claude chat can continue without the old conversation.
Read this first, then `README.md`, `docs/DEPLOY.md` and `docs/superpowers/specs/` (the design docs).

---

## 1. What AgentMeter is

AgentMeter is the owner's final-year project (FYP). It benchmarks open-source LLMs on **resource efficiency**
when they run an **agentic SOC triage pipeline** on the user's own network flows (CIC-IDS2017-style CSV or PCAP).

- An IDS model flags alerts; a pipeline of LLM agents (standard: 4 agents, Perceive → Reason → Decide → Act)
  triages each alert (class + Escalate / Investigate / Dismiss).
- It measures **latency, GPU memory (VRAM), tokens, cost and energy** per model. Answers are checked for
  validity (usable answers) and, with labels, a reference-label match, as context only. It is **not** a threat detector.
- Ranking uses a **SAW** score (latency 0.25, VRAM 0.20, tokens 0.15, renormalised) against fixed targets.
- **Standard setup** = 4-bit (NF4) model, 4 agents. A **Size & agents group** (code name "experiment") runs one
  upload at several model sizes (4/8/16-bit) and agent counts (1 to 10) on the same alerts and GPU.

**Presentation: Friday 4 December 2026.** Avoid spending money (GPU rental) at all cost.

## 2. Architecture and where it runs

| Part | Where | Notes |
|---|---|---|
| Website / app | Cloudflare Pages, **agentmeter.win** | Static files in `web/` (`app.html`, `web/js/*.js`, `insights.js`, `analysis.html`, `landing.html`, `assets/`) |
| Control plane | Supabase Edge Function (`supabase/functions/agentmeter`, code in `controlplane/`) | Accounts, sessions, settings, leaderboard, audit log. "CP mode" in the web code |
| GPU backend | Flask, `scripts/serve.py` + `agentmeter/server/*` | Runs on a rented Vast.ai GPU (RTX 3090), registers itself with the control plane, Cloudflare tunnel |
| Data preparation | On the GPU server (and `cloudprep/`) | Upload → prepared set → IDS → alerts |
| Report | `agentmeter/session/report_html.py` + templates | PDF report |

When the GPU is off, the site is in "viewing mode": every stored result still opens; new runs wait.

## 3. Git, branches, deploy

- Work branch: **`claude/cool-shannon-55mauu`**. Every commit is also pushed to **`claude/cool-ride-mitmzl`**
  (the branch the owner deploys from):
  ```bash
  git push -u origin claude/cool-shannon-55mauu
  git push origin HEAD:claude/cool-ride-mitmzl
  ```
- Do not create pull requests unless asked.
- Owner's deploy (on their Windows PC, repo at `C:\Users\ASUS_USER\AgentMeter\AgentMeter`), give as separate bash blocks:
  ```bash
  git pull origin claude/cool-ride-mitmzl
  ```
  ```bash
  npx wrangler pages deploy web --project-name agentmeter
  ```
- Latest commit at handoff: `4752fca` (Settings › Account loading text). Working tree clean.

## 4. Working rules the owner wants (keep following them)

- **Mockup first, then build.** For any visible change: make an HTML mockup (published as an Artifact), wait for
  approval ("setuju" / "okay"), then build. Use the brainstorming flow (approaches → design doc in
  `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md` → build).
- **Findings, not explanations.** Show what the analysis found, few words. Detail goes behind small (i) info buttons.
- On-screen text: **no em dashes, no semicolons**, no "experiment" wording (say "Size & agents group" / "setups"),
  no role labels (no "for SOC admin / IT admin").
- **Fair comparisons**: only compare runs on the same alerts, GPU and settings; ties within a band share a place;
  setups with fewer usable answers are never named best (see the fair-comparison design doc).
- After each build: run the tests, commit, push to both branches, give the deploy commands, and after the owner
  deploys ("dah deploy, semak website"), check the live site read-only and report.
- The owner writes in Malay and English; reply in the language they use.

## 5. Security and privacy (must persist)

- Never commit or paste secrets: tunnel tokens, `CLOUD_PREP_SECRET`, Vast credentials, Telegram token, passwords.
- The owner shared an admin login for live checks during the old chat. **It is not stored here.** Ask the owner
  again if a live check needs it; pass it only as env vars (`AM_USER`, `AM_PW`) to a scratch script, never in files.
  The owner was advised to change that password.
- Treat the owner's personal details as private.
- Live checks are read-only: only click tabs, never change fields (Settings saves by itself).
- Old live checks left several "Chrome on Linux" logins in Settings › Account › "Where you are logged in" (the
  owner's own device is "Chrome on Windows"). The owner can remove them with "Log out everywhere else".

## 6. Code map (web)

| File | What it holds |
|---|---|
| `web/app.html` | All views and CSS (Home, New benchmark wizard, Sessions, Session tabs, Leaderboard, Cost planner, How to use, Settings, Admin) |
| `web/js/core.js` | `api()` (routes CP paths via `WORKER_PATHS` to the control plane, others to the GPU backend), `sessionsTable`, `delOk`, formatting, dialogs |
| `web/js/home.js` | Home (`loadHome`, greeting, tiles, latest result, pick up, recent), `allSessions`, search, How to use zoom |
| `web/js/session.js` | Sessions list (`loadSessions`, `groupExperiments`, `wireRowActions`, **`wireBulk`** = delete several), one session (`renderSession`, tabs, cards: `outcomeCard`, `classCard`, `workloadCard`, `gpuNeedCard`, `runCostCard`, `agentCountCard`…) |
| `web/js/experiment.js` | Size & agents tab (`renderVariants`, `xpEffects`, `xpTradeCard`), group page: `acrossLoad`, `RUNSEL` run bar, `lanes`, `matrixCard`, `mxGet`, `RUNCARDS` + `drawRunCards` + shared `PICK.run` (`pickedRun`), `groupPage`/`groupHeads`/`groupFindings`/`groupRunsCard` |
| `web/js/analysis.js` | Recommendations (`recLimitsTab`, `recGroupHtml` + `REC`, `fitCard`, `wireDecision` + `DH`), projection, prices, embedded analysis views |
| `web/js/compare.js` | Leaderboard: Models view (ranking by setup, Overall) and **Size & agents view** (`loadSetupGroups`, `sgRender`, `sgPanel`) |
| `web/js/planner.js` | Cost planner, "Plan from" a group (`planGroup`) |
| `web/js/settings.js` | Settings tabs, Account (`loadProfile`), Admin |
| `web/insights.js` | Pure derivations (tested from Python): `keyFindings`, `tabSummaries`, `projectCost`, **`setupGroups`, `rankSetups`, `projectSetups`** (fair setup comparison), `SMALL_N = 20` |
| `web/assets/guide/*.png` | How to use screenshots, retaken with `tests/e2e/guide_shots.js` |

Python side of note: `agentmeter/session/stage3.py` + `configs/recommendation_rules.yaml` (VRAM headroom uses total
peak and the real model size), `scripts/serve.py` (local server; serves `web/assets` images only).

## 7. What was built (most recent first)

**2 December**
- Settings › Account shows "Loading…" instead of empty cards (control plane can take a few seconds).

**1 December**
- **GPU offline banner removed** (sidebar badge and Home status line say it). Home "pick up" uploads show alerts and upload time.
- **How to use** rebuilt as a visual walk-through: 6 steps / 8 real screenshots with numbered rings and a matching
  list, click to enlarge; reference parts (What each tab answers incl. Size & agents, Methodology, Key terms) folded;
  Common questions kept.
- A group session **opens on Overview** everywhere (Sessions, Home, Leaderboard, after the last run).
  Size & agents charts now fill the card width.
- **Home** reworked: greeting by time of day + username, one status line, buttons (New benchmark, Compare setups,
  Cost planner), four numbers from real finished sessions (sessions, models tested, GPU time, spent), latest result
  in one sentence (group-aware, close results said as close), "Pick up where you left off", grouped Recent list,
  four-step guide folded.
- **Sessions: delete several at once** (tick rows, a Size & agents row = all its runs, running/queued can't be
  ticked, one confirmation, one-by-one delete with a count).
- **Fair setup comparison**: Leaderboard › By setup has a **Models | Size & agents** switch; Cost planner has
  **Plan from** a group at one editable GPU price. Rules R1 to R7 in
  `docs/superpowers/specs/2026-12-01-fair-setup-comparison-design.md`.
- **Group page (option A)**: one run bar (models + setups) controls every tab; header chip "N setups"; no "this run"
  marks; tab headlines, Overview findings and runs table from the selected runs; the opened run's tiles, scores,
  repeat line and LLM explanation are hidden on a group page; **one shared detail pick** for every detail card
  (embedded views, flow explorer, limits check, capacity, cold start included). Design:
  `docs/superpowers/specs/2026-12-01-group-page-design.md`.

**Late November (summary)**
- Every tab of a group run compares all runs: run bar, lanes grouped by model or setup, model × setup matrix;
  run pickers on detail cards in Agent Analysis, Performance, Cost, Reliability, Recommendations.
- Findings-first analysis (phases E1 to E4): KPIs, outcome bar, class heatmap, analyst workload, GPUs needed,
  measured agent count, cost per attack caught, "Which setup should I use?", small-sample gate (<20 flows),
  one-model Ranking collapse, single Overview scores table, logo everywhere, fonts.
- Size & agents feature (precision 4/8/16-bit, 1 to 10 agents), phases A/B/C alignment, PDF report, explainer,
  waiting list, Telegram, admin pages, per-user separation (see older specs in `docs/superpowers/specs/`).

## 8. Live data (agentmeter.win, at handoff)

- GPU: offline (RTX 3090 last seen 29 Nov). 3 users (admin, isma, farhan). 6 sessions, all Qwen2.5 7B.
- Two Size & agents groups on `cicids_full_300`:
  - 10 alerts, 4 setups (4-bit 2/4 agents, 8-bit 2/4 agents). 4-bit 2 agents fastest (3.41 s/flow);
    8-bit 2 agents has 90% usable answers (flagged). At $0.24/GPU hour: both 4-bit fit 1 GPU ($5.76/day for
    10,000 alerts), both 8-bit need 2 GPUs ($11.52/day).
  - 5 alerts, 2 setups (16-bit 1 and 10 agents). Not comparable with the 10-alert group (different alerts).
- Owner settings to consider: time zone is UTC (suggested `Asia/Kuala_Lumpur`), no default models ticked.

## 9. Tests

```bash
bash scripts/test_all.sh e2e
```
```bash
python -m pytest -q -p no:warnings tests
```
```bash
bash tests/e2e/cp_stack.sh /tmp/cp-out
```
- `test_all.sh e2e` runs 11 Playwright flows on a mock GPU backend (all pass at handoff: insights 86, service 30,
  session_analysis 27, app 106, datasets_gpu 15, workflow 24, telemetry 5, observability 21, model_picker 17,
  ids 10, experiment 48). Kill stale servers first (`pkill -f scripts/serve.py`), port 8766.
- `cp_stack.sh` runs the control-plane walk-through (107 pass), incl. delete-several.
- Retake How to use screenshots: `CP_SCRIPT=tests/e2e/guide_shots.js bash tests/e2e/cp_stack.sh /tmp/gs`.
- Known: `split_flow`, `explain_flow` need special setups and are not in `test_all`. One hover test in
  insights_flow is occasionally flaky (passes on rerun).
- Chromium + Playwright are preinstalled in the cloud container (`require('playwright')`).

## 10. Open items / ideas not done

- PDF report does not yet reflect the group page design (fair comparison, run bar).
- The same "GPUs needed" card appears in Performance and in Cost volume (duplicate).
- Limits check result table could name the picked run.
- Leaderboard Size & agents with several models: the one-sentence answer gets long (one sentence per model).
- Model Ranking of a multi-model run still ranks the opened run's models (by design, out of scope).
- `serve.py` local mode shows "Welcome back" (no account); greeting with a name needs the control plane.

## 11. How to start the new chat

Paste something like:

> Continue my FYP project AgentMeter. Read `docs/HANDOFF.md` in the repo first (branch `claude/cool-shannon-55mauu`),
> then follow its working rules (mockup first, push to both branches, give deploy steps, no em dashes or
> semicolons on screen). Next I want: …
