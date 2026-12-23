#!/usr/bin/env python3
"""Benign web-traffic generator for the AgentMeter VMware lab.

Run this on the BENIGN host (the laptop, 192.168.56.1) for the whole capture, instead of
the old single Invoke-WebRequest loop, which produced almost no distinct flows. It makes
many realistic, COMPLETED benign HTTP requests to the victim so the capture has enough
benign flows to (a) retrain the IDS on real VM traffic and (b) give the IDS false alarms
for the LLM triage to dismiss.

Why it works where the old loop did not:
  * every request opens a NEW TCP connection ("Connection: close"), so one request == one
    flow (the old loop kept connections alive, collapsing hundreds of requests into ~9 flows);
  * many worker threads in parallel, at a paced total rate, so you get thousands of flows;
  * varied paths and sizes across nginx (80) and DVWA (8080): some 200, some 302 to login,
    some 404 -- all normal browsing, not an attack;
  * failures (e.g. while a flood is hammering the victim) are swallowed and it keeps going.

    python scripts/benign_traffic.py                         # victim .20, until Ctrl+C
    python scripts/benign_traffic.py --duration 900          # run 15 minutes then stop
    python scripts/benign_traffic.py --workers 25 --rate 40  # more volume

It is paced (--rate req/s across all workers), so it is benign background traffic, not a
flood. Needs only the Python standard library.
"""
from __future__ import annotations

import argparse
import random
import sys
import threading
import time
import urllib.request

# Varied, realistic benign requests. Mix of real pages (200), login redirects (302) and
# the odd mistyped path (404) -- the spread of flow sizes the IDS should learn as benign.
PATHS_80 = ["/", "/index.html", "/index.nginx-debian.html", "/about", "/contact",
            "/news", "/products", "/favicon.ico", "/robots.txt", "/help"]
PATHS_8080 = ["/", "/login.php", "/index.php", "/security.php", "/instructions.php",
              "/about.php", "/dvwa/css/main.css", "/dvwa/images/login_logo.png",
              "/favicon.ico", "/setup.php"]
UA = ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0 Safari/537.36"]

_stop = threading.Event()
_count = {"ok": 0, "err": 0}
_lock = threading.Lock()


def one_request(host: str, timeout: float) -> None:
    if random.random() < 0.65:
        port, path = 80, random.choice(PATHS_80)
    else:
        port, path = 8080, random.choice(PATHS_8080)
    req = urllib.request.Request(
        f"http://{host}:{port}{path}",
        headers={"User-Agent": random.choice(UA),
                 "Accept": "text/html,application/xhtml+xml,image/png,*/*",
                 "Connection": "close"})           # new connection per request -> distinct flow
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            r.read()                                # drain the body for a realistic flow size
        with _lock:
            _count["ok"] += 1
    except Exception:                               # noqa: BLE001 - benign traffic never aborts the run
        with _lock:
            _count["err"] += 1


def worker(host: str, timeout: float, per_worker_delay: float) -> None:
    while not _stop.is_set():
        one_request(host, timeout)
        time.sleep(per_worker_delay * random.uniform(0.5, 1.5))   # jitter so flows aren't lockstep


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--target", default="192.168.56.20", help="victim address")
    ap.add_argument("--workers", type=int, default=20, help="parallel clients")
    ap.add_argument("--rate", type=float, default=30.0, help="target total requests/sec across all workers")
    ap.add_argument("--duration", type=int, default=0, help="seconds to run (0 = until Ctrl+C)")
    ap.add_argument("--timeout", type=float, default=4.0, help="per-request timeout")
    a = ap.parse_args(argv)

    per_worker_delay = max(0.0, a.workers / a.rate) if a.rate > 0 else 0.0
    print(f"benign: {a.workers} workers, ~{a.rate:.0f} req/s to {a.target} (ports 80 + 8080). "
          + (f"running {a.duration}s." if a.duration else "Ctrl+C to stop."), flush=True)

    threads = [threading.Thread(target=worker, args=(a.target, a.timeout, per_worker_delay), daemon=True)
               for _ in range(a.workers)]
    t0 = time.time()
    for t in threads:
        t.start()
    try:
        while not _stop.is_set():
            time.sleep(3)
            now = time.time()
            with _lock:
                ok, err = _count["ok"], _count["err"]
            print(f"  t+{int(now - t0):4d}s  completed={ok:6d}  failed={err:5d}  "
                  f"(~{ok / max(1, now - t0):.0f} flows/s)", flush=True)
            if a.duration and now - t0 >= a.duration:
                break
    except KeyboardInterrupt:
        pass
    _stop.set()
    time.sleep(0.5)
    dur = time.time() - t0
    with _lock:
        ok, err = _count["ok"], _count["err"]
    print(f"\ndone: {ok} completed benign flows, {err} failed, in {dur:.0f}s "
          f"(~{ok / max(1, dur):.0f}/s). The completed count is roughly the benign flows "
          f"in the capture.", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
