# Suricata with the ET Open rules, listening on the lab bridge.
# Rules are fetched once when the image is built (the lab itself has no internet route).
# The rules date is written next to the rules so each lab run can record it.
FROM jasonish/suricata:7.0.8

RUN suricata-update --no-test --no-reload \
 && date -u +%Y-%m-%d > /var/lib/suricata/rules/RULES_DATE

# HOME_NET is the lab subnet. EXTERNAL_NET is "any" because the attacker sits inside the lab
# subnet, and most ET rules match traffic from $EXTERNAL_NET.
# -k none: veth checksums are offloaded, so do not drop packets with "bad" checksums.
# Memory: libpcap capture gives one receive thread (AF_PACKET would start one per laptop core),
# autofp keeps a few detect threads, and the "low" detect profile builds smaller rule groups.
# The lab sends far less traffic than this needs to keep up with.
ENTRYPOINT ["suricata", "--pcap=lab-br", "-k", "none", "-l", "/out/suricata", \
            "--runmode", "autofp", "--set", "threading.detect-thread-ratio=0.25", \
            "--set", "detect.profile=low", \
            "--set", "vars.address-groups.HOME_NET=[10.77.0.0/24]", \
            "--set", "vars.address-groups.EXTERNAL_NET=any"]
