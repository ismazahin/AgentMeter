"""HTTP flood at a fixed request rate for a fixed time, inside the lab only.

Each request uses its own TCP connection, as a simple flood tool would. The rate is paced by a
single scheduler, so the load stays at the requested rate even if the server slows down (late
requests are dropped and counted rather than bunched together).

Hard limits: target inside 10.77.0.0/24, at most 300 requests a second, at most 120 seconds,
at most 32 workers. Prints a one-line JSON summary when done.
"""
from __future__ import annotations

import argparse
import http.client
import json
import queue
import sys
import threading
import time

from labnet import check_range, check_target  # lab/images/shared/labnet.py

MAX_RATE = 300
MAX_SECONDS = 120
MAX_WORKERS = 32


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--target", default="10.77.0.10")
    p.add_argument("--port", type=int, default=80)
    p.add_argument("--path", default="/")
    p.add_argument("--rate", type=float, default=200, help="requests per second")
    p.add_argument("--seconds", type=float, default=60)
    p.add_argument("--workers", type=int, default=16)
    a = p.parse_args(argv)
    check_target(a.target)
    check_range("port", a.port, 1, 65535)
    check_range("rate", a.rate, 1, MAX_RATE)
    check_range("seconds", a.seconds, 1, MAX_SECONDS)
    check_range("workers", a.workers, 1, MAX_WORKERS)
    if not a.path.startswith("/"):
        raise SystemExit("path must start with /")
    return a


def run(a: argparse.Namespace) -> dict:
    tickets: queue.Queue = queue.Queue(maxsize=a.workers * 2)
    stats = {"sent": 0, "ok": 0, "errors": 0, "skipped": 0}
    lock = threading.Lock()
    stop = threading.Event()

    def worker() -> None:
        while not stop.is_set() or not tickets.empty():
            try:
                tickets.get(timeout=0.2)
            except queue.Empty:
                continue
            try:
                conn = http.client.HTTPConnection(a.target, a.port, timeout=5)
                conn.request("GET", a.path, headers={"Connection": "close"})
                conn.getresponse().read()
                conn.close()
                key = "ok"
            except OSError:
                key = "errors"
            with lock:
                stats["sent"] += 1
                stats[key] += 1

    threads = [threading.Thread(target=worker, daemon=True) for _ in range(a.workers)]
    for t in threads:
        t.start()
    start = time.monotonic()
    interval = 1.0 / a.rate
    n = 0
    while True:
        due = start + n * interval
        if due - start >= a.seconds:
            break
        now = time.monotonic()
        if due > now:
            time.sleep(due - now)
        try:
            tickets.put_nowait(n)
        except queue.Full:
            stats["skipped"] += 1
        n += 1
    stop.set()
    for t in threads:
        t.join(timeout=6)
    stats["seconds"] = round(time.monotonic() - start, 2)
    stats["rate"] = a.rate
    return stats


def main(argv: list[str] | None = None) -> int:
    a = parse_args(argv)
    print(json.dumps(run(a)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
