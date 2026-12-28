# AgentMeter: System Overview

This document describes the AgentMeter system as it stands in December 2026: what it is, how it is built, how data flows through it, and where the work currently stands. It describes the system only and makes no proposals.

---

## 1. What AgentMeter is

AgentMeter is a final year project. It is an open-source tool that **benchmarks the resource efficiency of open-source large language models (LLMs) on a Security Operations Centre (SOC) triage task**.

The question it answers: *which open LLM performs a network-alert triage task most efficiently (time, GPU memory, tokens, energy, cost) when compared fairly on the same hardware and the same data?*

Key positioning:

- **AgentMeter measures LLM efficiency. It is not a threat detector.** The triage pipeline is the *test subject*.
- The contribution is:
  1. the **measurement harness** (controlled, repeatable, sequential execution);
  2. **per-agent instrumentation** (wall time, time to first token, peak VRAM, tokens);
  3. the **comparison methodology** (same data, same setup, statistical testing, a weighted composite score).
- Accuracy and triage quality are reported as context next to the efficiency results. They never change the efficiency ranking.

Live site: `agentmeter.win`. Code: one Git repository with Python (backend, analysis), TypeScript (control plane) and plain JavaScript and HTML (front end).

---

## 2. The domain: what is being triaged

> **New data source.** On the live site the data for new runs now comes from a controlled attack lab the owner runs, not from public datasets. The lab, its classes and the full lab path are described in section 4. This section describes the public-dataset format, which the lab reuses (the same flow features) and which the code still accepts for local use without a control plane.

- **Input:** network flows, either a CSV in the CIC-IDS2017 feature format or a raw packet capture (`.pcap` / `.pcapng`) that is converted into flows.
- **Dataset used in the public study:** the corrected CIC-IDS2017 (Engelen et al., 2021). Its `<attack> - Attempted` flows are excluded.
- **Classes (public study):** Brute Force, Volumetric DDoS, Port Scanning, DoS Hulk, Benign. An optional sixth class, "Other Attack", can be enabled per upload.
- **Triage policy (fixed table in the config, not decided by the model):**
  - Brute Force, Volumetric DDoS, DoS Hulk → Escalate
  - Port Scanning → Investigate
  - Benign → Dismiss
- **Severity:** each class maps to a Snort/Suricata classtype, and its default priority gives High, Medium or Low.
- **MITRE ATT&CK:** each class maps to a technique, for example Brute Force → T1110.

---

## 3. End-to-end flow

```
User (browser, agentmeter.win)
   │
   │ 1. Upload a CSV or PCAP (or import from a link)
   ▼
Control plane (Supabase Edge Function + Postgres + Storage)
   │  stores the upload, creates a preparation job
   ▼
Data preparation service (cloudprep/app.py, on the GPU machine)
   │  pulls the job, converts PCAP → flows (CICFlowMeter port, 78 features),
   │  runs the IDS on every flow, selects up to N flagged flows (rule engine),
   │  uploads the prepared set back to Storage
   ▼
User picks the models (1 to 4) and the setup → "Start"
   │
   ▼
Control plane issues a signed run token → GPU server (scripts/serve.py, Flask)
   │  job enters a FIFO queue (one job at a time on the GPU)
   ▼
Benchmark session on the GPU
   │  for each model, sequentially, in its own subprocess:
   │     load the model (4-bit NF4 by default) → run every flow through the agents
   │     → record per-agent metrics → exit the process (GPU memory released)
   │  scoring: accuracy, SAW composite, statistics, head-to-head comparison
   │  explainer: a separate LLM writes plain-language explanations from the results
   │  PDF report built
   ▼
Results uploaded to the control plane (summary, full results, files, PDF)
   │
   ├──► Website: session page, comparisons, leaderboard, trends, cost planner
   └──► Telegram notification to the owner (if enabled)
```

### 3.1 The IDS gate

```
flows ──► IDS (Random Forest, CPU) ──► score ≥ threshold ? ──► yes: alert ──► LLM agents
                                                    └──► no: dismissed, no LLM call
```

- A binary Random Forest (attack vs benign) trained on the CICFlowMeter features (`scripts/train_ids.py`, code in `agentmeter/ids/`).
- Only flagged flows reach the LLM agents, so the LLM's job is **alert triage**.
- It is always on for benchmarks started from the website. The IDS model file is stored through the admin page and downloaded by the GPU machine.
- Reported per session:
  - **IDS:** recall, precision, false-positive rate and per-class recall.
  - **LLM triage:** false alarms dismissed, real attacks dismissed and the analyst queue.
  - **End to end:** attacks missed, plus time, cost and energy per 1,000 incoming flows.
  - **Threshold curve:** the same figures at every threshold at or above the session's.

### 3.2 The agent pipeline (the test subject)

A minimal linear chain built with LangGraph (`agentmeter/pipeline/`):

```
Perceive → Reason → Decide (class) → Act (verdict: class, MITRE technique, justification)
```

- The standard pipeline has 4 agents. Pipelines of 1, 2, 3, 4, 6, 8 or 10 agents are available for the "Size & agents" tests.
- The model sees only the flow features. The label and flow id are hidden (data isolation).
- No retries, no self-correction loops and no parallelism, by design, so the resource readings stay clean.

### 3.3 Instrumentation (what is measured)

Recorded per agent and per flow (`agentmeter/pipeline/instrument.py`, `agentmeter/session/power.py`):

- wall time, time to first token, end-to-end latency (mean, median, p95, p99);
- peak VRAM (PyTorch allocator in the worker) and GPU memory via NVML;
- input and output tokens per flow;
- energy (Wh per flow, also net of idle power) and cost per 1,000 flows, from the GPU's hourly price;
- throughput (flows per second);
- share of valid, parseable answers;
- hand-off overhead between agents.

### 3.4 Isolation and integrity rules

- **Sequential only:** models never run in parallel.
- **One model per subprocess:** the process exits after each model, so the next model starts from a clean GPU. A start-up VRAM guard checks this.
- **Resumable:** a killed run resumes, skipping finished (model, flow) pairs. Each flow's results are written in one transaction.
- **Refuses to resume** if the config fingerprint or the hardware changed.
- **GPU lock:** data preparation never runs while a benchmark runs.
- **GPU health check:** between models, the server records any other process holding GPU memory and flags the run if one is found.

---

## 4. Your own capture (the data source for new runs)

New benchmarks run on traffic the user captures from staged attacks they run by hand, not on public datasets. It shows the whole chain in one system: generate attack traffic, capture it, label it from known ground truth, detect it (ML IDS plus Suricata), triage it with the LLM agents, measure the efficiency. AgentMeter is still an LLM resource-efficiency benchmark, not a threat detector. The measurement harness, sequential execution, instrumentation, SAW scoring, statistics, fairness rules and model catalogue are unchanged. The capture only changes where the data comes from and adds the labels and context the agents triage.

Design: `docs/superpowers/specs/2026-12-20-manual-capture-upload-design.md`. Procedure: `docs/LAB_MANUAL.md`. (An earlier version ran a Docker lab on the owner's laptop from the website, `docs/superpowers/specs/2026-12-07-live-lab-design.md`; it was replaced by this manual flow.)

### 4.1 What the user produces

A small isolated lab of two or three VMs: a Kali attacker, a victim running the target services with `tcpdump` and Suricata, and optionally a benign-traffic machine. The user runs the attacks themselves and keeps an attack log (a `run_attack` helper writes one line per attack with its start and end time). Three files are uploaded:

| File | Made by | Role |
|---|---|---|
| `capture.pcap` | tcpdump on the victim | every packet; flows are extracted from it |
| `manifest.json` | `scripts/make_manifest.py`, from the attack log | the ground truth: class, machines and time window of each attack (with its MITRE ATT&CK technique), and the benign window |
| `eve.json` (optional) | Suricata on the victim | alerts: the second detector of the gate, and a baseline |

### 4.2 The classes

Six classes (`configs/lab.yaml`, `agentmeter/ingest/lab.py`), each attack class with its MITRE ATT&CK technique: Benign, Port Scan (T1046), Brute Force (T1110.001), HTTP Flood (T1499.002), Slow DoS (T1499.002), Web Attack (T1190).

### 4.3 How a capture flows end to end

```
The user's lab: staged attacks from Kali, tcpdump + Suricata on the victim, the attack log
   ▼  scripts/make_manifest.py: attack log → manifest.json (UTC, ATT&CK, checked against the capture)
AgentMeter website, New Benchmark › Your capture: capture.pcap + manifest.json (+ eve.json)
   the manifest is previewed and checked in the browser, then the files go to single-use Storage URLs
   ▼
Control plane: a preparation job (source_kind 'lab') on the usual waiting list
   ▼
GPU (Vast): data preparation (cloudprep/app.py)
   flows (78 features) + labels from the manifest + Suricata alerts
   → hybrid IDS gate → selected flows → prepared set (frozen, hashed)
   ▼
The user picks the models → benchmark on the GPU (unchanged) → results, PDF, Telegram
```

Every model measurement happens on the GPU, on a frozen prepared set, and preparation never overlaps a benchmark (the GPU lock). The website and the GPU machine never generate attack traffic.

### 4.4 Labelling, the gate and what the agents see

- **Labels** come from the manifest made from the user's attack log (which machines, which class, which time window), never from a detector. Flows that fall outside a clean window are excluded and counted.
- **Hybrid IDS gate (two detectors):** a flow reaches the agents if the Random Forest on the flow features flags it **or** Suricata raised an alert for it. The prepared set records, per detector (Random Forest, Suricata, and the combined gate), recall, precision and false-positive rate against the manifest labels. These measure the detectors, not the models AgentMeter ranks.
- **What the agents see (the lab-v1 input format):** flow statistics plus, for web flows, the Nginx request details (method, path, query length, status, bytes, request count) and the Suricata alert category and severity. They never see a host, IP, port, signature id or signature text, a scenario name or a label file. The report and the session Data tab show, per flow, exactly this.
- **Prompt version `triage-4` (lab sessions, from 29 December 2026):** the agents get a short alert summary with units instead of the 78 raw features, the number of related alerts between the same two machines within 60 seconds (all, same server port, different server ports) (`alert_summary` in `configs/lab.yaml`). No version of the prompts describes the attacks, gives examples or hints at a label. The counts come from addresses, ports and times only, never from labels. The design used the training captures and bench-03/04, not the test captures bench-01/02/05. Results of `triage-3` and `triage-4` are never pooled. The public-data study keeps `triage-3`.
- **IDS training is kept separate:** the Random Forest is trained on captures whose manifest says `--purpose training`, never on the benchmark captures it is then measured against.

### 4.5 Separation from public-data runs

Lab runs are never pooled or ranked with earlier public-data runs. The separation is structural: the settings fingerprint carries `input_format: "lab-v1"`, so a lab setup and a public setup never share a setup identity (section 5) and are never compared. On top of that, the leaderboard, compare and trends views label such a setup with an "Own capture" chip and the class scheme (`lab-6`), and the setup panel notes that it is never pooled with public-dataset runs. Old public-data results are kept for now; the owner removes them later.

---

## 5. Scoring and comparison methodology

- **SAW (Simple Additive Weighting) composite.** Default weights: accuracy 0.40, latency 0.25, VRAM 0.20, tokens 0.15. Presets re-rank in the browser only and never change a stored score. Targets are placeholders until calibrated from real runs (`scripts/calibrate_targets.py`), and the reports say so.
- **Sensitivity analysis** of the ranking to the weights.
- **Statistics:** Kruskal-Wallis with Dunn post-hoc tests. Head-to-head A vs B comparison with tie thresholds and significance.
- **Verdict:** "more efficient" model per session (measured), with a plain-language explanation.
- **Balanced score (the main result):** 2 × efficiency × correctness ÷ (efficiency + correctness), both out of 100. Efficiency is the SAW efficiency score, correctness is macro-F1. Chosen on 28 December 2026 after the first lab benchmarks were seen, and fixed for the next ones. Sessions without labels show efficiency only.
- **Triage gate (safety check):** a model is recommended for triage only if missed attacks ≤ 15%, false escalations ≤ 30% and valid answers ≥ 95% (from SIR-Bench, plus this study's own valid-answer floor). The gate never changes the efficiency score or the ranking.
- **Setup identity (fairness):** each session records:
  - a hash of the prepared data set (the same flows);
  - the GPU label;
  - a settings fingerprint (precision, pipeline, generation settings).

  Only sessions with the same identity are compared or pooled. Others are listed with the reason they were left out ("different GPU", "different flows", "different settings").
- **Repeatability:** the site shows which results have been repeated and flags a new run whose result moves beyond the usual spread of earlier runs on the same setup (optionally as a Telegram alert).
- **Provenance:** one locked, validated study (`configs/run_full_l4.yaml`, 5 models, 300 balanced flows) is kept separate from user sessions, which are always marked as not validated.

### 5.1 "Size & agents" tests

One prepared upload can be benchmarked over a grid of:

- **precision:** 4-bit (bitsandbytes NF4, double quantization, fp16 compute; the standard), 8-bit (LLM.int8) or 16-bit (fp16, no quantization);
- **number of agents:** 1, 2, 3, 4, 6, 8 or 10.

Each combination is its own session (up to 12 per test) on the same flows, IDS threshold and GPU. The combinations are never pooled with each other. Models that won't fit the GPU's memory at a precision are excluded beforehand, using a memory estimate per billion parameters.

---

## 6. The explainer

- A separate open LLM writes the plain-language explanations of each session's results: summary sections, "why each model" paragraphs, reading paragraphs for the PDF, and patterns in wrong answers.
- Config: `configs/explainer.yaml`. Models are tried in order, depending on free GPU memory:
  1. Apertus-8B on vLLM;
  2. Apertus-8B on transformers;
  3. gpt-oss-20b (only on GPUs with at least 40 GB).
- It runs after every measured model has released the GPU, in its own process. It is never benchmarked or scored.
- Its output is checked: answer patterns are kept only when the quoted text is found in the real answers. Parts that fail keep a standard one-line text.

---

## 7. System architecture

```
┌──────────────────────────┐        HTTPS         ┌───────────────────────────────────┐
│  Front end (static)      │ ───────────────────► │  Control plane                    │
│  Cloudflare Pages        │                      │  Supabase Edge Function (Deno/TS) │
│  agentmeter.win          │ ◄─────────────────── │  Postgres DB + Storage            │
│  HTML + vanilla JS       │                      │  auth, sessions, uploads, results │
└──────────┬───────────────┘                      │  Telegram bot, audit log          │
           │ run token (signed)                   └──────────────┬────────────────────┘
           │                                                     │ HMAC-signed calls
           ▼                                                     ▼  (both directions)
┌─────────────────────────────────────────────────────────────────────────────────────┐
│  GPU machine (rented on Vast.ai, RTX 3090 24 GB in current runs)                     │
│  reached at gpu.agentmeter.win through a Cloudflare tunnel                           │
│                                                                                      │
│  scripts/serve.py (Flask)          cloudprep/app.py              model workers       │
│  job queue, sessions, scoring,     data preparation + IDS        one subprocess per  │
│  PDF reports, explainer launch     (pulls jobs from the          model (Hugging Face │
│                                     control plane)                transformers)      │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

### 7.1 Front end (`web/`)

- Static site on Cloudflare Pages. No framework: plain JavaScript modules in `web/js/` and a Three.js scene on the login page.
- Content Security Policy headers are generated by `scripts/csp_headers.py` into `web/_headers`.
- **Main views:**
  - **Home:** overview and search.
  - **New Benchmark:** upload or import from a link, preparation progress, then pick models, precision and agents.
  - **Sessions:** list, plus the session page with metrics, per-agent breakdown, verdict, explanation, PDF download and comparisons.
  - **Queue:** the running session and the waiting ones, in order.
  - **GPU details:** the GPU server's status, hardware and queue.
  - **Leaderboard:** models ranked within a labelled setup.
  - **Trends / Consistency:** repeat runs and spread.
  - **Cost planner:** cost projection from measured runs on the same data.
  - **Settings:** default flow count, timezone, Telegram connection, notification and alert options.
  - **Admin:** users, IDS model, audit (admin role only).
  - **Help.**
- `web/insights.js`, `web/saw.js` and `web/report.js` hold the in-browser analysis (SAW re-ranking, setup grouping, model short names, plain-language text). They are parity-tested against the Python side.
- `web/analysis.html` is the read-only page for the validated study baseline.

### 7.2 Control plane (`supabase/functions/agentmeter/`)

- One Supabase Edge Function (TypeScript on Deno) with modules for:
  - **auth:** username and password with a pepper and iterated hashing, access and refresh tokens, roles `admin` and `user`, forced password change;
  - **sessions, runs and uploads:** preparation jobs, data sets, results and file storage. Small results are kept in the database row, large ones in Storage;
  - **backend and status:** receives job events from the GPU server (Queued, Running, Done, Failed, Interrupted, Stopped);
  - **notifications:** Telegram messages and test messages, connecting a chat through a one-time Start link;
  - **trends:** repeatability checks and drift alerts;
  - **settings, the IDS model, audit and analytics.**
- The Postgres database holds users, sessions (summary JSON, results, files, status, owner), preparation jobs, settings, run grants and the audit log.
- **Security:**
  - calls between the control plane and the GPU machine are HMAC-signed with a timestamp;
  - the browser gets single-use run tokens for the GPU server;
  - secrets (bot token, backend secret) stay server-side only.
- Tests: `controlplane/test/` (vitest, 108 tests, real routes on an in-memory Postgres).

### 7.3 GPU backend (`scripts/serve.py`, `agentmeter/server/`)

- A Flask server with:
  - a persistent job manager (single-job lock, FIFO queue, a restart marks running jobs as interrupted, resume);
  - run-token checks, a CORS allow-list and rate limits;
  - registration and heartbeat with the control plane;
  - uploading results and files when a session finishes.
- Model backend: Hugging Face transformers in-process (Mode A), 4-bit NF4 by default. There is a mock provider for development and tests on a CPU.
- **Vast.ai automation:**
  - an instance template;
  - an on-start script that installs everything, downloads the IDS model and starts the server, the preparation service and the tunnel;
  - a restart script that keeps the tunnel;
  - an optional auto-destroy after an idle timeout.
- PDF reports:
  - **full layout:** WeasyPrint (`agentmeter/session/report_html.py`);
  - **plain fallback:** ReportLab (`agentmeter/session/pdf_report.py`).

  `scripts/rebuild_pdfs.py` rebuilds stored PDFs when the layout changes.
- Tests: `tests/` (pytest, CPU only, about 80 test files).

### 7.4 Python package layout (`agentmeter/`)

| Package | Role |
|---|---|
| `config.py` | YAML config loader |
| `data/` | dataset loading, label isolation, prompt building, balanced study set |
| `ingest/` | CSV schema check, PCAP validation, flow extraction (78 features), rule-based flow selection |
| `ids/` | Random Forest IDS: model, session stage, analysis |
| `pipeline/` | the agent chain, agent definitions, custom pipelines, instrumentation |
| `providers/` | model back ends (mock, Hugging Face, vLLM) |
| `run/` | sequential runner, per-model worker subprocess, pilot, VRAM measurement |
| `analysis/` | accuracy, SAW, sensitivity, statistics, per-class and advanced analysis |
| `session/` | benchmark sessions, scoring, head-to-head comparison, Size & agents tests, explainer, power and energy, PDF reports |
| `server/` | Flask API, jobs, access control, control-plane client, runtime facts, model store |
| `db/` | SQLite storage for runs and app metadata |
| `util/` | environment checks, tokens, Vast.ai shutdown |

### 7.5 Model catalogue

- **Standard study models:**
  - Mistral-7B-Instruct-v0.3
  - Meta-Llama-3-8B-Instruct
  - Qwen2.5-7B-Instruct
  - Phi-3-mini-4k-instruct
  - Gemma-2-9B-it
- **Further catalogue** (`configs/model_catalog.yaml`): includes Qwen2.5 1.5B, 3B and 14B, Phi-3.5-mini, Phi-4-mini, Llama-3.2-3B, Gemma-2-2B, Mistral-Nemo, SmolLM2, Granite 3.1, Falcon3, OLMo-2, Yi-1.5, Aya Expanse, OLMoE and Falcon3-Mamba.
- Users can choose 1 to 4 models per session. Models are downloaded and verified (a test load plus one short generation, in a child process) before use.

---

## 8. Outputs

- **Session page:**
  - verdict;
  - metrics per model;
  - per-agent cost breakdown;
  - latency distribution;
  - memory;
  - energy and cost;
  - accuracy and confusion (when labels exist);
  - IDS figures;
  - triage gate result;
  - GPU health;
  - plain-language explanation;
  - comparison with earlier runs on the same setup.
- **PDF report** of about 14 to 16 pages, with the same content laid out for print.
- **Telegram notification** when a session finishes, fails or is stopped. It contains:
  - a status icon;
  - the models;
  - the more efficient model;
  - time per flow and GPU memory per model;
  - the data and setup;
  - a link to the results.

  Also sent when an upload is prepared or fails, and as drift alerts.
- **Leaderboard, Trends and Cost planner** built from stored session summaries.

---

## 9. Current progress (December 2026)

### 9.1 Complete

- **Core study harness (phases 0 to 8):**
  - data loading and isolation;
  - the 4-agent pipeline;
  - instrumentation;
  - Hugging Face provider;
  - pilot;
  - full sequential runner with SQLite persistence and resume;
  - accuracy, SAW, sensitivity and statistics.
- **Reports, dashboard, compare app, CRUD for sessions, presets, notes and tags, per-class and advanced analysis** (later phases).
- **Service pivot:**
  - web upload of CSV and PCAP;
  - PCAP-to-flow extraction;
  - rule-based selection;
  - IDS gate;
  - benchmark sessions for 1 to 4 models;
  - job queue;
  - control plane with accounts.
- **Size & agents tests:** precision × number of agents.
- **Explainer** with output checks.
- **Full PDF report** with a fallback, plus the rebuild tool.
- **Repeatability and drift alerts, Leaderboard by labelled setup, Cost planner** (standard runs on the same data).
- **Queue page, Queued status, Telegram notifications** (redesigned layout).
- **Self-setting-up GPU machine** on Vast.ai with a stable tunnel address.
- **Own capture upload (replaces the Live Lab run):** staged attacks the user runs by hand in a two-VM lab (`docs/LAB_MANUAL.md`), `scripts/make_manifest.py` turning the attack log into the ground-truth manifest with MITRE ATT&CK tags, and New Benchmark › Your capture with an in-browser manifest preview and checks. The lab labelling, the hybrid gate, the lab-v1 input format, the data-provenance block, the per-detector figures and the separation from public-data runs are kept. See section 4.

### 9.2 Recently fixed and verified

- A crash in the full PDF layout when the GPU health data listed other processes. Affected sessions had the plain fallback PDF. All 12 stored PDFs were rebuilt with the full layout.
- The control plane's backend results route did not read results stored in the database row, so the PDF rebuild returned "no results" for every session. Fixed and deployed.
- The GPU server opened a CUDA context in its own long-lived process (about 250 MB). That came from reading GPU facts through PyTorch, and from the explainer's free-memory check. Later runs were then flagged as "other programs were using the GPU". Both now read through NVML or nvidia-smi. Verified empty on a fresh start. One more benchmark run with an explanation will confirm it end to end.
- The upload form's flow-count box could keep a number from an earlier visit (browser form restore), which produced different-sized prepared sets from the same file. The box now always starts from the saved default.

### 9.3 Known open items

- One older session's written summary names a different model as most efficient than its measured verdict. It needs the explanation to be generated again on the GPU.
- Three older sessions keep a stored "other programs on the GPU" flag from before the fix.
- SAW targets are still placeholders until calibrated from real runs.
- Current results come from one GPU type (RTX 3090, 24 GB), 7B-class models at 4-bit in most runs, and small flow counts (5 to 20 alerts per session) in recent sessions.

### 9.4 Testing

- Python: pytest suite (CPU only, mock provider), including the lab phases (`tests/test_lab_phase5` to `test_lab_phase8`, `test_lab_ingest`) and `test_make_manifest`, all passing.
- Control plane: vitest suite, all passing (the capture upload included).
- Front end: end-to-end flow tests against a local mock server (`tests/e2e/`), plus CSP header checks.

---

## 10. Design constraints (fixed)

- Minimal linear pipeline: no governance, correlation, retry or self-correction loops.
- Sequential execution only.
- Models run in-process on the GPU (Mode A) so memory can be measured. No hosted inference endpoints.
- All settings live in config files. Nothing is hard-coded.
- If a GPU is required and not available, the run stops (no silent CPU fallback).
- Fair comparison only: the same data hash, GPU and settings fingerprint.
- The triage priority comes from the policy table, never from the model.
