"""Normal lab traffic: people browsing the shop, logging in, and an admin using SSH.

Each "visit" opens one keep-alive connection to Nginx and loads a page plus a few of its
assets or API calls, then pauses for a human-like think time. Now and then a visitor tries to
log in (with a right or a mistyped password), and now and then an admin logs in over SSH and
runs one command. The seed makes a run repeatable.

Hard limits: targets inside 10.77.0.0/24, at most 600 seconds, think time at least 0.3 s.
Prints a one-line JSON summary when done.
"""
from __future__ import annotations

import argparse
import http.client
import json
import random
import sys
import time

from labnet import check_range, check_target  # lab/images/shared/labnet.py

MAX_SECONDS = 600
SEARCH_WORDS = ["apple", "juice", "banana", "lemon", "melon", "carrot", "eggfruit", "orange",
                "raspberry", "strawberry", "tshirt", "sticker", "mug", "card", "hoodie"]
PAGES = [
    ["/", "/rest/admin/application-version", "/rest/languages", "/api/Quantitys/"],
    ["/rest/products/search?q={word}", "/api/Products/{pid}"],
    ["/api/Products/{pid}", "/rest/products/{pid}/reviews"],
    ["/assets/public/images/products/apple_juice.jpg", "/assets/i18n/en.json"],
    ["/rest/products/search?q=", "/api/Challenges/?name=Score%20Board"],
]
SHOP_USERS = [("jim@juice-sh.op", "ncc-1701"), ("bender@juice-sh.op", "OhG0dPlease1nsertLiquor!")]
SSH_COMMANDS = ["uptime", "df -h /", "ls -la", "whoami", "cat /etc/hostname"]


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--web", default="10.77.0.10")
    p.add_argument("--ssh", default="10.77.0.12")
    p.add_argument("--ssh-user", default="labuser")
    p.add_argument("--ssh-password", default="sunshine-lab-77")
    p.add_argument("--seconds", type=float, default=60)
    p.add_argument("--seed", type=int, default=7)
    p.add_argument("--think-min", type=float, default=0.5)
    p.add_argument("--think-max", type=float, default=4.0)
    p.add_argument("--ssh-every", type=float, default=45, help="mean seconds between SSH logins, 0 = never")
    a = p.parse_args(argv)
    check_target(a.web)
    check_target(a.ssh)
    check_range("seconds", a.seconds, 1, MAX_SECONDS)
    check_range("think-min", a.think_min, 0.3, 60)
    check_range("think-max", a.think_max, a.think_min, 120)
    return a


def visit(rng: random.Random, host: str) -> tuple[int, int]:
    """One visitor page view on one keep-alive connection. Returns (requests, errors)."""
    paths = [x.format(word=rng.choice(SEARCH_WORDS), pid=rng.randint(1, 30)) for x in rng.choice(PAGES)]
    reqs = errs = 0
    try:
        conn = http.client.HTTPConnection(host, 80, timeout=10)
        for path in paths:
            conn.request("GET", path, headers={"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0",
                                               "Accept-Language": "en-GB,en;q=0.8"})
            conn.getresponse().read()
            reqs += 1
            time.sleep(rng.uniform(0.05, 0.4))
        if rng.random() < 0.15:
            email, pw = rng.choice(SHOP_USERS)
            if rng.random() < 0.3:
                pw = pw[:-1]  # a mistyped password now and then
            body = json.dumps({"email": email, "password": pw})
            conn.request("POST", "/rest/user/login", body=body,
                         headers={"Content-Type": "application/json",
                                  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0"})
            conn.getresponse().read()
            reqs += 1
        conn.close()
    except OSError:
        errs += 1
    return reqs, errs


def ssh_login(rng: random.Random, a: argparse.Namespace) -> bool:
    import paramiko  # only the benign image has it

    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        client.connect(a.ssh, username=a.ssh_user, password=a.ssh_password, timeout=10,
                       allow_agent=False, look_for_keys=False)
        _, out, _ = client.exec_command(rng.choice(SSH_COMMANDS), timeout=10)
        out.read()
        time.sleep(rng.uniform(0.5, 3))
        return True
    except Exception:  # noqa: BLE001 - any SSH failure is just counted
        return False
    finally:
        client.close()


def run(a: argparse.Namespace) -> dict:
    rng = random.Random(a.seed)
    stats = {"visits": 0, "requests": 0, "errors": 0, "ssh_logins": 0, "ssh_errors": 0}
    end = time.monotonic() + a.seconds
    next_ssh = time.monotonic() + (rng.expovariate(1 / a.ssh_every) if a.ssh_every > 0 else float("inf"))
    while time.monotonic() < end:
        if time.monotonic() >= next_ssh:
            stats["ssh_logins" if ssh_login(rng, a) else "ssh_errors"] += 1
            next_ssh = time.monotonic() + rng.expovariate(1 / a.ssh_every)
        else:
            r, e = visit(rng, a.web)
            stats["visits"] += 1
            stats["requests"] += r
            stats["errors"] += e
        time.sleep(min(rng.uniform(a.think_min, a.think_max), max(0.0, end - time.monotonic())))
    return stats


def main(argv: list[str] | None = None) -> int:
    print(json.dumps(run(parse_args(argv))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
