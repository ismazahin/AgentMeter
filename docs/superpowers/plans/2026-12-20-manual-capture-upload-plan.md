# Manual capture upload (replaces the live lab run) — plan

Design: `docs/superpowers/specs/2026-12-20-manual-capture-upload-design.md` (approved 2026-12-20).
Branch `claude/cool-ride-mitmzl`; one commit per task; suites green after each (the known flaky
`test_cloudprep.py::test_it_never_prepares_while_a_benchmark_holds_the_machine` fails on the clean
tree too and is not counted). Push only on request. Never commit `.claude/`, `docs/design/mockups/`,
`live-out/`.

Checks used throughout:
- Python: `.venv/Scripts/python.exe -m pytest -q` (targeted files per task, the full suite at the end).
- Control plane: `cd controlplane && npm run typecheck && npm test`.
- Web: `node --check` on every edited `web/js/*.js`; `python3 scripts/csp_headers.py` if an inline
  script or style in `web/*.html` changed.

## A. `scripts/make_manifest.py` (standard library only)
1. Attack log parser: comma separated `class, from, to, start, end`, `#` comments and blank lines,
   `to` split on `;`. Class matched case-insensitively to the six lab classes and written canonical.
   IPv4 checked with `ipaddress`. Clear errors with the line number.
2. Times: `YYYY-MM-DD HH:MM[:SS]` in the local zone, `--tz <IANA name>` (`zoneinfo`), or a trailing
   `Z` as UTC. Written as `...Z`. start < end.
3. ATT&CK map (one module-level dict, the design's table); `technique: {id, name}` on attack windows.
4. `hosts.attacker` from the attack windows' single source, `--attacker` to override, error on several.
   `--purpose benchmark|training`, `--run-id` (default `vm-run-<UTC yyyymmdd-HHMMSS>`), `-o` output.
5. `--pcap`: first and last packet time for classic pcap (both byte orders, micro and nano
   magic) and pcapng (SHB byte order, IDB `if_tsresol`, EPB timestamps). Warn on windows outside the
   capture and on overlapping windows for the same host pair. `--strict` makes warnings errors.
6. Output matches `agentmeter.ingest.lab.windows_from_manifest`.
7. `tests/test_make_manifest.py`: parsing and errors, timezone conversion, ATT&CK tags, attacker
   inference, pcap and pcapng time reading on tiny generated files, warnings and `--strict`, and a
   round trip: the written manifest loads through `windows_from_manifest` and labels flows with
   `label_flows`.

## B. Runbook `docs/LAB_MANUAL.md`
Two VMs on a host-only network, clock sync, victim services, `tcpdump` and Suricata start and stop,
a benign traffic loop, one example Kali command per class, keeping the attack log, copying files,
`make_manifest.py`, uploading. Safety note (own machines, isolated network). Training vs benchmark
captures. ATT&CK table.

## C. Control plane: remove the lab run, trim the capture upload
1. `lab.ts`: delete the file (lab runs, agent routes, allow-list, `labService`). Remove its routes
   and import from `app.ts`, `labMessage` from `notify.ts`, `LAB_SECRET` from `util.ts`,
   `createLabPrepJob` from `prep.ts`. Remove anything else that only served them (e.g. lab status in
   `/api/backend` if present).
2. `prep.ts`: `CAPTURE_OPTIONAL = ["eve.json"]`.
3. `controlplane/test/lab.test.ts` deleted, `env.ts` lab bits removed. New `capture.test.ts`:
   create needs both required artifacts and the cloud prep service; sizes capped; optional eve.json;
   nginx_access.json ignored; start refuses until each declared file is stored, then the job waits
   as `source_kind 'lab'` with `lab_keys`; the claimed job body carries only the present artifacts;
   owner-only start and cancel.
4. Add `POST /api/prep/capture` and `/start` to `web/docs/openapi-control-plane.json` if the prep
   routes are documented there; bump `API_VERSION` and `agentmeter/server/apiversion.py` together
   if `tests/test_openapi.py` needs it.

## D. Web: step 1 "Your capture"
1. `web/app.html`: delete the lab run markup (`#wiz-lab` lab card, `#lab-active`, `#lab-mine`).
   Replace the capture card with the mockup layout: three file slots (pcap, manifest, eve), the
   "What your manifest says" card (hidden until a manifest is chosen), most alerts, Upload and
   prepare, error and progress line. Stepper step 1 label "Your capture". No web-server log slot.
2. `web/js/wizard.js`: delete the lab run code (LAB state, status, form, watch, stop, mine).
   `wizData` shows the capture step with a control plane. Keep the upload, PUT and start flow (now
   pcap, manifest, eve only).
3. Manifest preview (browser only): parse JSON, list windows (class, ATT&CK from the shared map,
   from, to, start and end in local time), chips for classes found, overlaps, and inside-capture
   (pcap time read in the browser with the same rules as A.5, from `File.slice` reads). Unreadable
   JSON or no usable windows: message and upload blocked. Other failed checks: warning only.
4. File slot summaries: pcap size and recording span, manifest window and attack counts, eve alert
   count (count lines with `"event_type":"alert"`, streamed with `File.slice`).
5. `web/js/compare.js`: remove the lab runs in the queue listing (`/api/lab/mine`).
6. "How to make these files: Lab manual" links to `docs/LAB_MANUAL.md` on GitHub.

## E. ATT&CK display and "Own capture" wording
1. Shared map `ATTACK_TECHNIQUE` in `web/js/core.js` (loaded first). Class mix on Your data and
   per-class results show "Brute Force · T1110.001" for labelled captures.
2. `web/js/analysis.js` `labDataCards` and the setup chip, `web/js/compare.js` chip and notice:
   "Own capture" wording; "Lab run" row becomes "Capture"; the laptop CPU row only when present.
3. `agentmeter/session/report_html.py` and `pdf_report.py`: same wording in the provenance block and
   note; laptop CPU row only when present.
4. Update any assertion in `tests/test_lab_phase7.py` / `test_lab_phase8.py` that checks the old text.

## F. Remove the Docker lab and its tests and docs
1. Delete `lab/` (agent, runner, labctl, scenarios, compose, images, nginx, out).
2. Delete `tests/test_lab_agent.py`, `tests/test_lab_runner.py`, `tests/test_lab_files.py`,
   `tests/e2e/lab_flow.js`, `tests/e2e/lab_stack.sh` and any runner hook that calls them.
3. `docs/DEPLOY.md` and `docs/AGENTMETER_SYSTEM_OVERVIEW.md`: replace the live lab sections with the
   manual capture flow and a pointer to `docs/LAB_MANUAL.md`; drop `LAB_SECRET`. Fix the
   `lab/runner.py` reference in the `agentmeter/ingest/lab.py` docstring.
4. `rg -n "api/lab|LAB_SECRET|labctl|lab/agent|wiz-lab"` finds nothing outside migrations and history.

## G. Final verification
- Full pytest, control-plane typecheck and tests, `node --check` on all edited JS.
- Browser: serve `web/` locally on 127.0.0.1 and check step 1 renders, the manifest preview and
  checks work with sample files, and no console errors. No calls to the production control plane.
- Report what needs the owner: the three deploys (control plane, GPU worker, frontend) and a first
  real two-VM run.
