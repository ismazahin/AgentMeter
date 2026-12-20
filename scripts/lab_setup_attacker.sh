#!/usr/bin/env bash
# AgentMeter lab: set up the Kali attacker (192.168.56.10).
# Run as root with the NAT adapter still connected (it downloads packages),
# after the victim is set up:
#   curl -fsSL <url of this file> | bash
# Safe to run again. See docs/LAB_MANUAL.md for the attacks themselves.
set -euo pipefail

LAB_IP=192.168.56.10
VICTIM=192.168.56.20
HOST=192.168.56.1
TZ_NAME=${TZ_NAME:-Asia/Kuala_Lumpur}

say() { printf '\n== %s\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "Run this as root (sudo -i first)."; exit 1; }

say "Finding the network adapters"
NAT_IF=$(ip route show default | awk '{print $5; exit}')
[ -n "$NAT_IF" ] || { echo "No internet route. Connect the NAT adapter and run again."; exit 1; }
LAB_IF=$(ls /sys/class/net | grep -v -e '^lo$' -e "^${NAT_IF}\$" -e '^docker' -e '^veth' -e '^br-' | head -1 || true)
[ -n "$LAB_IF" ] || { echo "Only one adapter found. Add a Host-only (VMnet1) adapter in VMware and run again."; exit 1; }
echo "internet: $NAT_IF   lab: $LAB_IF"

say "Static lab address $LAB_IP on $LAB_IF"
nmcli -t -f NAME,DEVICE con show | awk -F: -v d="$LAB_IF" '$2==d && $1!="lab"{print $1}' \
  | while read -r c; do nmcli con mod "$c" connection.autoconnect no || true; nmcli con down "$c" || true; done
nmcli con delete lab >/dev/null 2>&1 || true
nmcli con add type ethernet ifname "$LAB_IF" con-name lab \
  ipv4.method manual ipv4.addresses "$LAB_IP/24" ipv4.never-default yes \
  ipv6.method disabled connection.autoconnect yes >/dev/null
nmcli con up lab >/dev/null
sleep 2

say "Time zone $TZ_NAME"
timedatectl set-timezone "$TZ_NAME"

say "Installing attack tools (this takes a few minutes)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q nmap hydra sqlmap slowhttptest apache2-utils wordlists tcpdump curl open-vm-tools
vmware-toolbox-cmd timesync enable >/dev/null 2>&1 || true
[ -f /usr/share/wordlists/fasttrack.txt ] || echo "Note: /usr/share/wordlists/fasttrack.txt is missing, pick another list for hydra."

say "Check"
ip -br a show "$LAB_IF"
ping -c 2 -W 2 "$VICTIM" >/dev/null && echo "victim $VICTIM   reachable" || echo "victim $VICTIM   NOT reachable"
ping -c 2 -W 2 "$HOST"   >/dev/null && echo "laptop $HOST    reachable" || echo "laptop $HOST    NOT reachable (Windows firewall blocks ping, that is fine)"
printf 'victim web   HTTP %s\n' "$(curl -s -m 5 -o /dev/null -w '%{http_code}' http://$VICTIM/ || true)"
printf 'victim DVWA  HTTP %s\n' "$(curl -s -m 5 -o /dev/null -w '%{http_code}' http://$VICTIM:8080/login.php || true)"
timeout 5 bash -c "echo > /dev/tcp/$VICTIM/22" 2>/dev/null && echo "victim SSH   open" || echo "victim SSH   closed"
date
echo
echo "Attacker ready."
