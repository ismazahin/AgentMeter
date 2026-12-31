# Lab runbook: record one benchmark session

This is the short, filled-in version of [LAB_MANUAL.md](LAB_MANUAL.md) for your own lab. It uses your
real addresses and interface names, so you can follow it top to bottom without deciding anything. Do
the general manual once if you ever rebuild the VMs. This file is for recording a session each time.

## Your lab

| Machine | Address | Lab interface | Notes |
|---|---|---|---|
| Kali attacker | `192.168.56.10` | `eth1` | run the attacks here |
| Ubuntu victim | `192.168.56.20` | `ens37` | `tcpdump` and Suricata here, account `labuser` |
| Laptop (benign) | `192.168.56.1` | VMnet1 | runs the benign traffic, pulls the files |

Time zone everywhere is `+08:00`. Keep the NAT adapter **disconnected** during a session, so the lab
has no route out. Only the VMnet1 (host-only) adapter stays connected.

Before you start, make sure both VMs are on the `lab ready` snapshot and their clocks still match
(`date` on each, and on the laptop).

---

## 1. Plan the session (30 seconds)

- Length: **10 to 20 minutes** total.
- Pick **at least two attack classes plus benign**. You do not need all five every time.
- Each attack runs **1 to 5 minutes**. Keep **HTTP Flood to about a minute**, it makes the most packets.
- Decide the purpose: **benchmark** (scoring models) or **training** (retraining the IDS). Never mix
  the two in one session, and never benchmark the IDS on a capture it trained on.

Make a fresh folder on the laptop for this session, for example:

```powershell
$S = "C:\Users\ASUS_USER\AgentMeter\AgentMeter\live-out\session-01"
New-Item -ItemType Directory -Force $S | Out-Null
cd $S
```

---

## 2. Start recording on the victim

In the Ubuntu victim, root shell (`sudo -i`):

```bash
systemctl stop suricata && truncate -s 0 /var/log/suricata/eve.json && systemctl start suricata
tcpdump -i ens37 -s 0 -w capture.pcap
```

Leave `tcpdump` running in that terminal for the whole session.

> The victim's Suricata is tuned for a usable IDS baseline: `HOME_NET` is the victim only
> (so the attacker counts as external and the ET rules fire). Only the published Emerging
> Threats Open rules are used, with no custom rule. This is baked into [`scripts/lab_setup_victim.sh`](../scripts/lab_setup_victim.sh)
> (a `lab ready` snapshot made before 2026-12-31 still has the old custom rule: run the script again). It catches Brute Force and Web Attack, HTTP Flood weakly, and
> misses Slow DoS and most port scans (the Random Forest catches those), so a zero-alert eve.json for a Slow DoS run is expected.
> Each session's eve.json is built by an offline Suricata pass over the capture (step 7), not
> from this live log. Under a flood the live capture drops packets and fills with stream
> anomalies that no setting removes, while an offline pass over the full tcpdump capture is
> clean and deterministic.

---

## 3. Start the attack log on Kali

In Kali, root shell, paste this once. It writes one line per attack with the exact start and end time,
so you never type a time by hand:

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

---

## 4. Start benign traffic on the laptop

In PowerShell on the laptop, note the start time, then run the loop in its own window:

```powershell
Get-Date -Format "yyyy-MM-dd HH:mm:ss"   # write this down: the Benign start
while ($true) {
  try { Invoke-WebRequest "http://192.168.56.20/" -UseBasicParsing -TimeoutSec 5 | Out-Null } catch {}
  try { Invoke-WebRequest "http://192.168.56.20:8080/login.php" -UseBasicParsing -TimeoutSec 5 | Out-Null } catch {}
  Start-Sleep -Seconds (Get-Random -Minimum 1 -Maximum 5)
}
```

Leave it running for the whole session. Stop it with Ctrl+C at the end and note the time again.

If you forget to write the two times down, you can recover them from the capture afterwards (the benign
host is `192.168.56.1`). Ask and the times can be read straight from the pcap.

---

## 5. Run the attacks on Kali, one at a time

Run each line from the table below, wait for it to finish, then leave a **1 to 2 minute gap** before the
next. `nmap` needs `sudo`, or the scan exits in a second (that was the only thing wrong in the dry run).

| Class | ATT&CK | Command |
|---|---|---|
| Port Scan | T1046 | `run_attack "Port Scan" 192.168.56.20 sudo nmap -sS -p 1-1000 -T4 192.168.56.20` |
| Brute Force | T1110.001 | `run_attack "Brute Force" 192.168.56.20 hydra -l labuser -P /usr/share/wordlists/fasttrack.txt -t 4 ssh://192.168.56.20` |
| HTTP Flood | T1499.002 | `run_attack "HTTP Flood" 192.168.56.20 ab -n 20000 -c 50 http://192.168.56.20/` |
| Slow DoS | T1499.002 | `run_attack "Slow DoS" 192.168.56.20 slowhttptest -c 300 -H -i 10 -r 50 -l 120 -u http://192.168.56.20/` |
| Web Attack | T1190 | `run_attack "Web Attack" 192.168.56.20 sqlmap -u "http://192.168.56.20:8080/vulnerabilities/sqli/?id=1&Submit=Submit" --batch --level 2` |

For the Web Attack, DVWA needs a login first. Log in once at `http://192.168.56.20:8080` (admin /
password) in a browser, set security to Low, copy the `PHPSESSID` cookie, and add
`--cookie "PHPSESSID=...; security=low"` to the sqlmap line.

---

## 6. Stop and add the benign line

1. Stop the benign loop on the laptop (Ctrl+C), and note the end time.
2. On Kali, add the benign line by hand, using the two times from step 4 and the laptop address
   `192.168.56.1`:

   ```bash
   echo "Benign, 192.168.56.1, 192.168.56.20, 2026-12-21 16:44:16, 2026-12-21 16:45:12" >> attack_log.txt
   ```

3. Stop `tcpdump` on the victim with Ctrl+C.

---

## 7. Copy the three files to the laptop

SSH over the lab network. The victim runs an SSH server, Kali does not, so the log goes through the
victim first. `labuser`'s password is `sunshine1`.

On the victim, stage the capture and build this session's eve.json from it with an offline
Suricata pass (clean and deterministic, unlike the live log):

```bash
cp capture.pcap /tmp/ && chmod 644 /tmp/capture.pcap
rm -rf /tmp/sout && mkdir -p /tmp/sout
suricata -r /tmp/capture.pcap -k none -c /etc/suricata/suricata.yaml -l /tmp/sout 2>/dev/null
cp /tmp/sout/eve.json /tmp/eve.json && chmod 644 /tmp/eve.json
```

On Kali, send the log to the victim:

```bash
scp attack_log.txt labuser@192.168.56.20:/tmp/
```

On the laptop, pull all three into the session folder:

```powershell
scp labuser@192.168.56.20:/tmp/capture.pcap .
scp labuser@192.168.56.20:/tmp/eve.json .
scp labuser@192.168.56.20:/tmp/attack_log.txt .
```

---

## 8. Build the manifest and check it

From the AgentMeter folder on the laptop. Add `--purpose training` for a training session, leave it off
for a benchmark session:

```powershell
cd C:\Users\ASUS_USER\AgentMeter\AgentMeter
python scripts/make_manifest.py "$S\attack_log.txt" --pcap "$S\capture.pcap" --tz +08:00 -o "$S\manifest.json"
```

It should print your window count with **no warnings**. A warning almost always means a clock or
time-zone slip. Open `manifest.json` and check:

- every attack you ran is a window, with its ATT&CK technique,
- there is one Benign window,
- the times look right.

A good sign: every window sits inside the capture span, and nothing overlaps.

---

## 9. Upload (needs the GPU on)

Preparation and benchmarking run on the rented GPU, so do this part once you have the GPU up. You can
build sessions all week with the GPU off and upload them in one sitting.

1. Open **New benchmark** on agentmeter.win. Step 1 is **Your capture**.
2. Choose `capture.pcap`, `manifest.json` and `eve.json`.
3. Check **What your manifest says**: every window, its technique, and the three checks.
4. **Upload and prepare.** You can close the page while it works.
5. **Your data** shows the class mix and how the IDS did. Then pick models and run.

When all your sessions are prepared and benchmarked, destroy the Vast instance.

---

## Quick checklist

- [ ] On `lab ready` snapshot, clocks match, NAT disconnected
- [ ] `tcpdump` running on the victim (`ens37`)
- [ ] `run_attack` helper pasted on Kali
- [ ] benign loop running on the laptop, start time noted
- [ ] two or more attack classes run, `nmap` with `sudo`, gaps between them
- [ ] benign loop stopped, end time noted, benign line added
- [ ] `tcpdump` stopped, three files copied to the laptop
- [ ] manifest built with no warnings and checked by eye
