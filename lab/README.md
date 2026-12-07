# AgentMeter lab

A small private network in Docker on the owner's laptop. It produces network traffic whose
labels are known, because the lab itself decides what runs, from which host, and when.
This folder is Phase 1 of `docs/superpowers/specs/2026-12-07-live-lab-design.md`.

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

## Output

`lab/out/` (ignored by git):

- `nginx/access.json`: one JSON line per request.
- `suricata/eve.json`: Suricata events, including alerts.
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
