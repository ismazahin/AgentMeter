# AgentMeter lab

A small private network in Docker on the owner's laptop. It produces network traffic whose
labels are known, because the lab itself decides what runs, from which host, and when.

This folder is the laptop side of the Live Lab. On the live site a lab run is started from the
website (New Benchmark › Lab run); the lab agent (`agent.py`) beside this lab polls the control
plane, claims the run, captures it with the runner below, and uploads the four artifacts for the
GPU to prepare and benchmark. The commands here (`labctl.py`) drive and check the lab directly,
without the website, for development and for collecting IDS training captures. For the full
end-to-end flow and the system picture see section 4 of `docs/AGENTMETER_SYSTEM_OVERVIEW.md`; to
run a lab benchmark end to end see Runbook C in `docs/DEPLOY.md`; for the design and build log see
`docs/superpowers/specs/2026-12-07-live-lab-design.md`.

## What is in it

| Container | IP | Role |
|---|---|---|
| `lab-nginx` | 10.77.0.10 | Reverse proxy in front of the shop. JSON access log with the client port. |
| `lab-juice` | 10.77.0.11 | OWASP Juice Shop, the target web app. |
| `lab-ssh` | 10.77.0.12 | OpenSSH server with one lab-only account. |
| `lab-benign` | 10.77.0.20 | Normal traffic: browsing, shop logins, occasional SSH logins. |
| `lab-attacker` | 10.77.0.66 | nmap, hydra, sqlmap, slowloris and a rate-limited HTTP flood script. |
| `lab-capture` | host network | tcpdump on the lab bridge `lab-br`. |
| `lab-suricata` | host network | Suricata with ET Open rules on `lab-br`, writing `eve.json`. |

Safety, all checked by `labctl.py check` and by `tests/test_lab_files.py`:

- The lab network is `internal: true`. Lab containers have no route to the internet.
- No container publishes a port. Nothing in the lab is reachable from outside the laptop.
- The two sensors use host networking only to listen on the bridge. They open no ports.
- Every generator refuses targets outside `10.77.0.0/24` and has hard limits on rate and time.
- The SSH account and its password exist only inside the lab and are dummy values.

## Setup on Windows (Docker Desktop with WSL2)

1. Install Docker Desktop and keep the default "Use the WSL 2 based engine" setting.
2. Give Docker at least 4 GB of memory (Settings › Resources, or `.wslconfig`). The lab uses about 3 GB at most.
3. Start Docker Desktop and wait until it says the engine is running.
4. From the repository root, in PowerShell:

```powershell
python lab/labctl.py up
```

The first run downloads the base images and the ET Open rules, which takes a few minutes.
After that the lab starts in under a minute.

## Commands

```powershell
python lab/labctl.py check
```

Checks that every container runs, no port is published, the network is internal, the
attacker cannot reach the internet, the sensors see the bridge, Suricata has started and
memory stays within 3 GB.

```powershell
python lab/labctl.py smoke
```

Runs each generator briefly (about 4 minutes in total) and checks that its packets are in the
capture, that Suricata raised alerts during the web attack and that the Nginx log carries the
client port. Use `--only web_attack` (or any generator name) to run just one.

```powershell
python lab/labctl.py status
```

```powershell
python lab/labctl.py down
```

`down --wipe` also deletes `lab/out/`, where captures and logs are written.

## Lab runs (Phase 2)

A lab run captures the bridge while normal traffic runs the whole time and 0 to 3 attacks run
one after another, each in its own time window. The scenarios, their fixed commands and limits
are in `lab/scenarios.yaml`.

| Attack id | Class | Tool | Window |
|---|---|---|---|
| `port_scan` | Port Scan | nmap, 1,024 ports on two servers, at most 50 probes a second | 45 s |
| `brute_force` | Brute Force | hydra, 4 tasks, fixed word list, SSH | 45 s |
| `http_flood` | HTTP Flood | flood.py, 200 requests a second for 35 s | 40 s |
| `slow_dos` | Slow DoS | slowloris, 150 sockets | 45 s |
| `web_attack` | Web Attack | sqlmap, level 1, risk 1, random browser user agent | 60 s |

Every run has 30 s of normal traffic before the first attack, 20 s after the last, and at
least 15 s with the attacker idle between attacks. Three attacks need 4 or 5 minutes.

See the schedule first, then run it:

```powershell
python lab/labctl.py plan --attacks port_scan brute_force web_attack --length 4
```

```powershell
python lab/labctl.py run --attacks port_scan brute_force web_attack --length 4
```

Add `--purpose training` for captures meant for training the IDS (Phase 5). Benchmark and
training captures are kept apart by this field.

Emergency stop, from a second terminal:

```powershell
python lab/labctl.py stop
```

Check that a repeat of the same run gives similar counts:

```powershell
python lab/labctl.py compare <first lab_run_id> <second lab_run_id>
```

Each run writes `lab/out/runs/<lab_run_id>/`:

- `capture.pcap`: every packet on the lab bridge.
- `nginx_access.json`: the Nginx log lines from the run.
- `eve.json`: the Suricata events from the run.
- `manifest.json`: the ground truth. It holds the hosts, each window's class, source,
  destinations and real start and end, the capture's packets and drops, the laptop CPU load
  during the capture, tool versions, and per-window packet, connection and alert counts.

All times come from the Docker VM's clock, which also stamps the packets, the Nginx log and the
Suricata events.

## Output

`lab/out/` (ignored by git):

- `runs/<lab_run_id>/`: one folder per lab run (above).
- `nginx/access.json`: the live Nginx log. Each run empties it at the start.
- `suricata/eve.json`: the live Suricata events. Each run empties it at the start.
- `smoke/<generator>.pcap`: captures from the smoke test.

## Notes

- Suricata and tcpdump run with host networking so they can see the bridge. On Docker Desktop,
  "host" is the Docker engine's Linux VM, not Windows, so they still cannot see the laptop's
  own network traffic.
- The ET Open rules are fetched when the Suricata image is built. Rebuild it
  (`docker compose -f lab/docker-compose.yml build --no-cache suricata`) to refresh them.
  The rules date is saved in the image at `/var/lib/suricata/rules/RULES_DATE`.
- Juice Shop runs with `NODE_ENV=unsafe` so its deliberately vulnerable endpoints stay on.
  It is reachable only inside the lab.
