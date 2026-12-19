# Lab manual: make your own benchmark capture

AgentMeter compares LLMs on SOC triage. The traffic it benchmarks on is yours: you run staged attacks
by hand in a small lab, record the traffic, and keep a log of what you ran. AgentMeter labels every
flow from that log (the ground truth), never from a detector, so each model gets both an accuracy and
an efficiency score.

You end up with three files to upload on **New benchmark**:

| File | Made by | What it is | Required |
|---|---|---|---|
| `capture.pcap` | `tcpdump` on the victim | every packet of the session | yes |
| `manifest.json` | `scripts/make_manifest.py`, from your attack log | what ran, from where, against what, when | yes |
| `eve.json` | Suricata on the victim | the IDS's alerts (candidate flows and a baseline) | no, but recommended |

> **Safety.** Only attack machines you own, on an isolated network with no route to anything else.
> The commands below are real attack tools.

---

## 1. Set up the lab (once)

Two or three VMs on one **host-only** network in VMware or VirtualBox (no internet route), for example
`192.168.56.0/24`:

| VM | Role | Example address |
|---|---|---|
| Kali Linux | attacker | `192.168.56.10` |
| Ubuntu Server | victim: the services you attack, plus `tcpdump` and Suricata | `192.168.56.20` |
| any small Linux (optional) | benign traffic | `192.168.56.30` |

If you skip the third VM, run the benign traffic from the host or from the victim's own network
neighbour. The benign machine must not be the attacker, or its traffic cannot be told apart.

**On the victim:**

```bash
sudo apt update
sudo apt install -y openssh-server nginx tcpdump suricata docker.io
# a deliberately vulnerable web app for the Web Attack class (DVWA), on port 8080
sudo docker run -d --name dvwa -p 8080:80 vulnerables/web-dvwa
# a weak test account for the Brute Force class (only in this lab)
sudo useradd -m labuser && echo 'labuser:sunshine1' | sudo chpasswd
```

**Suricata:** set `HOME_NET` to your lab range in `/etc/suricata/suricata.yaml`
(`HOME_NET: "[192.168.56.0/24]"`), set the capture interface (`af-packet: - interface: ens33`), load
the free ET Open rules with `sudo suricata-update`, then `sudo systemctl restart suricata`. It writes
`/var/log/suricata/eve.json`.

**Clocks.** The times in your log and the times in the capture must agree. A host-only network has no
internet, so NTP cannot reach a server. Turn on the hypervisor's time sync instead (VMware Tools:
*Synchronize guest time with host*), then check `date` on every VM shows the same time to the second.

Find the victim's interface name with `ip -br addr` (for example `ens33`).

---

## 2. Record a session

Keep a session short: **10 to 20 minutes**, with each attack lasting **1 to 5 minutes**. Uploads are
capped per file (90 MB at most), and a capture above about 100,000 packets is sampled in time windows
during preparation, which can cut an attack short. HTTP Flood makes the most packets, so keep it to
about a minute.

**2.1 Start fresh on the victim**

```bash
sudo systemctl stop suricata && sudo truncate -s 0 /var/log/suricata/eve.json && sudo systemctl start suricata
sudo tcpdump -i ens33 -s 0 -w capture.pcap
```

Leave `tcpdump` running in that terminal.

**2.2 Prepare the attack log on Kali**

Paste this helper into the Kali shell. It runs a command and appends one line to `attack_log.txt`
with the start and end time, so you never type a time by hand:

```bash
ATTACKER=192.168.56.10
run_attack() {        # run_attack "<class>" <victim> <command...>
  local cls="$1" dst="$2"; shift 2
  local s; s=$(date '+%F %T')
  "$@"
  echo "$cls, $ATTACKER, $dst, $s, $(date '+%F %T')" >> attack_log.txt
}
echo "# class, from, to, start, end   (Kali local time, zone $(date +%:z))" > attack_log.txt
```

**2.3 Start the benign traffic** (on the benign VM), and note its start time:

```bash
date '+%F %T'                                   # write this down: the Benign start
while true; do
  curl -s http://192.168.56.20/ >/dev/null
  curl -s http://192.168.56.20:8080/login.php >/dev/null
  sleep $((RANDOM % 4 + 1))
done
```

Leave it running for the whole session. At the end, stop it and note the time again.

**2.4 Run the attacks from Kali, one at a time, with a 1 to 2 minute gap between them**

| Class | ATT&CK | Example |
|---|---|---|
| Port Scan | T1046 | `run_attack "Port Scan" 192.168.56.20 sudo nmap -sS -p 1-1000 -T4 192.168.56.20` |
| Brute Force | T1110.001 | `run_attack "Brute Force" 192.168.56.20 hydra -l labuser -P /usr/share/wordlists/fasttrack.txt -t 4 ssh://192.168.56.20` |
| HTTP Flood | T1499.002 | `run_attack "HTTP Flood" 192.168.56.20 ab -n 20000 -c 50 http://192.168.56.20/` |
| Slow DoS | T1499.002 | `run_attack "Slow DoS" 192.168.56.20 slowhttptest -c 300 -H -i 10 -r 50 -l 120 -u http://192.168.56.20/` |
| Web Attack | T1190 | `run_attack "Web Attack" 192.168.56.20 sqlmap -u "http://192.168.56.20:8080/vulnerabilities/sqli/?id=1&Submit=Submit" --batch --level 2` |

(`ab` comes with `apache2-utils`. For DVWA's SQL injection page, log in once in a browser and pass
the session cookie to sqlmap with `--cookie`.)

You do not need every class in every session, but include at least two attack classes and the
benign traffic, so accuracy and false alarms can both be measured.

**2.5 Stop and collect**

1. Stop the benign loop and add its line to `attack_log.txt` (Benign, its machine, the victim, the two
   times you noted):
   `Benign, 192.168.56.30, 192.168.56.20, 2026-12-20 12:55:00, 2026-12-20 13:30:00`
2. Stop `tcpdump` with Ctrl+C on the victim.
3. Copy to your laptop: `capture.pcap` and `/var/log/suricata/eve.json` from the victim,
   `attack_log.txt` from Kali (`scp` works across the host-only network).

Optional, to make `eve.json` smaller: keep only the alerts,
`grep '"event_type":"alert"' eve.json > eve_alerts.json`, and upload that instead.

---

## 3. Make the manifest

On your laptop (Python 3.9 or later, nothing to install), from the AgentMeter folder:

```bash
python scripts/make_manifest.py attack_log.txt --pcap capture.pcap --tz +08:00 -o manifest.json
```

- `--tz` is the zone of the times in your log: the Kali zone printed in the log's first line.
- It checks every class, converts the times to UTC, adds the ATT&CK technique to each attack, and
  warns if a window falls outside the capture or two attack windows overlap between the same
  machines. A warning usually means a clock or time-zone mistake. Fix the log and run it again.
- `--purpose training` marks a capture for retraining the IDS instead of benchmarking. Keep
  training captures and benchmark captures separate, so the IDS is never tested on what it learned.

Open `manifest.json` and check it matches what you ran.

---

## 4. Upload and benchmark

1. Open **New benchmark** on agentmeter.win. Step 1 is **Your capture**.
2. Choose `capture.pcap`, `manifest.json` and (recommended) `eve.json`.
3. Check **What your manifest says**: every window, its ATT&CK technique, and the checks.
4. **Upload and prepare.** Preparation runs on the GPU: flows are extracted, labelled from your
   manifest, and the IDS gate (Random Forest, plus Suricata when `eve.json` is given) picks the
   candidate flows. You can close the page while it works.
5. **Your data** shows the class mix and how the IDS itself did. Then pick the models and run.

Each model is scored on accuracy against your labels and on efficiency (speed, memory, tokens, cost,
energy), side by side.

---

## How labelling works

A flow gets a window's class when its two addresses are that window's machines (either direction) and
its time overlaps the window (with a 1 second lead and a 5 second grace for connection set-up and
tear-down). A flow that matches no window, or two windows of different classes, is dropped and
counted, never benchmarked. The attacker's traffic outside every window is dropped too. The labels
are held out from the models and used only to score them.
