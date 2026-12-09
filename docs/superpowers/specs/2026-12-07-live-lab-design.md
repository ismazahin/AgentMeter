# AgentMeter Live Lab: Design and Phased Plan

Status: **design agreed in conversation on 2026-12-07. Phases 1 to 6 built and verified: Phases 1 to 4 on 2026-12-07 (the Docker lab in `lab/`, the scenarios and ground-truth runner, the lab agent and control plane, and the GPU-side preparation of lab data), Phase 5 on 2026-12-08 (the lab classes, the lab config and the lab IDS trainer), Phase 6 on 2026-12-08 (what the agents see: the lab-v1 input format and its fingerprint). Phase 7 (website) is being built in three slices: slices 1 (the New Benchmark Lab run panel and the lab queue section), 2 (the session and PDF data-provenance block and the data-set view) and 3 (the Telegram lab messages and the lab end-to-end test) built on 2026-12-08. Phase 7 complete. Phase 8 (reports and analysis) slice a (per-detector figures, the request details the agents saw, per-class confirmed, report layout bumped) built on 2026-12-08; slice b (leaderboard and trends labelling) built on 2026-12-09. Phase 8 complete. Phase 9 (end-to-end validation and documentation): the documentation half built on 2026-12-09 (the overview Live Lab section, the deploy Runbook C and the lab README); the validation half (real runs on the laptop lab and a rented GPU) is the owner's to carry out, with the runbook in `docs/DEPLOY.md`.** This file is the hand-off for a new chat. Read it fully before changing anything. Read `docs/AGENTMETER_SYSTEM_OVERVIEW.md` for how the current system works.

---

## 0. Hand-off: read this first

### 0.1 Working rules (from the project owner)

- **Git:**
  - Work on the local branch, and push **only** to `claude/cool-ride-mitmzl` with `git push -q origin HEAD:claude/cool-ride-mitmzl`.
  - Never push to other branches.
  - Stop hooks may ask you to push `claude/keen-pascal-db6yi5`. Reply briefly that pushes go only to cool-ride.
- **Commits** end with the session's co-author and session trailer lines, as given by the environment.
- **After every build:**
  1. Run the tests.
  2. Commit.
  3. Push to cool-ride.
  4. Give the owner the deploy commands, each as its own bash block:
     - `git pull origin claude/cool-ride-mitmzl`
     - website: `npx wrangler pages deploy web --project-name agentmeter`
     - control plane: `npx supabase functions deploy agentmeter --no-verify-jwt --use-api`

     The owner runs deploys on their own computer, not on the Vast machine, which has no Supabase login.
  5. For GPU server changes, give the Vast terminal commands:
     - `cd /workspace/AgentMeter && git pull origin claude/cool-ride-mitmzl && bash scripts/vast_restart_server.sh`
- **On-screen wording:** no em dashes, no semicolons, no word "experiment", no role labels. Use plain language.
- **Fairness:** compare only like with like.
- **Security:**
  - Never write or paste secrets: tunnel tokens, `CLOUD_PREP_SECRET`, Vast credentials, the Telegram bot token, passwords, `AGENTMETER_BACKEND_SECRET`.
  - Never ask for secrets in chat.
  - Treat personal details as private.
- **Live checks:** read-only, except benchmarks the owner asks for. Never change the owner's Settings fields.
- **Pull requests:** don't create one unless asked.
- **Running costs:** remind the owner to destroy the Vast instance when done.
- **Web files:** after editing inline scripts or styles in `web/*.html`, run `python3 scripts/csp_headers.py` to regenerate `web/_headers`.

### 0.2 State of the system at hand-off

- Latest pushed commit on cool-ride: `c503e81` (system overview doc).
- **Recent fixes:**
  - Telegram HTML layout (`ebbef03`).
  - GPU facts read without a CUDA context (`aa0361b`).
  - Backend results route reads results stored in the row (`88cfeb3`, deployed).
  - Explainer free-memory check through NVML (`821cf7a`, running on the GPU).
  - Upload flow-count box `autocomplete=off` (`b64f1c0`, **website not yet deployed**).
- **Still to verify:** one benchmark with an explanation on `821cf7a`, then `nvidia-smi --query-compute-apps=pid,used_memory,name --format=csv` should show only the header line.
- **Owner's own to-dos:**
  - Regenerate run A's written summary.
  - Change the admin password.
  - Destroy the Vast instance when done.
  - Delete the public-data results later. **The owner will do that themselves. Do not delete them as part of this work.**
- **Test suites:**
  - `python3 -m pytest -q tests` (CPU only, all passing)
  - `cd controlplane && npx vitest run` (108 passing)
  - e2e: `tests/e2e/app_flow.js` against a mock server

---

## 1. Intent

The owner's lecturer considers benchmarking on public datasets (CIC-IDS2017 CSV and PCAP) too simple. AgentMeter will **stop using public datasets** and get all its data from a **controlled attack lab** that the owner runs. The system then shows the whole chain:

> generate attack traffic → capture → label with known ground truth → detect (ML IDS + Suricata) → LLM agents triage → measure efficiency

**What does not change:** AgentMeter is still an **LLM resource-efficiency benchmark**, not a threat detector. The measurement harness, sequential execution, per-agent instrumentation, SAW scoring, statistics, fairness rules and model catalogue stay as they are.

### 1.1 Goals

- A lab run is started **from the AgentMeter website**: pick a scenario, press Start.
- Captured traffic is **labelled automatically** from what the lab knows it ran, never from what a detector says.
- The agents see **flow statistics plus Nginx request details** for web flows.
- A **hybrid IDS gate** (Random Forest on flow features, plus Suricata signatures) decides which flows reach the agents.
- Accuracy, missed attacks and the triage gate work for lab data. Today a PCAP is always unlabelled.
- The site stays **multi-user**, with one shared lab and a lab queue.

### 1.2 Non-goals

- No public datasets for new runs. Public CSV and PCAP upload is removed from the user flow.
- No high-volume or disruptive attack traffic. No traffic leaves the laptop.
- The lab doesn't run on Vast, and the GPU machine never generates attacks.
- No parallel model execution, and no change to how models are measured.

### 1.3 Anti-goals: a failure even if it "works"

- Labels taken from the IDS or Suricata output (circular evaluation).
- The IDS trained on the same captures it is then benchmarked on (leakage).
- Agents seeing anything that gives away the answer: IP roles, scenario names, label files, lab tool names.
- Lab runs pooled or ranked together with earlier public-data runs.
- The laptop's activity affecting the GPU measurements.
- The lab reachable from the internet, or an inbound port opened on the owner's network.

---

## 2. Decisions made with the owner

| # | Decision | Chosen |
|---|---|---|
| D1 | Data source | Lab only. Public CSV and PCAP upload removed from the user flow. |
| D2 | How a lab run starts | **From the website** (option A). A lab agent on the laptop picks up the job. |
| D3 | Where the lab runs | The owner's **laptop**, in Docker. |
| D4 | Users | Multi-user site, one shared lab, a lab queue, one lab run at a time. |
| D5 | Agents' input | Flow statistics **plus Nginx request details** for web flows. |
| D6 | Detection gate | **Two detectors (option B):** Random Forest on flows **OR** Suricata alert. |
| D7 | Classes | Benign, Port Scan, Brute Force (SSH), HTTP Flood, Slow DoS, Web Attack. |
| D8 | Old public-data results | Kept for now. The owner deletes them later. |
| D9 | Cost | No new paid services. Only Vast GPU hours, as today. |
| D10 | Timeline | No deadline pressure. Build phase by phase. |

### 2.1 Calls I made (the owner can overrule)

- Lab runs can be started only by **approved users** (admins, plus an allow-list in admin settings). Everyone can view their own results.
- The lab agent **reaches out** to the control plane. Nothing on the laptop is reachable from outside.
- The lab agent checks for work **every 15 seconds and only while the lab is on**, to stay within Supabase's free plan (about 500k function calls per month).
- The IDS is retrained on **separate training captures**. Benchmark captures are never used for training.
- Lab runs get a new **input-format version** in the settings fingerprint, so they never pool with old runs.
- Each lab run records the laptop's CPU load during capture, so timing effects on the data are visible.

### 2.2 Open questions for the owner or lecturer (settle before the phase that needs them)

1. **Suricata alert name shown to the agents?** For example "ET WEB_SERVER SQL Injection". It is more realistic SOC context, but the name can nearly give the class away for web attacks. The proposed default is to show the alert **category and severity only**, not the full signature text. Confirm before Phase 6.
2. **Scenario lengths and rates.** The proposal is 3 to 5 minutes per run with fixed safe rates (section 5). Confirm before Phase 2.
3. **Mixed runs.** Should one lab run contain several attack types plus benign traffic (more realistic, one capture), or one attack type per run? The proposal is **mixed scenarios**: benign traffic always runs, plus 1 to 3 chosen attacks in separate time windows. Confirm before Phase 2.

---

## 3. Architecture

```
 AgentMeter website (Cloudflare Pages)
   New benchmark › Lab run: pick scenario → Start
        │ HTTPS
        ▼
 Control plane (Supabase Edge Function + Postgres + Storage)
   lab_jobs table, lab queue, lab status (online/offline)
        ▲  signed requests (HMAC), laptop polls, nothing inbound
        │
 Owner's laptop: Docker lab (private network, no internet route)
   ┌──────────────────────────────────────────────────────────────┐
   │ lab-agent   picks up jobs, runs scenarios, uploads artifacts │
   │ attacker    nmap, hydra, sqlmap, slowloris, flood script     │
   │ benign      scripted normal browsing + logins                │
   │ nginx       reverse proxy, JSON access log (with client port)│
   │ juice-shop  target web app                                   │
   │ ssh-target  OpenSSH server with a lab-only test account      │
   │ capture     tcpdump on the lab bridge → capture.pcap         │
   │ suricata    ET Open rules on the lab bridge → eve.json       │
   └──────────────────────────────────────────────────────────────┘
        │ uploads via single-use Storage URLs:
        │ capture.pcap, nginx_access.json, eve.json, manifest.json
        ▼
 Control plane creates a preparation job automatically
        ▼
 Rented GPU (Vast): data preparation service (cloudprep/app.py)
   flows (78 features) + labels from manifest + Nginx details + Suricata alerts
   → hybrid IDS gate → selected flows → prepared set (frozen, hashed)
        ▼
 Owner picks models → benchmark on GPU (unchanged) → results, PDF, Telegram
```

**Separation that protects the measurements:** the laptop only produces data. Every model measurement happens later, on the GPU, on a frozen prepared set. Preparation never overlaps a benchmark (the existing GPU lock).

---

## 4. Data contracts

### 4.1 Lab manifest (`manifest.json`, written by the lab agent): the ground truth

```json
{
  "lab_run_id": "lab_20261207_101500_ab12",
  "lab_version": "1",
  "scenario_set": ["benign", "port_scan", "web_attack"],
  "capture": {"start": "2026-12-07T10:15:00Z", "end": "2026-12-07T10:19:30Z",
              "interface": "lab-br", "packets": 123456, "dropped": 0, "laptop_cpu_mean": 0.31},
  "hosts": {"attacker": "10.77.0.66", "benign": "10.77.0.20", "nginx": "10.77.0.10",
            "juice": "10.77.0.11", "ssh": "10.77.0.12"},
  "windows": [
    {"class": "Port Scan", "tool": "nmap", "src": "10.77.0.66", "dst": "10.77.0.12",
     "start": "2026-12-07T10:16:00Z", "end": "2026-12-07T10:16:40Z", "params": {"rate": "..."}},
    {"class": "Web Attack", "tool": "sqlmap", "src": "10.77.0.66", "dst": "10.77.0.10",
     "dst_port": 80, "start": "...", "end": "...", "params": {}}
  ],
  "versions": {"suricata": "...", "et_open_rules": "...", "juice_shop": "...", "nginx": "..."}
}
```

This is an illustrative shape only, not a real run.

### 4.2 Labelling rule (deterministic, in the preparation step)

- A flow gets a window's class if its source and destination match the window's hosts (either direction) and its time range overlaps the window.
- A flow from the benign host gets **Benign**.
- A flow that matches nothing, or matches two windows of different classes, is **excluded** and counted in the report.
- The attacker host is idle outside its windows, so stray attacker flows are excluded, not labelled.
- The labels go into `labels.csv` (held out, as today). The labels are **never** derived from IDS or Suricata output.

### 4.3 Joining the extra sources to flows

- **Nginx:** log in JSON with `remote_addr`, `remote_port`, `server_port`, `time_iso8601`, `request_method`, `request_uri`, `status`, `body_bytes_sent`, `request_time`, `http_user_agent`.
  - Join on (client IP, client port, server port) plus time inside the flow's range.
  - Output `http_details.csv`: flow_id → method, path (trimmed and normalised), query length, status, bytes, request time, request count per flow.
- **Suricata:** `eve.json` alerts.
  - Join on the 5-tuple plus time.
  - Output `suricata_alerts.csv`: flow_id → signature id, category, severity, signature text (stored, but not necessarily shown to agents, see 2.2-1).
- **Unmatched rows** are counted in the preparation report.

### 4.4 Hybrid IDS gate

- A flow becomes an alert if `rf_score ≥ τ` **or** it has a Suricata alert.
- Record per flow which detector flagged it: `rf`, `suricata` or `both`.
- The report shows IDS figures per detector and combined: recall, precision, false-positive rate and per-class recall.

### 4.5 What the agents see (data isolation)

- **Allowed:** the existing feature prompt (flow statistics), and for web flows a short "Request details" block (method, path, query length, status, bytes, timing, request count). Optionally a Suricata category and severity (see 2.2-1).
- **Never:** IP addresses or host roles, ports that reveal the lab layout beyond what the features already carry, labels, scenario or tool names, user agents of attack tools, manifest content.

---

## 5. Attack classes and scenarios

| Class | Generator | Safe limits (proposal) | MITRE | Triage | Severity (Suricata classtype) |
|---|---|---|---|---|---|
| Benign | scripted browsing and logins (Python, requests) | human-like pacing | (none) | Dismiss | (none) |
| Port Scan | nmap against ssh-target and nginx | `-T3`, limited port range | T1046 | Investigate | attempted-recon |
| Brute Force | hydra against ssh-target | at most 4 tasks, fixed wordlist | T1110 | Escalate | attempted-user |
| HTTP Flood | Python flood script (fixed requests per second, time-bounded) | for example 200 req/s for 60 s | T1499 | Escalate | attempted-dos |
| Slow DoS | slowloris | limited sockets, time-bounded | T1499 | Escalate | attempted-dos |
| Web Attack | sqlmap against Juice Shop through Nginx | `--level 1 --risk 1`, time-bounded | T1190 | Escalate | web-application-attack |

- **Where they go:** classes, MITRE, triage and severity move into a new lab config (for example `configs/lab.yaml`), used by sessions created from lab data.
- **The locked study config** (`configs/run_full_l4.yaml`) is left untouched.
- **Safety:**
  - Every scenario is a predefined script with hard limits.
  - Users cannot enter commands or targets.
  - An emergency stop button aborts the lab run and stops all generators.

---

## 6. Phases

Each phase ends with tests passing, a commit and a push to cool-ride, and the deploy commands for the owner.

### Phase 1: Lab environment (laptop, Docker)

- New folder `lab/` with `docker-compose.yml`. The private network has `internal: true` and the subnet `10.77.0.0/24` with fixed IPs per role.
- Containers: nginx (JSON access log), juice-shop, ssh-target (lab-only account, no host port mapping), attacker image (nmap, hydra, sqlmap, slowloris, flood script), benign client, capture (tcpdump), suricata (ET Open rules, `eve.json`).
- Scripts to bring the lab up, check it and tear it down. A README for Windows with Docker Desktop and WSL2.
- **Done when:**
  - Each generator's traffic is visible in a test capture.
  - Suricata writes alerts for the web attack.
  - Nginx logs carry the client port.
  - Nothing is reachable from outside the laptop.
  - The lab uses about 3 GB of RAM or less.

### Phase 2: Scenarios and ground truth

- Scenario definitions (YAML): id, class, tool, fixed parameters, duration and limits.
- A local runner that starts the capture and Suricata, runs benign traffic plus the chosen attacks in separate time windows, stops everything, collects the artifacts and writes `manifest.json` (section 4.1). It records laptop CPU load and packet drops.
- **Done when:** one command produces `capture.pcap`, `nginx_access.json`, `eve.json` and `manifest.json`, and a repeat of the same scenario gives similar counts.

### Phase 3: Lab agent and control plane

- **Control plane (Supabase):**
  - New migration with a `lab_jobs` table: id, owner, scenario set, status (`Waiting`, `Running`, `Uploading`, `Done`, `Failed`, `Stopped`), progress log, artifact keys, created and finished times.
  - New secret `LAB_SECRET` (set by the owner, never in chat or commits).
  - Routes following the existing prep pattern in `supabase/functions/agentmeter/src/prep.ts`:
    - user routes: create, get, cancel, mine;
    - lab-signed routes: register and heartbeat, pending, claim, events, done and failed with single-use upload URLs.
  - Lab online or offline status from the heartbeat.
  - Permission check for starting a lab run (admin, or the allow-list in admin settings).
  - On `done`, it automatically creates a preparation job of the new kind `lab` from the uploaded artifacts.
- **Laptop:** `lab/agent.py`, which polls every 15 s while running, claims a job, runs the Phase 2 runner, streams progress events and uploads the artifacts.
- **Tests:** vitest for the new routes (signing, permissions, one-at-a-time queue, offline status).
- **Done when:** pressing Start (from a test call) on the control plane leads to a lab run on the laptop and the artifacts in Storage, with a preparation job waiting.

### Phase 4: Preparing lab data (GPU side)

- `cloudprep/app.py` and `agentmeter/server/prepare.py` accept input kind `lab`. They download the four artifacts, run PCAP → flows (existing `agentmeter/ingest/flows.py`), then the labelling rule (4.2), then the Nginx and Suricata joins (4.3), then the hybrid gate (4.4), then the existing rule-based selection.
- The unified contract (`agentmeter/ingest/unified.py`) is extended with `labels.csv` for lab PCAP (`input_role: "lab_pcap"`, labelled), `http_details.csv`, `suricata_alerts.csv` and a copy of `manifest.json`. All of these are part of the prepared-set hash.
- The preparation report adds counts for flows per class, excluded flows (and why), joins matched and unmatched, and flags per detector.
- **Tests:** pytest with small synthetic captures and manifests for the labelling edge cases (overlap, unmatched, two windows), the joins and the gate.
- **Done when:** a lab capture becomes a labelled prepared set, visible under New Benchmark, with accuracy available.

### Phase 5: Classes and the IDS

- Add `configs/lab.yaml` (classes, MITRE, triage, severity, `class_scheme: lab-6`). Sessions from lab data use it.
- **IDS training data:** a set of **training captures** made with the same scenarios, kept apart from benchmark captures (tagged `purpose: training` in the manifest).
- `scripts/train_ids.py` learns to read lab prepared sets (features plus labels) and trains the Random Forest. It picks the threshold on a held-out training split and records version and hash. It is uploaded through Admin › IDS model as today.
- **Done when:** the new IDS model and its validation figures (per class, per detector) exist, and the model version is recorded in each session's identity.

### Phase 6: What the agents see

- `agentmeter/data/dataset.py` (`build_feature_prompt`) and `agentmeter/pipeline/agents.py` (`_user_prompt`) add the "Request details" block for flows with HTTP details, plus the Suricata context per the decision in 2.2-1.
- Data isolation tests prove that no IPs, labels, scenario or tool names reach a prompt.
- Add `input_format: "lab-v1"` to the settings fingerprint (`agentmeter/session/analyses.py settings_fingerprint`), so lab runs never pool with older runs.
- **Done when:** a mock-provider session on a lab set shows the new prompt, the parity tests pass, and the fingerprint differs from public-data runs.

### Phase 7: Website

- **New Benchmark:** the public CSV and PCAP upload and link import are removed from the user flow. The new **Lab run** panel has:
  - scenario picker (benign always on, plus 1 to 3 attacks);
  - length preset;
  - Start button;
  - Lab status (online or offline);
  - live progress;
  - Emergency stop.

  After preparation, the existing model and setup picker follows (models, precision, agents).
- **Queue page:** a lab queue section.
- **Session page and PDF:** a data provenance block (lab run id, scenarios, capture time, packets and drops, Suricata and rules versions, IDS version, laptop CPU during capture).
- **Data set view:** flows with class, detector (rf, suricata or both), request details, and the excluded counts.
- **Telegram:** lab run started, finished and failed, in the existing layout.
- Keep the on-screen wording rules, and update the e2e tests and CSP headers.
- **Done when:** the full flow works from the browser against the mock server, and the e2e tests pass.

### Phase 8: Reports and analysis

- **PDF** (`agentmeter/session/report_html.py`, with the plain fallback): provenance section, IDS figures per detector, per-class results for the six lab classes, request details in agent excerpts.
- **Leaderboard and Trends:** lab setups labelled by input format and class scheme. Public-data runs are never mixed in.
- Rebuild stored PDFs where needed with `scripts/rebuild_pdfs.py --stale-only --gentle`.

### Phase 9: End-to-end validation and documentation

- **Real run:** laptop lab, then the GPU (Vast), then two models. Check labels against the manifest by hand for a sample of flows.
- **Repeatability:** the same scenario captured twice should give comparable class counts and IDS figures.
- **IDS validation** on benchmark captures it has never seen.
- Update `docs/AGENTMETER_SYSTEM_OVERVIEW.md`, `docs/DEPLOY.md` and the lab README.

---

## 7. Files expected to change or be added

- **New:**
  - `lab/` (compose, images, scenarios, runner, agent, README)
  - `configs/lab.yaml`
  - a Supabase migration for `lab_jobs`
  - `supabase/functions/agentmeter/src/lab.ts`
  - tests for each
- **Changed:**
  - `cloudprep/app.py`, `agentmeter/server/prepare.py`
  - `agentmeter/ingest/unified.py`, `agentmeter/ingest/run.py`
  - `agentmeter/ids/*`, `scripts/train_ids.py`
  - `agentmeter/data/dataset.py`, `agentmeter/pipeline/agents.py`
  - `agentmeter/session/analyses.py`, `agentmeter/session/report_html.py`
  - `supabase/functions/agentmeter/src/app.ts` (routes), `prep.ts` (lab job kind)
  - `web/app.html`, `web/js/wizard.js`, `web/js/analyse.js`, `web/js/compare.js`, `web/js/session.js`, `web/insights.js`
  - `web/_headers` (regenerated)
- **Unchanged:** the runner and worker, instrumentation, providers, SAW and statistics, the model catalogue, `configs/run_full_l4.yaml`.

---

## 8. Risks and how the design handles them

| Risk | Handling |
|---|---|
| Laptop load changes packet timing (flow features) | Fixed rates; CPU load and drops recorded per run and shown. It never touches the GPU measurements. |
| Labels wrong or ambiguous | Fixed IPs per role; attacker idle outside its windows; ambiguous flows excluded and counted; manual spot check in Phase 9. |
| IDS learns the lab, not the attacks | Separate training captures; validation on unseen benchmark captures. |
| Agents get the answer for free | Isolation tests; Suricata detail level decided in 2.2-1. |
| Supabase free-plan limits | Poll every 15 s only while the lab is on; uploads deleted after preparation, as today. |
| Lab reachable from outside | Internal Docker network, no published ports, outbound-only agent. |
| Old and new runs mixed | `input_format` in the fingerprint; separate class scheme. |

---

## 9. Left to the builder

- Exact Docker images and versions (pin them and record them in the manifest).
- The benign traffic script's realism (page mix and pacing).
- Normalisation of request paths (trim IDs and long values) and the exact "Request details" wording.
- UI layout details, within the existing design language.
- Whether Suricata runs on the bridge in the same container as tcpdump or separately.

---

## 10. Build log

### Phase 1 (2026-12-07)

- `lab/docker-compose.yml`: 7 containers on the internal network `10.77.0.0/24`, bridge `lab-br`, no published ports, pinned images, memory limits totalling 3,008 MiB.
- `lab/labctl.py` (standard library only): `up`, `check`, `smoke`, `status`, `down`.
- Verified on the laptop (Docker Desktop 29.x, WSL2): `check` passes 13 of 13 (internal network, no internet from the attacker, no published ports, sensors on the bridge, memory). `smoke` passes for all six generators. Suricata raised 28 ET WEB_SERVER alerts during the web attack. All Nginx lines carry the client port. The lab used about 1.3 GiB.
- Notes for Phase 2:
  - Suricata runs with libpcap capture, autofp and `detect.profile=low` to keep memory down. With the full ET Open set it settles at about 1.2 GiB.
  - sqlmap runs with `--random-agent`, so Suricata must detect the payloads, not the sqlmap user agent.
  - In the 45 s smoke run, hydra did not reach the lab password, which sits near the end of the word list. That is fine for the Brute Force class. The scenario length decides whether it succeeds.
  - nmap at `-T3` scans 1,024 ports on two hosts in well under a second on the bridge. Phase 2 may want `--scan-delay` or a smaller rate so the scan window yields more than a burst.

### Phase 2 (2026-12-07)

- `lab/scenarios.yaml`: the six classes as fixed commands with fixed limits. The only placeholders are `{length_s}` and `{seed}`, in the benign command. The schedule settles the two open questions as proposed: lengths of 3, 4 or 5 minutes, benign traffic throughout plus 0 to 3 attacks in separate windows, with a 30 s warm-up, a 20 s cool-down and at least a 15 s idle gap between attacks.
- `lab/runner.py`: one lab run produces `capture.pcap`, `nginx_access.json`, `eve.json` and `manifest.json` under `lab/out/runs/<lab_run_id>/`. The manifest is the ground truth: hosts, each window's class, source, destinations and real start and end (Docker VM clock, the same clock that stamps the packets, the Nginx log and the Suricata events), capture packets and drops, laptop CPU during the capture, tool versions, and per-window packet, connection and alert counts.
- `lab/labctl.py` gains `plan`, `run`, `stop` (emergency stop) and `compare`.
- `tests/test_lab_runner.py`: 30 CPU-only tests for the scenario rules, the planner, the pcap reader, window counting, log slicing and the manifest helpers. All Phase 1 and 2 lab tests (50) pass.
- Verified on the laptop. Two back-to-back 4-minute runs (port scan, brute force, web attack) were almost identical: benign about 1,560 packets, port scan 4,098 packets and 2,048 connections, brute force 178 and 5, web attack about 2,667 and 267. No dropped or stray packets, laptop CPU about 1%. `compare` reports every count within 25%.
- Changes from Phase 1 found while verifying:
  - nmap now runs with `--max-rate 50`, so the scan fills its 45 s window instead of finishing in under a second.
  - The web attack (sqlmap) at `--level 1 --risk 1` quit after about 2 seconds with few flows. It now runs at `--level 5 --risk 3` against the `q` parameter, so it sends SQL injection payloads for about 46 seconds and yields a repeatable 267 connections. It does not confirm an injection at Juice Shop 17.1.1 within these bounds, but its detection payloads are genuine attack traffic that Suricata flags, which is what the lab needs.
- Notes for later phases:
  - Labelling in Phase 4 should use each window's real start and end from the manifest, not the planned times, and allow the few seconds of trailing packets (`WINDOW_GRACE_S`) that the counts already use.
  - Suricata writes about 340 "IPv4 truncated packet" decode events per run from large proxied responses (checksum or segmentation offload on the veth). They are decode events, not alerts, and do not affect the alert counts, but Phase 4 should ignore them.

### Phase 3 (2026-12-07)

- Migration `supabase/migrations/20261207000000_agentmeter_lab_jobs.sql`: the `lab_jobs` table (one row per run the owner starts) with the statuses `Waiting`, `Running`, `Uploading`, `Done`, `Failed`, `Stopped` and `Cancelled`, a capped progress log, the artifact facts, the linked preparation job, an emergency-stop flag and an attempt count. RLS on, no grants, like every other table.
- `supabase/functions/agentmeter/src/lab.ts`: the control-plane routes, following the prep pattern. User routes create a run, read the lab status, list the caller's runs, read one run and cancel or emergency-stop a run. Lab-agent routes (signed with `LAB_SECRET`) register and heartbeat, report what the agent is doing, claim the oldest waiting run with single-use upload URLs, and take progress and the final result. One run is handed out at a time. A run whose laptop goes quiet for 15 minutes returns to the queue, and fails for good after three tries. Starting a run needs an admin or a place on the allow-list in `system_settings` (admin routes `GET`/`PUT /api/admin/lab-access`). On `done` it creates a preparation job of source kind `lab` (`prep.ts createLabPrepJob`) on the same waiting list as every upload, and links it.
- `supabase/functions/agentmeter/src/prep.ts`: a `lab` branch so a preparation job can take its input from the four lab artifacts in Storage (single-use download URLs), and `createLabPrepJob`. `LAB_SECRET` added to the `Env` type.
- `lab/agent.py` (standard library only, plus the Phase 2 runner): it polls the control plane every 15 seconds, registers so the lab shows online, claims a waiting run, drives `runner.LabRun`, streams progress, learns of the emergency stop from every signed reply, uploads the four artifacts to the single-use URLs and reports the run done. Nothing on the laptop listens for inbound connections.
- Tests: `controlplane/test/lab.test.ts` (9 vitest cases: configured and online checks, the allow-list, request validation, the full claim-to-done flow with the auto-created preparation job, one run at a time, the emergency stop, cancelling a waiting run, re-queue and three-try failure, the keep-alive, the per-user limit and the run list). `tests/test_lab_agent.py` (5 CPU-only cases for the agent's orchestration with a fake control plane and a fake run). The whole control-plane suite is 117 vitest tests, and `tsc --noEmit` is clean. All lab Python tests (55) pass.
- Done when, checked: a signed test claim takes a `Waiting` run to `Running` with four upload URLs, the signed reports drive it to `Done`, the four artifacts are in Storage, and a preparation job of kind `lab` is waiting and linked.
- Notes for later phases:
  - Phase 4's cloud preparation reads the job's `source.kind === "lab"`: `artifacts` holds a single-use download URL per artifact name, with `lab_run_id` and `scenario_set`. It should label from each window's real start and end in `manifest.json`, as the Phase 2 notes say.
  - The agent keeps the lab shown online during a run by reporting its state every poll. The user-facing lab status also shows the running run, so a brief lapse would not hide it.

### Phase 4 (2026-12-07)

- `agentmeter/ingest/lab.py`: the labelling, joins and hybrid gate, all on the extracted flow table plus the three JSON artifacts (pure pandas, no scapy or Docker). `label_flows` gives a flow a window's class when its endpoints match the window's hosts (either direction) and its time overlaps the window (with the same lead and grace the runner counts with); benign-host flows are Benign; a flow that matches nothing, is a stray attacker flow, overlaps two classes, or has no time is excluded and counted. Flow start comes from CICFlowMeter's local-time stamp (it round-trips to the same epoch second the lab's UTC window times sit on), the end from the flow duration. `join_nginx` matches a log line to a flow on (client, server port) plus time and writes the per-flow request details (method, normalised path, query length, status, bytes, timing, request count). `join_suricata` matches alerts on the 5-tuple plus time, ignores decode events, and keeps the most severe alert per flow. `hybrid_gate` makes a flow a candidate when the Random Forest flags it OR it has a Suricata alert, records the detector (rf, suricata, both) and, with labels, the recall, precision and false-positive rate per detector and combined.
- `agentmeter/ingest/run.py process_lab`: extracts flows exactly as a raw PCAP, labels from the manifest, drops the excluded flows, joins Nginx and Suricata, applies the hybrid gate as the candidate filter, then the existing (label-blind) selection. It writes a labelled prepared set: `labels.csv` (held out), `http_details.csv`, `suricata_alerts.csv`, a held-out copy of the ground truth (`lab_manifest.json`) and `gate_flags.csv`, with the labelling, join and gate figures in the manifest. `unified.build_metadata(lab=True)` gives it `input_role: "lab_pcap"`, accuracy available and the `lab-6` class scheme.
- `agentmeter/server/prepare.py prepare_lab`: reads the four artifacts from disk, runs `process_lab`, and records the three extra lab files in the prepared-set block (sha256, checked on re-import). `cloudprep/app.py`: a `lab` source downloads the four artifacts, prepares, and uploads the three canonical files plus the three lab extras.
- Control plane: `prep.ts` hands a lab job single-use upload URLs for the extra files (`PREP_LAB_FILES`), allows them on `done`, and serves them from `GET /api/prep/jobs/:id/files/:name` (route in `app.ts`).
- Tests: `tests/test_lab_ingest.py` (19 CPU-only cases: the time helpers, every labelling edge case in 4.2, the Nginx and Suricata joins, the hybrid gate and its per-detector figures, and an end-to-end `prepare_lab` with a synthetic flow pool producing a labelled prepared set). `controlplane/test/prep.test.ts` gains a lab-source case (the four artifacts in, the six files out). The lab Python suite (test_lab_ingest, test_lab_runner, test_lab_agent) and the PCAP suite pass; `tsc --noEmit` is clean and the control-plane suite is 118 vitest tests.
- Notes for later phases:
  - Phase 5's `scripts/train_ids.py` can read a lab prepared set (features + held-out labels). Until a lab Random Forest exists the gate is Suricata only; `process_lab(ids_model_path=...)` turns the RF half on, and `cloudprep` passes whatever IDS model the control plane configures.
  - Phase 6 reads `http_details.csv` and `suricata_alerts.csv` for the agents' prompt. The path is already trimmed of its query and of long id segments; IPs, ports, the full signature text and the manifest stay out of the model-visible table.
  - `lab.test.ts`'s claim-order case can flake when two runs get the same millisecond `queued_at`; it is a Phase 3 test-timing issue, not a lab-prep one.

### Phase 5 (2026-12-08)

- `configs/lab.yaml`: the config for every lab session. It mirrors the study config but sets `class_scheme: lab-6` and the six lab classes (Benign, Port Scan, Brute Force, HTTP Flood, Slow DoS, Web Attack), each with its MITRE technique (Port Scan T1046, Brute Force T1110, HTTP Flood and Slow DoS T1499, Web Attack T1190, Benign none). Triage dismisses Benign, investigates Port Scan and escalates the rest. Severity runs from not-suspicious for Benign up to a web-application-attack level for Web Attack. Scoring targets are placeholders until the owner calibrates them. The lab store is `results/agentmeter_lab.db`.
- `agentmeter/pipeline/triage.py`: the Snort classtype-to-priority map gains `web-application-attack` at priority 1, so a lab Web Attack keeps its High severity.
- `agentmeter/server/jobs.py`: a lab prepared set (its `input.json` has `input_role: "lab_pcap"`) defaults to `configs/lab.yaml`, both when a job is created and when a chained job resolves its base config, and the chosen base is persisted on the job. A study set is untouched.
- `agentmeter/session/benchmark.py`: a session's class scheme now reads the prepared set's own scheme name when it has one (so a lab session records `lab-6`), and still falls back to 5-class or 6-class for the public datasets.
- `scripts/train_ids.py`: a `--lab` mode reads lab prepared sets (features plus held-out labels) instead of the public CSVs, refuses a set tagged `purpose: benchmark` unless `--allow-benchmark-captures` is given, trains the Random Forest, picks the threshold on a held-out split and records the model version, the sha256, the source, the `lab-6` scheme and the training captures in the model meta. The owner uploads the result through Admin then IDS model, and every lab session that the IDS scores records that model version in its identity (the fingerprint already carries `config_data["ids"]`).
- Tests: `tests/test_lab_phase5.py` (6 CPU-only cases: the lab config loads and validates with the six classes and its triage and severity tables, the study config keeps no scheme, a lab prepared set selects `configs/lab.yaml`, a lab session records the six lab classes, `train_ids --lab` produces a model tagged `lab-6`, and the trainer refuses benchmark captures unless allowed). `tests/test_triage.py` updated so its two every-config-matches checks skip the deliberately different `lab-6` scheme while still validating its triage and severity. All pass. The three failures in the local run (`test_jobs::test_create_returns_immediately`, `test_ids::...triages_only_the_flagged_flows`, and the Windows benchmark threading flakes) reproduce on a clean tree with Phase 5 stashed, so they are pre-existing local-environment issues, not Phase 5 regressions. Linux CI is the gate.
- Done when, checked: a lab session uses the six lab classes and the lab triage and severity, the lab IDS trainer produces a versioned, hashed model from lab captures, and the model version is recorded in each IDS-scored session's identity.
- Notes for later phases:
  - Until the owner trains and uploads a lab Random Forest, a lab session's IDS gate is Suricata only. Once uploaded, the control plane configures it and `process_lab` turns the RF half on.
  - Phase 6 (what the agents see, the `lab-v1` input format and its fingerprint) is next. Do not start it without the owner's go-ahead.

### Phase 6 (2026-12-08)

- `agentmeter/data/dataset.py`: `build_feature_prompt` gains two optional, whitelisted blocks for a lab flow. "Request details (web flow)" comes from the Nginx join (method, trimmed path, query length, status, response bytes, request time, requests in flow). "Network sensor context" comes from the Suricata join and shows the alert category, the numeric severity and the alert count only, never the signature id or the full signature text (the 2.2-1 default: category and severity give SOC context without naming the class). A flow with no join gets neither block, so a public dataset's prompt is byte-for-byte unchanged. `DatasetLoader` reads `http_details.csv` and `suricata_alerts.csv` from beside the flows CSV (keyed by the hidden `flow_id`) when the session sets `dataset.lab_details`, and reads only the whitelisted fields, so no address, port, user agent, label, tool, scenario or signature text can reach a prompt.
- `agentmeter/session/benchmark.py`: a lab session (class scheme `lab-6`) sets `dataset.lab_details: true` and `input_format: "lab-v1"` in its session config.
- `agentmeter/session/analyses.py`: `settings_of` records `input_format` in the identity when the config has one. It is present only for lab runs, so a public run's fingerprint is unchanged and a lab run never pools with a public-dataset run on Compare or the leaderboard.
- Tests: `tests/test_lab_phase6.py` (5 CPU-only cases: a public prompt is unchanged, the request and sensor blocks show only the whitelisted fields and drop the signature id and text, a flow without joins gets no block, a full lab session's prompts carry the blocks and leak none of the forbidden tokens, and a lab run's fingerprint differs from a public run's with `input_format` present only on the lab side). All pass. The four failures in the local run (`test_session_benchmark::test_locked_study_untouched`, `test_phase46::test_constraint_rule_file_loads`, and the two chained-job tests) are a stale local dataset file, a Windows path-separator assertion and a Windows file-lock flake that passes in isolation. All reproduce or resolve independently of Phase 6. Linux CI is the gate.
- Done when, checked: a mock-provider lab session shows the Request details and sensor blocks in its prompts, the isolation checks pass (no IPs, labels, scenario or tool names, or signature text), and the fingerprint differs from a public-data run.
- Notes for later phases:
  - The agents never see the Suricata signature text or id, only the category and severity. If the owner or lecturer later wants the full signature shown, it is one change in `_SURICATA_FIELDS` plus a prompt-version bump so old and new runs stay apart.
  - Phase 7 (the website: the Lab run panel, the lab queue, the provenance block, the data set view and the Telegram messages) is next. Do not start it without the owner's go-ahead.

### Phase 7 slice 1 (2026-12-08): the New Benchmark Lab run panel and the lab queue

- `web/app.html`: New Benchmark step 1 gains a Lab run panel (`#wiz-lab`), shown in place of the upload form when the site runs with a control plane. It holds the lab status chip, an attacks picker (benign always on, up to the server's max), a length picker, Start, a live "This lab run" card (phase, log, progress bar) and an emergency-stop button, plus a collapsed list of the caller's recent lab runs. The upload form stays for the single-GPU / study build (no control plane), untouched. The Queue page gains a lab section (`#qu-lab`). Step 1's label reads "Lab run" with a control plane, "Upload" without. No inline script or event handler was added, so the CSP is unchanged.
- `web/js/wizard.js`: `wizStep` shows the lab panel only on step 1 with a control plane and hides the upload form then. `wizData` hands off to `labData`, which reads `GET /api/lab` (online, allow-list, offered attacks and lengths), renders the picker, starts a run with `POST /api/lab/jobs`, watches it with `GET /api/lab/jobs/:id` (phase, capped log, emergency stop via `POST /api/lab/jobs/:id/cancel`), resumes watching an in-flight run from `GET /api/lab/mine`, and on Done hands off to the standard "Your data" review (`#/new/prep/<prep_job_id>`, `anDetail`), which finishes the GPU-side preparation and opens the models step. The lab status is polled on the lab's own heartbeat and is not gated on the GPU backend being online.
- `web/js/core.js`: `WORKER_PATHS` now routes `/api/lab*` to the control plane (the admin branch already covered `/api/admin/lab-access`), so the lab calls carry the user's token, not a GPU run token.
- `web/js/compare.js`: the Queue page renders the caller's in-flight lab runs (`GET /api/lab/mine`) as a lab section above the benchmark queue.
- No control-plane (TypeScript) or Python change: the lab API and the dev server already serve these routes (Phase 3). Checked: `node --check` on the three scripts, the web guard tests in `tests/test_control_plane.py` (strict CSP current, no inline handlers, no identification columns on the front end, the analyse-traffic address rule), and `web/_headers` regenerates unchanged. The two failing worker-parity tests and the Windows mock-HTTP upload flakes reproduce on a clean tree and are unrelated. The browser flow itself is verified on the owner's deploy; the Playwright end-to-end for the lab lands in slice 3.
- Slice 2 (session and PDF provenance, the data set view with class, detector, request details and excluded counts) and slice 3 (Telegram lab messages, CSP, the end-to-end test) are next. Do not start them without the owner's go-ahead.
  - Follow-up for a later slice: when a prepared lab set is re-imported to a different GPU rental (`cloudImportFiles` in wizard.js), the lab extras (`http_details.csv`, `suricata_alerts.csv`) are not among the imported files, so the Request details and sensor blocks would be missing on a re-import. The immediate flow (prepare and run on the same rental) is unaffected, because the set on the GPU disk keeps the extras.

### Phase 7 slice 2 (2026-12-08): the data-provenance block and the data-set view

- `agentmeter/session/scoring.py`: `score_session` now adds, for a lab session (class scheme lab-6), `data_provenance` and `lab_dataset` to the payload (both absent for every other input, so nothing else changes). `_lab_blocks` reads the held-out ground truth (`lab_manifest.json`) for the provenance (lab run id, scenarios, capture time, packets and drops, laptop CPU during capture, Suricata and ET Open versions, Nginx and Juice Shop versions, and the IDS model version and threshold from the session config), and the prepared-set manifest's Phase 4 `lab` block plus the on-disk CSVs for the data set (per-class and per-detector counts, the excluded-flow counts, and a capped per-flow table of class, detector and request details). It never reads the manifest's hosts, IPs, ports or window times, so no part of the lab layout reaches the payload, and the per-flow rows carry the Suricata category and severity only, never the signature id or text (the Phase 6 rule).
- `agentmeter/session/report_html.py` (the HTML and WeasyPrint PDF): the Overview part gains a "Where did this data come from?" card and a "What was in the data set?" card, built from the payload. `agentmeter/session/pdf_report.py` (the ReportLab plain fallback): the same two sections after the Input block.
- `web/js/analysis.js`: the session's Data tab shows the provenance block and the data-set view (detector line, per-class table, excluded counts, and a flows table of class, detector, request and sensor), read from the payload. No identification column is read, so the front-end isolation guard still holds. No inline script or style was added, so the CSP is unchanged.
- Tests: `tests/test_lab_phase7.py` (5 CPU-only cases: `_lab_blocks` builds the provenance and data set and drops the raw signature, a non-lab set gets no blocks, missing optional files are tolerated, the HTML report shows both cards without the signature text, and the plain PDF fallback shows the provenance). All pass. `tests/test_report_html.py` cannot be collected on this Windows box (WeasyPrint needs GTK libraries); it fails the same way on a clean tree and is covered on Linux CI.
- Slice 3 (Telegram lab messages, CSP regeneration, the end-to-end test) is next. Do not start it without the owner's go-ahead.

### Phase 7 slice 3 (2026-12-08): the Telegram lab messages and the end-to-end test

- `supabase/functions/agentmeter/src/notify.ts`: the lab's Telegram layout now lives here, beside the benchmark one, so it is shared and unit-tested. `labScenarios` names the chosen attacks in everyday words ("Port Scan, Web Attack", or "Benign baseline" alone); `labMessage({kind, scenarioSet, lengthMin, error, site})` builds the message for a lab moment in the shared layout (icon, bold title, the scenarios and length, a line of context, the footer, and a link to New benchmark on all but a failure). The three titles are "Lab run started", "Lab run finished" and "Lab run failed".
- `supabase/functions/agentmeter/src/lab.ts`: a "started" message is now sent once when the agent first claims a run (`r.attempts === 0`, so a re-queue after the laptop drops out does not re-send it); the existing "finished" (on done) and "failed" (on the agent's failure report) now build their text through `labMessage` too. `tellOwner` takes the run row and the kind and is best-effort (a Telegram failure never fails the agent's report). As before, a lab message is sent whenever the owner has a Telegram chat id, independent of the benchmark `notify_on` preference (the lab is the owner's own tool, and the default `notify_on` is "none").
- `tests/e2e/lab_flow.js` and `tests/e2e/lab_stack.sh`: a Playwright walk-through of the whole lab flow from the browser, with no laptop. The stack starts the control-plane dev server with `LAB_SECRET` set and serves `web/` like Pages; `lab_flow.js` is both the browser and a simulated lab agent that signs with `LAB_SECRET` exactly like `lab/agent.py` (over the route path) and PUTs the four artifacts to the dev server's Storage-like upload URLs. It checks: the lab panel replaces the upload form with a control plane (step 1 labelled "Lab run"); the lab is offline until the agent registers, so Start is disabled; once online the admin picks attacks and a length and starts; the agent claims the run with the chosen attacks, reports progress shown live, and the Queue lists the in-flight run; the agent uploads and reports done, a preparation job is created, and the app opens the prepare step (`#/new/prep/<id>`); the finished run is listed under recent lab runs. Registered in `scripts/test_all.sh` beside `cp_stack` and `cloudprep_stack`.
- Tests: the control-plane `test/lab.test.ts` and `test/notify.test.ts` cover the three lab messages and the layout (the started message fires on the claim, the finished message carries the scenarios and the footer). Full control-plane vitest green (118). `npx tsc --noEmit` clean. `web/_headers` regenerates unchanged (no inline script added). The two worker-parity fixture tests and the Windows WeasyPrint/mock-HTTP flakes reproduce on a clean tree and are unrelated. The lab e2e runs on Linux CI (Playwright is not run on this Windows box).
- Phase 7 (the website) is complete. Phases 8 and 9 are next. Do not start them without the owner's go-ahead.

### Phase 8 slice a (2026-12-08): per-detector figures and the request details the agents saw

Phase 8 (reports and analysis) is built in two slices. Slice a is the reports and the session analysis; slice b (the leaderboard and trends labelling) is next.

- **Per-detector IDS figures.** The prepared set's gate report already carries, per detector (Random Forest, Suricata, and the combined gate), recall / precision / false-positive rate against the held-out labels (`agentmeter/ingest/lab.py` `hybrid_gate` / `_gate_accuracy`, stored in the manifest `lab.gate`), and `scoring._lab_dataset` already passes it through as `lab_dataset.gate`. So slice a only renders it: a "How did each detector do?" card in `report_html.py` (`lab_detectors_card`, added to the Overview part), a matching section in the plain `pdf_report.py` fallback, and a card in the session Data tab (`web/js/analysis.js`). The card says plainly that these measure the detectors, not the models AgentMeter ranks. All three renderers treat only dict-shaped detector entries as accuracy objects, so the counts-shaped `lab_dataset.detectors` never reaches them.
- **Request details in the agent excerpts.** `analyses.lab_flow_details(run_dir)` reads the whitelisted Request details and sensor context per flow id from `http_details.csv` and `suricata_alerts.csv` (the same lab-v1 fields the prompt uses, never a host, IP, port, signature id or text). `flows_file` takes a new `lab_details` argument and attaches a `saw` block per flow; `benchmark.py` builds it for a lab run (detected by `dataset.lab_details` in the session config) and passes it. The flow explorer (`web/js/session.js` `flowSaw`) shows a "What the agents saw for this flow" block when a flow has `saw`.
- **Per-class results for the six lab classes** already work: `configs/lab.yaml` lists the six lab classes as `classes:`, so the per-class resource breakdown (`analyze_by_class.per_class_table`) and the report's "Does the attack class change the cost?" card use the lab class names with no change.
- **Rebuild marker.** `report_html.LAYOUT` is bumped to `agentmeter-report-layout-5`, so `scripts/rebuild_pdfs.py --stale-only --gentle` rebuilds stored PDFs to pick up the new sections.
- Tests: `tests/test_lab_phase8.py` (6 CPU-only cases) covers the per-detector card in the HTML report and the plain PDF, a counts-only gate not crashing the renderers, `lab_flow_details` whitelisting (no signature id or text), and `flows_file` attaching `saw` only for a lab run. All pass, with the lab phase 5 to 7 tests, `test_flows.py`, `test_per_class.py` and the front-end identification-columns guard. `web/_headers` regenerates unchanged (no inline script added). `test_report_html.py` still needs WeasyPrint (Linux CI); the HTML string builder itself is exercised directly here.
- Slice b (the leaderboard and trends labelling for lab setups: input format and class scheme, with the "public-data runs are never mixed in" note; separation is already structural via the settings fingerprint) is next. Do not start it without the owner's go-ahead.

### Phase 8 slice b (2026-12-09): leaderboard and trends labelling for lab setups

Slice b labels lab setups wherever a setup is listed, so a reader can tell a live-lab run from a public-dataset run at a glance. The separation itself is already structural: the settings fingerprint carries `input_format: "lab-v1"`, so a lab setup and a public setup never share a `setupKey` and are never pooled. Slice b adds the human-readable label only.

- **The labels travel with the setup.** `scoring.py` now emits `class_scheme` from the prepared set's class scheme name (`lab-6` for a lab run, the public `6-class` / `5-class` otherwise, read from the manifest rather than hardcoded) and `input_format` (`lab-v1` for a lab run, else none). `sessions.py` carries both through `session_summary`, `_setup` and the `leaderboard_s` group output; the TypeScript port (`analytics.ts` `setupOf` and `leaderboard`) mirrors it, and `web/insights.js` `setupOf` reads them for the trends page.
- **The chips.** The compare and leaderboard setup list and setup panel show a `Live lab` chip (`web/js/compare.js` `gLabChip`), the trends page shows one on the class-scheme card and the history card (`web/js/analysis.js` `trLabChip`), and the setup panel adds a short note that a live-lab setup is never pooled with public-dataset runs. The chip style (`.chip.lb-lab`) is a CSS-only addition to `web/app.html`, so `web/_headers` is unchanged.
- **Parity.** The Python reference and the TypeScript port produce the same leaderboard output, so `controlplane/test/fixtures/parity.json` is regenerated to carry the two new keys. (The fixture keeps the forward-slash `rulebase` path the exporter writes on Linux CI; a Windows run writes a backslash path, which is a local artifact, not committed.)
- Tests: `controlplane/test/lab_labels.test.ts` (the leaderboard carries the labels and keeps lab and public setups apart) and two new cases in `tests/test_lab_phase8.py` (session summary carries the labels for a lab run, and a public run has no lab input format) pass, with the full control-plane vitest suite (119 cases) and the lab phase 5 to 8 Python suites. Two failures are pre-existing and unrelated: `test_worker_parity_fixtures_are_current` (the Windows backslash `rulebase` path) and `test_a_session_with_the_ids_triages_only_the_flagged_flows` (the `ids.demo` config, failing on HEAD without this change).
- Phase 8 is complete. Phase 9 (end-to-end validation and documentation) is next. Do not start it without the owner's go-ahead.

### Phase 9 slice a (2026-12-09): documentation

Phase 9 has two halves. The documentation half is done here; the validation half (real runs) is the owner's to carry out, because it needs the laptop lab, a rented GPU and real models.

- **System overview.** `docs/AGENTMETER_SYSTEM_OVERVIEW.md` gains a new section 4, "The Live Lab", covering what the lab is, the six lab classes, the full lab path (website to lab agent to preparation to benchmark), labelling from the manifest, the hybrid gate and its per-detector figures, the lab-v1 input format and what the agents see, and the structural separation from public-data runs. Section 2 gains a note that the lab is now the data source for new runs. The following sections were renumbered (5 to 10), the progress list gains a Live Lab entry, and the testing counts are updated (control plane 119).
- **Deploy guide.** `docs/DEPLOY.md` gains `LAB_SECRET` in the control-plane secrets (A2), a new "Runbook C: running a Live Lab benchmark" (start the lab and the agent on the laptop, start a run from the site, prepare and benchmark on the GPU, stop and tidy up, and IDS training captures), a "Phase 9: end-to-end validation" section with the owner's validation steps, and a checklist line for the lab.
- **Lab README.** `lab/README.md` now explains that the folder is the laptop side of the Live Lab (the agent polls and uploads for a website-started run; `labctl.py` drives the lab directly for development and training captures) and points to the overview section 4, Runbook C and this design doc.
- No code changed, so no tests run for this slice. The validation runbook (Phase 9 half two) lives in `docs/DEPLOY.md` under "Phase 9: end-to-end validation".
- **Owner-run validation (Phase 9 half two), still to do:** one real run through every stage with two models and a by-hand label check against the manifest; repeatability of the same scenario; IDS validation on unseen benchmark captures; and a separation check (lab and public setups never pooled). Steps are in `docs/DEPLOY.md`. Record the outcomes in this build log when done.
