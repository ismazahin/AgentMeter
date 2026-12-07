# Traffic generators for the attack classes. The container idles. Each scenario is a fixed
# command run by labctl.py (or the Phase 2 runner) with hard limits. Users never type commands.
FROM debian:bookworm-20241202-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      nmap hydra sqlmap python3 python3-venv ca-certificates procps \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir slowloris==0.2.6

ENV PATH="/opt/venv/bin:${PATH}"
COPY attacker/flood.py attacker/wordlist.txt shared/labnet.py /lab/
CMD ["sleep", "infinity"]
