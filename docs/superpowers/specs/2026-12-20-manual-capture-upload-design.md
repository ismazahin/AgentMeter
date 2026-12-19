# Manual capture upload (replaces the live lab run)

Date: 2026-12-20. Status: proposed, awaiting the owner's approval.

## Intent and why

AgentMeter compares LLMs on SOC triage (accuracy and efficiency). The attacks only exist to produce
benchmark data that is credibly the owner's own: generated in their own setup and labelled from what
they actually ran, not taken from a public dataset. The owner (and any other user) runs staged attacks
by hand in a two-VM lab (Kali attacker, a monitored victim) and uploads the result. The automated
live lab on the owner's laptop is no longer wanted and is removed.

Accuracy must stay. It needs ground truth, and ground truth comes from the attacker's own record of
what ran, from where, against what and when. It never comes from a detector.

## Goals

- One upload step with three files: `capture.pcap` (required), `manifest.json` (required),
  `eve.json` (optional).
- A runbook so anyone can produce those files by hand.
- A local script that turns a hand-kept attack log into `manifest.json`, tagged with MITRE ATT&CK.
- A manifest preview on the page so mistakes show before upload.
- ATT&CK techniques visible in the app next to each class.
- The live lab run removed from the product.

## Non-goals

- No move to alert-based triage. The unit stays the flow (CICFlowMeter features).
- No change to how flows are labelled, gated or benchmarked.
- No web-server log upload (`nginx_access.json`) in the page.

## Anti-goals

- Labels taken from Suricata or any detector.
- An upload step that needs JSON written by hand.

## Constraints

- On-screen wording: no em dashes, no semicolons, no word "experiment", no role labels, plain language.
- After editing inline scripts or styles in `web/*.html`, run `python3 scripts/csp_headers.py`.
- Push only to `claude/cool-ride-mitmzl`. Do not commit `.claude/`, `docs/design/mockups/`, `live-out/`.
- Applied database migrations are history and are not edited or deleted.

## Approaches considered

1. **PCAP plus a form on the page** where the user types each attack. One file, but typed times and
   more page work.
2. **Three files, manifest built by a local script (chosen).** Reuses the capture-bundle upload already
   built (commit 4b2ef83). The script removes hand-written JSON. Fits the industry shape: full packet
   capture, a red-team execution log, and the IDS output.
3. **`eve.json` only, alert-based triage.** Most industry-like input, but it rebuilds the system around
   alerts and pulls it into threat detection, and labels would have no honest source. Rejected.

The owner picked approach 2 and approved removing the lab run entirely (not hiding it).

## Design

### 1. The user flow

1. Set up two VMs (runbook). Victim runs SSH and a web server, `tcpdump`, and optionally Suricata.
   Clocks synced.
2. Start `tcpdump` (and Suricata) on the victim. Run benign traffic for the whole session.
3. Run each attack from Kali, one at a time with gaps, writing one line per attack in an attack log.
4. Stop the capture. Copy `capture.pcap` (and `eve.json`) off the victim.
5. `python scripts/make_manifest.py attack_log.txt --pcap capture.pcap -o manifest.json`
6. New benchmark, step 1 "Your capture": choose the files, check the manifest preview, upload.
7. From here the existing flow: Preparing, Your data, Models and settings, Run.

### 2. Attack log and `scripts/make_manifest.py`

Attack log: plain text, one line per window, comma separated, `#` comments and blank lines allowed:

```
# class, from, to, start, end   (local time of the attacker machine)
Benign,      192.168.56.30, 192.168.56.20, 2026-12-20 12:55:00, 2026-12-20 13:30:00
Port Scan,   192.168.56.10, 192.168.56.20, 2026-12-20 13:00:00, 2026-12-20 13:02:00
```

`to` may list several victims separated by `;`.

The script:
- Parses and validates each line: class must be one of the six (`Benign`, `Port Scan`, `Brute Force`,
  `HTTP Flood`, `Slow DoS`, `Web Attack`, case-insensitive, written back in canonical form), IPs valid,
  start before end.
- Converts times to UTC. Local timezone by default, `--tz` to name one (e.g. `Asia/Kuala_Lumpur`),
  or times already ending in `Z` are taken as UTC.
- Adds `technique` to each attack window from the fixed map below. Benign gets none.
- Fills `hosts.attacker` from the single source IP of the attack windows (error if attack windows use
  more than one source, unless `--attacker` is given). `hosts.nginx` is not written.
- `--purpose benchmark|training` (default `benchmark`), `--run-id` (default `vm-run-<UTC timestamp>`).
- With `--pcap`, reads the first and last packet time (classic pcap and pcapng) and warns about any
  window that is not inside the capture. Warns about overlapping windows between the same host pair.
  Warnings do not stop it. `--strict` turns them into errors.
- Writes `manifest.json` in the exact shape `ingest/lab.py` reads (`windows_from_manifest`).
- Standard library only, so it runs on the owner's laptop or the Kali VM without installs.
- Unit tests in `tests/test_make_manifest.py`.

ATT&CK map (shared by the script and the page):

| Class | Technique |
|---|---|
| Port Scan | T1046 Network Service Discovery |
| Brute Force | T1110.001 Password Guessing |
| HTTP Flood | T1499.002 Service Exhaustion Flood |
| Slow DoS | T1499.002 Service Exhaustion Flood |
| Web Attack | T1190 Exploit Public-Facing Application |

Manifest window shape: `{"scenario", "class", "technique": {"id", "name"}, "src", "dst": [..],
"start", "end"}`. `ingest/lab.py` ignores `technique`, so the backend is unchanged by it.

### 3. Runbook, `docs/LAB_MANUAL.md`

Two-VM setup on a host-only network, clock sync, starting and stopping `tcpdump` and Suricata, a
benign traffic loop, one example Kali command per class (nmap, hydra, an HTTP flooder, slowloris,
sqlmap), keeping the attack log, copying the files, running the script, uploading. Includes the
safety note: only attack machines you own, on an isolated network. Training captures
(`--purpose training`) are kept separate from benchmark captures.

### 4. New benchmark page, step 1 "Your capture"

Matches the mockup `docs/design/mockups/new-benchmark-capture-upload.html` (not committed), without
the web-server log link.

- Stepper step 1 label: "Your capture". Steps 2 to 5 unchanged.
- Card "Upload your capture": short intro, link "How to make these files: Lab manual" (to the
  runbook on GitHub or the docs site), three file slots: `capture.pcap` (Required), `manifest.json`
  (Required), `eve.json` (Optional). Each shows what it is for and, once chosen, a one-line summary.
- Card "What your manifest says", shown once a manifest is chosen. Read in the browser, nothing
  uploaded. Table: Class, ATT&CK technique, From, To, Start, End (shown in the browser's local time).
  Checks shown as chips: attack classes found, no windows overlap, and every window inside the
  capture when the capture's times can be read in the browser (classic pcap and pcapng). A failed
  check is a warning, not a block, because the GPU drops unmatched flows anyway. A manifest that does
  not parse, or has no usable windows, blocks the upload with a plain message.
- "Most alerts to prepare" and "Upload and prepare", then "Your uploads" as today.
- The upload uses the existing endpoints `POST /api/prep/capture` and `/start`.

### 5. ATT&CK shown in the app

A fixed class-to-technique map in the frontend. Shown as "Brute Force · T1110.001" in the Your data
class mix and in per-class results. No backend change.

### 6. Removal of the live lab run

Remove:
- Page: the lab run markup in `web/app.html` (`#wiz-lab` lab card, active run card, recent runs) and
  the lab run code in `web/js/wizard.js` (status polling, form, watch, stop). The capture upload card
  becomes the step 1 content with a control plane.
- `web/js/compare.js`: the lab runs in the queue listing (`/api/lab/mine`).
- Control plane: in `lab.ts` everything for lab runs and the lab agent (user routes, agent routes,
  allow-list), their routes in `app.ts`, `labMessage` in `notify.ts`, `LAB_SECRET` in `util.ts`,
  `createLabPrepJob` in `prep.ts` (only the lab run used it). (There is no admin page control for the
  allow-list; its only trace is the lab run's own "not on the allow-list" message, removed with it.)
- `nginx_access.json` from the capture upload (`CAPTURE_OPTIONAL` keeps `eve.json` only).
- `lab/` (Docker lab, agent, runner, labctl, scenarios, images, nginx config, out).
- Tests for removed parts: `tests/test_lab_agent.py`, `tests/test_lab_runner.py`, the lab-run parts of
  `tests/test_lab_phase5..8.py` and `tests/test_lab_files.py`, `controlplane/test/lab.test.ts`,
  `tests/e2e/lab_flow.js`, `tests/e2e/lab_stack.sh`.
- Docs that describe the lab run (`docs/DEPLOY.md` lab sections, lab README), replaced by pointers to
  `docs/LAB_MANUAL.md`.

Keep:
- The lab-prepare path: `agentmeter/ingest/lab.py`, `process_lab`, `prepare_lab`, the GPU worker's
  `kind: lab`, `source_kind 'lab'` prep jobs, `PREP_LAB_FILES`.
- The six-class scheme, the hybrid IDS gate, per-detector figures, `labDataCards`, the labelled
  setup markers in the leaderboard and trends, `scripts/train_ids.py --lab`.
- `tests/test_lab_ingest.py` and every test of the kept parts.
- The `lab_jobs` table and its migration (unused from now on). Dropping it is a separate decision.

### 7. Wording of the kept lab-set screens

Screens kept for labelled capture sets still describe the laptop lab. Update them for uploaded
captures, keeping old sessions readable:
- `web/js/analysis.js` Data tab provenance (`labDataCards`): replace "The live lab on the owner's
  laptop captured this traffic" with wording that the uploader captured it in their own lab and the
  labels come from their attack log. Show the "Laptop CPU during capture" row only when the value
  exists (old laptop-lab sessions). Rename the "Lab run" row to "Capture".
- `web/js/analysis.js` and `web/js/compare.js` setup chip and notice: "Captured by the live attack lab"
  becomes "Own capture" wording. The internal markers (`lab-v1`, `lab-6`, `lb-lab`) stay, so old and
  new labelled captures group the same way and are never pooled with public-dataset runs.

## Left to the builder

- Exact file split of `tests/test_lab_phase5..8.py` between kept and removed behaviour.
- Wording of on-screen text within the constraints above.
- Where the "Lab manual" link points (repo file or docs site page).
- pcapng time reading details in the browser and the script.

## Calls made by Claude (owner to check)

- Leave the `lab_jobs` table in place rather than drop it.
- Remove `createLabPrepJob` and `LAB_SECRET`, since nothing else uses them.
- Manifest check failures warn rather than block, except an unreadable or empty manifest.
- Times in the preview shown in the browser's local time.
- `make_manifest.py` uses the standard library only.
- Labelled captures are called "Own capture" on screen. Internal markers stay, so old laptop-lab
  sessions and new uploads group together.
- The "Laptop CPU during capture" row shows only for old sessions that have the value.
