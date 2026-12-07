"""The live-lab agent (docs/superpowers/specs/2026-12-07-live-lab-design.md, Phase 3).

It runs on the owner's laptop next to the Docker lab. It PULLS work from the control plane and
uploads the result, so nothing on the laptop is reachable from outside: no inbound port, no tunnel.

Every poll it registers (so the lab shows online), asks for a waiting run and, if there is one,
claims it, runs the Phase 2 runner (runner.LabRun), streams progress, uploads the four artifacts to
single-use Storage URLs the control plane handed out, and reports the run done. One run at a time.

The control plane answers every signed report with {"stop": true} once the owner has pressed the
emergency stop; the agent then stops every generator and reports the run stopped.

Signing: X-AM-Timestamp and X-AM-Signature = hex HMAC(LAB_SECRET, "POST\\n" + path + "\\n" + ts +
"\\n" + sha256(body)) over the ROUTE path (the control plane verifies over the same path).

  env: LAB_SECRET (required, at least 16 characters)
       AGENTMETER_CONTROL_PLANE_URL (the API's public base, e.g. https://host/functions/v1/agentmeter)
       LAB_POLL_S (15), LAB_AGENT_VERSION (a short build string)
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import logging
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))  # runner.py and labctl.py live beside this
import runner  # noqa: E402

log = logging.getLogger("lab-agent")

POLL_S = float(os.environ.get("LAB_POLL_S", "15"))
VERSION = os.environ.get("LAB_AGENT_VERSION", f"lab-{runner.LAB_VERSION}")
CONTENT_TYPE = {
    "capture.pcap": "application/vnd.tcpdump.pcap", "nginx_access.json": "application/x-ndjson",
    "eve.json": "application/x-ndjson", "manifest.json": "application/json",
}
UPLOAD_TIMEOUT_S = 300


def sign(secret: str, method: str, path: str, ts: str, body: bytes) -> str:
    msg = f"{method}\n{path}\n{ts}\n{hashlib.sha256(body).hexdigest()}".encode()
    return hmac.new(secret.encode(), msg, hashlib.sha256).hexdigest()


def _post_json(url: str, headers: dict, body: bytes, timeout: float = 30) -> tuple[int, dict]:
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read() or b"{}"
            try:
                return r.status, json.loads(raw)
            except ValueError:
                return r.status, {}
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {}
    except (OSError, ValueError) as e:
        return 0, {"error": str(e)}


def _put(url: str, data: bytes, content_type: str) -> None:
    """PUT one file to a single-use upload URL (Supabase Storage signed upload, or the dev store)."""
    req = urllib.request.Request(url, data=data, method="PUT",
                                 headers={"content-type": content_type, "x-upsert": "true"})
    with urllib.request.urlopen(req, timeout=UPLOAD_TIMEOUT_S) as r:
        if not 200 <= r.status < 300:
            raise OSError(f"upload answered HTTP {r.status}")


class Control:
    """The signed client for the control plane's lab routes. `post` is injectable for tests."""

    def __init__(self, base: str, secret: str, post: Optional[Callable] = None):
        self.base = base.rstrip("/")
        self.secret = secret
        self._post = post or _post_json

    def signed(self, path: str, payload: dict, timeout: float = 30) -> tuple[int, dict]:
        body = json.dumps(payload, default=str).encode()
        ts = str(int(time.time()))
        headers = {"content-type": "application/json", "X-AM-Timestamp": ts,
                   "X-AM-Signature": sign(self.secret, "POST", path, ts, body)}
        return self._post(self.base + path, headers, body, timeout)

    # the ROUTE path is what the control plane signs over; for report_url (an absolute URL) the
    # caller passes the matching report_path from the claimed job.
    def to(self, url: str, path: str, payload: dict, timeout: float = 30) -> tuple[int, dict]:
        body = json.dumps(payload, default=str).encode()
        ts = str(int(time.time()))
        headers = {"content-type": "application/json", "X-AM-Timestamp": ts,
                   "X-AM-Signature": sign(self.secret, "POST", path, ts, body)}
        return self._post(url, headers, body, timeout)

    def register(self, stopping: bool = False) -> tuple[int, dict]:
        return self.signed("/api/lab/register", {"stopping": True} if stopping else {"version": VERSION})

    def pending(self, state: str) -> int:
        st, d = self.signed("/api/lab/pending", {"state": state})
        return int(d.get("pending") or 0) if st == 200 else 0

    def claim(self) -> Optional[dict]:
        st, d = self.signed("/api/lab/claim", {})
        return d.get("job") if st == 200 else None


class JobReporter:
    """Reports one run's progress to the control plane (signed), and learns of the emergency stop
    from every reply. The run's threading.Event is set the moment the control plane says to stop."""

    def __init__(self, ctrl: Control, report_url: str, report_path: str, stop: threading.Event):
        self.ctrl, self.url, self.path, self.stop = ctrl, report_url, report_path, stop
        self.run_id: Optional[str] = None
        self._lock = threading.Lock()

    def send(self, body: dict, tries: int = 1) -> dict:
        if self.run_id and "lab_run_id" not in body:
            body = {**body, "lab_run_id": self.run_id}
        last: dict = {}
        for i in range(tries):
            with self._lock:
                st, last = self.ctrl.to(self.url, self.path, body)
            if isinstance(last, dict) and last.get("stop"):
                self.stop.set()
            if 200 <= st < 300:
                return last
            log.warning("report answered HTTP %s %s", st, last.get("error", ""))
            if i + 1 < tries:
                time.sleep(min(2 ** i, 10))
        return last

    def event(self, phase: str, message: str) -> None:
        self.send({"event": {"phase": phase, "message": message}})

    def keepalive(self) -> None:
        self.send({"keepalive": True})


def run_job(ctrl: Control, job: dict) -> str:
    """Run one claimed lab job to its final report. Returns the final status string."""
    attacks = list(job.get("attacks") or [])
    length_min = int(job["length_min"])
    purpose = job.get("purpose") or "benchmark"
    uploads: dict = job["uploads"]
    stop = threading.Event()
    rep = JobReporter(ctrl, job["report_url"], job["report_path"], stop)

    def on_event(e: dict) -> None:
        if rep.run_id is None:
            rep.run_id = getattr(lab_run, "run_id", None)
        rep.event(e.get("stage", ""), e.get("message", ""))

    lab_run = runner.LabRun(attacks, length_min, purpose=purpose, on_event=on_event, stop=stop)
    rep.run_id = lab_run.run_id

    # A small thread posts a keepalive each poll while the run proceeds: it keeps the run marked
    # alive during a quiet window and, above all, picks up the emergency stop within one poll.
    done = threading.Event()

    def poller() -> None:
        while not done.wait(POLL_S):
            rep.keepalive()
            ctrl.pending("running")                       # keeps the lab shown online during the run
    beat = threading.Thread(target=poller, name="lab-keepalive", daemon=True)
    beat.start()

    try:
        manifest = lab_run.run()
    except Exception as exc:  # noqa: BLE001 — report it, never crash the agent
        done.set()
        log.exception("the lab run failed")
        rep.send({"failed": {"error": f"{type(exc).__name__}: {exc}"[:600], "code": "lab_failed"}}, tries=5)
        return "failed"
    finally:
        done.set()

    status = manifest.get("status")
    if status == "stopped" or stop.is_set():
        rep.send({"stopped": True}, tries=5)
        return "stopped"
    if status != "complete":
        rep.send({"failed": {"error": (manifest.get("error") or "the lab run did not complete")[:600], "code": "lab_failed"}}, tries=5)
        return "failed"

    rep.send({"uploading": True})
    artifacts: dict = {}
    try:
        for name in runner_artifact_names(uploads):
            p = lab_run.dir / name
            data = p.read_bytes()
            _put(uploads[name], data, CONTENT_TYPE.get(name, "application/octet-stream"))
            artifacts[name] = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    except (OSError, KeyError) as exc:
        rep.send({"failed": {"error": f"uploading the capture failed: {exc}"[:600], "code": "lab_upload_failed"}}, tries=5)
        return "failed"
    rep.send({"done": {"artifacts": artifacts, "lab_run_id": lab_run.run_id}}, tries=5)
    return "done"


def runner_artifact_names(uploads: dict) -> list[str]:
    """The artifacts to upload: exactly the names the control plane handed out URLs for."""
    return [n for n in ("capture.pcap", "nginx_access.json", "eve.json", "manifest.json") if n in uploads]


def loop_once(ctrl: Control) -> bool:
    """One poll: register, then claim and run if there is work. Returns True if a run happened."""
    st, _ = ctrl.register()
    if st != 200:
        log.warning("register answered HTTP %s", st)
        return False
    job = ctrl.claim()
    if not job:
        return False
    log.info("claimed lab run %s: %s, %s min", job.get("job_id"), ", ".join(job.get("attacks") or []) or "normal traffic only", job.get("length_min"))
    status = run_job(ctrl, job)
    log.info("lab run %s finished: %s", job.get("job_id"), status)
    return True


def serve(ctrl: Control, stop: threading.Event) -> None:
    log.info("lab agent %s polling %s every %.0fs", VERSION, ctrl.base, POLL_S)
    while not stop.is_set():
        try:
            ran = loop_once(ctrl)
        except Exception:  # noqa: BLE001 — the loop must survive anything
            log.exception("a poll failed")
            ran = False
        if not ran:
            stop.wait(POLL_S)


def main(argv: Optional[list[str]] = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    ap = argparse.ArgumentParser(description="The AgentMeter live-lab agent (pulls work, uploads the capture).")
    ap.add_argument("--once", action="store_true", help="poll once for work, run it if there is any, then exit")
    args = ap.parse_args(argv)

    secret = os.environ.get("LAB_SECRET", "")
    if len(secret) < 16:
        print("LAB_SECRET is required (at least 16 characters)", file=sys.stderr)
        return 2
    base = (os.environ.get("AGENTMETER_CONTROL_PLANE_URL") or "").strip()
    if not base:
        print("AGENTMETER_CONTROL_PLANE_URL is required (the API's public base URL)", file=sys.stderr)
        return 2
    ctrl = Control(base, secret)

    if args.once:
        return 0 if loop_once(ctrl) else 0
    stop = threading.Event()
    try:
        serve(ctrl, stop)
    except KeyboardInterrupt:
        pass
    finally:
        log.info("going offline")
        try:
            ctrl.register(stopping=True)
        except Exception:  # noqa: BLE001
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
