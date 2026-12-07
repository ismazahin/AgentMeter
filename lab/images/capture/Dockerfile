# Packet capture on the lab bridge. The container idles; labctl.py (and the Phase 2 runner)
# start and stop tcpdump inside it. It runs with host networking so it can see lab-br.
FROM alpine:3.20.3

RUN apk add --no-cache tcpdump procps
CMD ["sleep", "infinity"]
