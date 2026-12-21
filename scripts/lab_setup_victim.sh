#!/usr/bin/env bash
# AgentMeter lab: set up the Ubuntu 24.04 victim, Desktop or Server (192.168.56.20).
# Run as root with the NAT adapter still connected (it downloads packages):
#   curl -fsSL <url of this file> | bash
# Safe to run again. See docs/LAB_MANUAL.md for how the lab is used.
set -euo pipefail

LAB_IP=192.168.56.20
LAB_NET=192.168.56.0/24
TZ_NAME=${TZ_NAME:-Asia/Kuala_Lumpur}
LAB_USER=labuser
LAB_PASS=sunshine1   # deliberately weak: the Brute Force class has to find it

say() { printf '\n== %s\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "Run this as root (sudo -i first)."; exit 1; }

say "Finding the network adapters"
NAT_IF=$(ip route show default | awk '{print $5; exit}')
[ -n "$NAT_IF" ] || { echo "No internet route. Connect the NAT adapter and run again."; exit 1; }
LAB_IF=$(ls /sys/class/net | grep -v -e '^lo$' -e "^${NAT_IF}\$" -e '^docker' -e '^veth' -e '^br-' | head -1 || true)
[ -n "$LAB_IF" ] || { echo "Only one adapter found. Add a Host-only (VMnet1) adapter in VMware and run again."; exit 1; }
echo "internet: $NAT_IF   lab: $LAB_IF"

say "Static lab address $LAB_IP on $LAB_IF"
if systemctl is-active --quiet NetworkManager; then
  # Ubuntu Desktop: NetworkManager owns the adapters
  rm -f /etc/netplan/60-lab.yaml
  nmcli -t -f NAME,DEVICE con show | awk -F: -v d="$LAB_IF" '$2==d && $1!="lab"{print $1}' \
    | while read -r c; do nmcli con mod "$c" connection.autoconnect no || true; nmcli con down "$c" || true; done
  nmcli con delete lab >/dev/null 2>&1 || true
  nmcli con add type ethernet ifname "$LAB_IF" con-name lab \
    ipv4.method manual ipv4.addresses "$LAB_IP/24" ipv4.never-default yes \
    ipv6.method disabled connection.autoconnect yes >/dev/null
  nmcli con up lab >/dev/null
else
# Ubuntu Server: netplan with systemd-networkd
cat > /etc/netplan/60-lab.yaml <<EOF
network:
  version: 2
  ethernets:
    $LAB_IF:
      dhcp4: false
      dhcp6: false
      addresses: [$LAB_IP/24]
EOF
chmod 600 /etc/netplan/60-lab.yaml
netplan apply
fi
sleep 2

say "Time zone $TZ_NAME"
timedatectl set-timezone "$TZ_NAME"

say "Installing packages (this takes a few minutes)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q nginx openssh-server tcpdump suricata suricata-update docker.io open-vm-tools curl
vmware-toolbox-cmd timesync enable >/dev/null 2>&1 || true

say "Web server (nginx on port 80)"
systemctl enable --now nginx

say "SSH with password login, for the Brute Force class"
id "$LAB_USER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$LAB_USER"
echo "$LAB_USER:$LAB_PASS" | chpasswd
for f in /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf; do
  if [ -f "$f" ]; then sed -i 's/^\s*PasswordAuthentication\s\+no/PasswordAuthentication yes/' "$f"; fi
done
printf 'PasswordAuthentication yes\nKbdInteractiveAuthentication yes\n' > /etc/ssh/sshd_config.d/10-lab.conf
systemctl enable ssh >/dev/null 2>&1 || true
systemctl restart ssh

say "DVWA on port 8080, for the Web Attack class"
systemctl enable --now docker
if ! docker ps -a --format '{{.Names}}' | grep -qx dvwa; then
  docker run -d --restart unless-stopped --name dvwa -p 8080:80 vulnerables/web-dvwa
else
  docker start dvwa >/dev/null
fi
# create DVWA's database (the "Create / Reset Database" button)
for i in $(seq 1 30); do curl -s -o /dev/null http://127.0.0.1:8080/setup.php && break; sleep 2; done
JAR=$(mktemp)
TOKEN=$(curl -s -c "$JAR" http://127.0.0.1:8080/setup.php | grep -o "user_token' value='[0-9a-f]*" | grep -o '[0-9a-f]*$' || true)
curl -s -b "$JAR" -c "$JAR" -o /dev/null \
  --data "create_db=Create+%2F+Reset+Database&user_token=$TOKEN" http://127.0.0.1:8080/setup.php || true
rm -f "$JAR"

say "Suricata watching $LAB_IF, victim as HOME_NET"
Y=/etc/suricata/suricata.yaml
# HOME_NET is the victim only, not the whole lab subnet. The Kali attacker shares the
# /24, so with HOME_NET set to the subnet every "EXTERNAL_NET -> HOME_NET" ET rule never
# matches and Suricata stays silent. Victim-only HOME_NET plus EXTERNAL_NET any fixes it.
sed -i "s|^\(\s*HOME_NET:\).*|\1 \"[$LAB_IP]\"|" "$Y"
sed -i "s|^\(\s*EXTERNAL_NET:\).*|\1 \"any\"|" "$Y"
# The lab NIC offloads TCP checksums, which makes Suricata raise false "invalid checksum"
# and stream anomalies. Turn checksum validation off to cut that noise. Each session's
# eve.json is still built by an offline pass over the capture (see the runbook), which is
# the reliable source: the live log drops packets under a flood and no setting fixes that.
sed -i "s|^\(\s*checksum-validation:\).*|\1 no|" "$Y"
sed -i "s|^\(\s*checksum-checks:\).*|\1 no|" "$Y"
sed -i "0,/^\(\s*\)- interface: .*/s//\1- interface: $LAB_IF/" "$Y"
# Ubuntu's package also names eth0 elsewhere, and eth0 does not exist in a VMware VM
sed -i "s/\beth0\b/$LAB_IF/g" "$Y"
if [ -f /etc/default/suricata ]; then sed -i "s/\beth0\b/$LAB_IF/g; s/^IFACE=.*/IFACE=$LAB_IF/" /etc/default/suricata; fi
# Stock ET has no reliable port-scan signature. This local rule detects scan behaviour
# generically (many SYNs from one source), scoped to non-service ports so a flood to
# port 80 is not mislabelled as a scan. Ground truth still comes from the manifest.
mkdir -p /etc/suricata/rules
cat > /etc/suricata/rules/local.rules <<EOF
alert tcp any any -> \$HOME_NET ![22,80,8080] (msg:"LOCAL Port scan - many SYN to non-service ports"; flags:S; flow:to_server; detection_filter:track by_src, count 40, seconds 5; classtype:attempted-recon; sid:1000001; rev:2;)
EOF
grep -q 'local.rules' "$Y" || sed -i '/^rule-files:/a\  - /etc/suricata/rules/local.rules' "$Y"
suricata-update || true
RULES=/var/lib/suricata/rules/suricata.rules
[ -s "$RULES" ] || suricata-update
[ -s "$RULES" ] || { echo "No Suricata rules were downloaded. Check the NAT adapter and run again."; exit 1; }
suricata -T -c "$Y" -q
systemctl enable suricata >/dev/null 2>&1 || true
systemctl reset-failed suricata >/dev/null 2>&1 || true
systemctl restart suricata
sleep 5
systemctl is-active --quiet suricata || { echo "Suricata did not start:"; tail -n 15 /var/log/suricata/suricata.log; exit 1; }

say "Check"
ip -br a show "$LAB_IF"
for s in nginx ssh docker suricata; do printf '%-9s %s\n' "$s" "$(systemctl is-active "$s")"; done
printf 'nginx    HTTP %s\n' "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/)"
printf 'DVWA     HTTP %s\n' "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/login.php)"
date
echo
echo "Victim ready. Capture interface is $LAB_IF, so record with:"
echo "  sudo tcpdump -i $LAB_IF -w capture.pcap"
echo "Suricata alerts go to /var/log/suricata/eve.json"
