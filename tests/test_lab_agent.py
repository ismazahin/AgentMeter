"""Live lab, Phase 3: the lab agent's orchestration (lab/agent.py), no Docker and no network.

The agent PULLS a claimed run, drives runner.LabRun, streams progress, uploads the four artifacts
to the single-use URLs the control plane handed out, and reports the run done. Every signed reply
can carry {"stop": true}; the agent must then stop and report the run stopped. These tests use a
fake control plane (records the signed posts) and a fake LabRun (writes the artifact files), so the
sequence of reports and uploads is checked without the lab itself.
"""
from __future__ import annotations

import importlib
import sys
import threading

import pytest

from agentmeter.config import PROJECT_ROOT

LAB = PROJECT_ROOT / "lab"


@pytest.fixture()
def agent():
    sys.path.insert(0, str(LAB))
    try:
        mod = importlib.import_module("agent")
        yield importlib.reload(mod)
    finally:
        sys.path.remove(str(LAB))


class FakeControl:
    """Records every signed report; `reply` is returned from each one (used to inject the stop)."""

    def __init__(self, reply=None):
        self.posts: list[dict] = []
        self.reply = reply or {}
        self.states: list[str] = []

    def to(self, url, path, payload, timeout=30):
        self.posts.append(payload)
        return 200, self.reply

    def pending(self, state):
        self.states.append(state)
        return 0

    def register(self, stopping=False):
        return 200, {}


def fake_run_factory(tmp_path, *, status="complete", error=None, raises=None, writes=True):
    """Build a drop-in for runner.LabRun that writes the four artifacts and returns a manifest."""
    class FakeRun:
        def __init__(self, attacks, length_min, purpose="benchmark", on_event=None, stop=None, **kw):
            self.attacks, self.length_min, self.purpose = attacks, length_min, purpose
            self.on_event = on_event or (lambda e: None)
            self.stop = stop or threading.Event()
            self.run_id = "lab_20261207_120000_abcd"
            self.dir = tmp_path
            if writes:
                for n in ("capture.pcap", "nginx_access.json", "eve.json", "manifest.json"):
                    (tmp_path / n).write_bytes(n.encode())

        def run(self):
            self.on_event({"stage": "attack", "message": "Port Scan window opened"})
            if raises:
                raise raises
            if self.stop.is_set():
                return {"status": "stopped"}
            return {"status": status, "error": error, "lab_run_id": self.run_id}
    return FakeRun


def make_job():
    names = ("capture.pcap", "nginx_access.json", "eve.json", "manifest.json")
    return {
        "job_id": "f" * 32, "attacks": ["port_scan"], "length_min": 4, "purpose": "benchmark",
        "uploads": {n: f"http://store.test/upload/{n}" for n in names},
        "report_url": "http://cp.test/api/lab/jobs/" + "f" * 32 + "/events",
        "report_path": "/api/lab/jobs/" + "f" * 32 + "/events",
    }


def test_sign_is_stable_lowercase_hex(agent):
    s = agent.sign("secret-0123456789", "POST", "/api/lab/claim", "1700000000", b"{}")
    assert s == agent.sign("secret-0123456789", "POST", "/api/lab/claim", "1700000000", b"{}")
    assert len(s) == 64 and s == s.lower()
    assert s != agent.sign("secret-0123456789", "POST", "/api/lab/claim", "1700000001", b"{}")  # ts matters


def test_happy_path_uploads_and_reports_done(agent, tmp_path, monkeypatch):
    puts: list[tuple[str, int]] = []
    monkeypatch.setattr(agent, "_put", lambda url, data, ct: puts.append((url, len(data))))
    monkeypatch.setattr(agent.runner, "LabRun", fake_run_factory(tmp_path))
    ctrl = FakeControl()

    assert agent.run_job(ctrl, make_job()) == "done"

    kinds = [next(iter(p)) for p in ctrl.posts]
    assert "event" in kinds and "uploading" in kinds
    assert kinds[-1] == "done"
    assert len(puts) == 4
    done = ctrl.posts[-1]["done"]
    assert set(done["artifacts"]) == {"capture.pcap", "nginx_access.json", "eve.json", "manifest.json"}
    assert done["lab_run_id"] == "lab_20261207_120000_abcd"
    # every report carried the run id so the control plane can link the capture
    assert all(p.get("lab_run_id") == "lab_20261207_120000_abcd" for p in ctrl.posts)


def test_emergency_stop_is_obeyed(agent, tmp_path, monkeypatch):
    monkeypatch.setattr(agent, "_put", lambda *a: pytest.fail("a stopped run must upload nothing"))
    monkeypatch.setattr(agent.runner, "LabRun", fake_run_factory(tmp_path))
    ctrl = FakeControl(reply={"stop": True})          # the control plane says stop on the first report

    assert agent.run_job(ctrl, make_job()) == "stopped"
    assert ctrl.posts[-1] == {"stopped": True, "lab_run_id": "lab_20261207_120000_abcd"}


def test_a_crash_is_reported_as_failed(agent, tmp_path, monkeypatch):
    monkeypatch.setattr(agent, "_put", lambda *a: None)
    monkeypatch.setattr(agent.runner, "LabRun", fake_run_factory(tmp_path, raises=RuntimeError("docker is down")))
    ctrl = FakeControl()

    assert agent.run_job(ctrl, make_job()) == "failed"
    failed = ctrl.posts[-1]["failed"]
    assert failed["code"] == "lab_failed"
    assert "docker is down" in failed["error"]


def test_only_named_artifacts_are_uploaded(agent):
    assert agent.runner_artifact_names({"capture.pcap": "u", "manifest.json": "u"}) == ["capture.pcap", "manifest.json"]
