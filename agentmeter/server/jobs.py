"""Benchmark JOBS (web service, Phase 40): run a benchmark session in the
background, persistently, so it outlives the browser and the server process.

The job layer only WRAPS the existing session code: a job's work is exactly
`session.benchmark.run_session(run_dir, models, ...)` — the Phase 38 runner
(sequential subprocess-per-model `run_full`, instrumentation, SAW, comparison).
Nothing about how a benchmark is computed changes here.

Phase 43b adds a second job KIND on the same layer: "prepare" (download or take
an uploaded raw file, then prepare.py turns it into a prepared set). Both kinds
share the one worker thread, so the single-job lock covers ingestion too.
Jobs without a "kind" are benchmark jobs (records from before Phase 43b).

Design (kept deliberately simple):
  * Store: one JSON file per job in results/jobs/<job_id>.json, written
    atomically (temp file + os.replace), so a crash never leaves a torn record.
  * Single-job lock: ONE background worker thread runs jobs one at a time from
    a FIFO queue (GPU/VRAM safety). A create while busy is accepted as "queued".
  * Status: queued -> running -> done | failed | interrupted | stopped.
  * Stop: a user stops a queued job (it never starts) or a running one (the current model's
    worker process is terminated; a prepare stops at its next progress step). A stopped job is
    final: never scored, never uploaded as a session; "benchmark these flows again" restarts.
  * Restart: a new JobManager re-reads the store. A job left "running" by a dead
    process becomes "interrupted" (resumable); "queued" jobs are re-queued in
    creation order.
  * Resume: re-queues an interrupted/failed job. run_full resumes the incomplete
    run in that session.db per scenario (completed flows are skipped).
  * Progress: derived live from the run's own session.db (completed scenarios
    per model vs flows x models), so it is correct even after a restart.
  * No GPU: a job whose provider needs the GPU (hf with require_gpu) is
    rejected at create time with a clear error, never silently run on CPU.
"""
from __future__ import annotations

import json
import logging
import os
import queue
import re
import secrets
import shutil
import sqlite3
import threading
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

from .. import telemetry
from . import gpulock
from ..config import PROJECT_ROOT, load_config

# AGENTMETER_RESULTS_DIR moves jobs + prepared sets elsewhere (persistent disk; local walk-throughs)
DEFAULT_RESULTS_ROOT = Path(os.environ.get("AGENTMETER_RESULTS_DIR") or PROJECT_ROOT / "results")
DEFAULT_JOBS_DIR = DEFAULT_RESULTS_ROOT / "jobs"
RUN_ROOTS = ("csv_runs", "pcap_runs")
CONFIGS_DIR = PROJECT_ROOT / "configs"

TERMINAL = ("done", "failed", "interrupted", "stopped")
STOPPABLE = ("queued", "running")
RESUMABLE = ("interrupted", "failed")
# Phase 47: new job ids carry 128 random bits (secrets.token_hex(16)), so a job's status page can
# stay open by id; ids from before Phase 47 (24 random bits) are still read, but only with a token.
_JOB_ID = re.compile(r"^job_[0-9]{8}_[0-9]{6}_([0-9a-f]{6}|[0-9a-f]{32})$")
_STRONG_JOB_ID = re.compile(r"^job_[0-9]{8}_[0-9]{6}_[0-9a-f]{32}$")
_RUN_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")


class JobStopped(RuntimeError):
    """Raised inside a job's work when a user stopped it."""


def _default_stop_runner() -> None:
    from ..run.runner import request_stop
    request_stop()


def _default_clear_stop() -> None:
    from ..run.runner import clear_stop
    clear_stop()


class JobError(ValueError):
    """A job request is invalid. `code` is a stable machine-readable reason."""

    def __init__(self, message: str, code: str = "bad_request", status: int = 400):
        super().__init__(message)
        self.code = code
        self.status = status


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _order(job: dict[str, Any]) -> tuple:
    """Creation order: nanosecond stamp (same-second jobs stay FIFO), then id."""
    return (int(job.get("created_ns") or 0), job.get("created_at", ""), job["job_id"])


def _new_job_id() -> str:
    return f"job_{datetime.now(timezone.utc):%Y%m%d_%H%M%S}_{secrets.token_hex(16)}"


def strong_job_id(job_id: str) -> bool:
    """True for ids with 128 random bits (Phase 47+): safe to serve status by id alone."""
    return bool(_STRONG_JOB_ID.match(job_id or ""))


def default_gpu_available() -> bool:
    try:
        import torch

        return bool(torch.cuda.is_available())
    except Exception:
        return False


# ---------------------------------------------------------------------------
# Default work + progress: thin wrappers over the existing session code
# ---------------------------------------------------------------------------
def explain_after_done(job: dict[str, Any]) -> str:
    """The explainer for a scored session, before it is marked done (the results open with it).
    Runs on the job worker, so it still holds the machine: nothing is measured beside it."""
    from ..session.explain import explain_session
    res = json.loads(Path(job["result_path"]).read_text(encoding="utf-8"))
    real = (job.get("effective_provider") or job.get("provider")) == "hf"
    telemetry.emit("explain", "Results are ready. Writing the explanation from this session's results.")
    ex = explain_session(res, job["run_dir"], real=real)
    telemetry.emit("explained", {"ok": "Explanation written.", "partial": "Explanation written; some parts use the standard text.",
                                 "stopped": "Explanation stopped by a user; the standard text is shown where it is missing.",
                                 "skipped": "No explanation written (" + str(ex.get("reason") or "") + ").",
                                 "failed": "The explanation could not be written; the standard text is shown."}.get(ex.get("status"), "Explanation step finished."))
    return str(ex.get("status") or "skipped")


def run_benchmark_job(job: dict[str, Any]) -> str:
    """A job's work: the Phase 38 session, unchanged. Returns the results path."""
    from ..session.benchmark import RESULTS_JSON, run_session

    run_session(job["run_dir"], job["models"], base_config=job.get("base_config"),
                provider=job.get("provider"), fresh=False, environment=job.get("environment"),
                run_id=job.get("run_id"), ids=job.get("ids"), precision=job.get("precision"),
                agents=job.get("agents"), experiment=job.get("experiment"),
                explain=False,          # the results are shown at once; the explanation follows (explain_after_done)
                sample=job.get("sample"))
    # Sessions on one prepared set share its folder, and run_session always writes
    # <run_dir>/session_results.json: keep this session's own copy, so a later run on the same
    # flows never replaces these results (they are what this job reports, uploads and prints).
    shared = Path(job["run_dir"]) / RESULTS_JSON
    own = shared.with_name(f"session_results_{job['job_id']}.json")
    shutil.copyfile(shared, own)
    return str(own)


def _default_verify_runner(model: str) -> dict:
    from .model_store import verify_model
    return verify_model(model)


def run_prepare_job(job: dict[str, Any], report: Callable[..., None]) -> str:
    """A prepare job's work: download (URL source) if not done yet, then the
    existing ingestion via prepare.prepare_file. Returns the prepared-set id."""
    from .prepare import prepare_file
    from .urlfetch import download

    src = dict(job["source"])
    lim = job["limits"]
    path = Path(src["path"]) if src.get("path") else None
    if src["kind"] == "url" and (path is None or not path.exists()):
        report(phase="downloading", bytes=0, total=None, message="connecting")
        d = download(src["url"], Path(job["uploads_dir"]), max_bytes=lim["max_url_download_bytes"],
                     timeout_s=lim["url_timeout_s"], progress=report, stem=job["name"])
        src.update(path=str(d.path), filename=d.filename, size_bytes=d.size_bytes, sha256=d.sha256,
                   final_url=d.final_url, content_type=d.content_type, redirects=d.redirects,
                   detected=d.detected)
        report(source=src)                       # persisted: a resume does not re-download
        path = d.path
    public = {k: src.get(k) for k in ("kind", "filename", "url", "final_url", "size_bytes", "sha256",
                                       "content_type", "redirects") if src.get(k) is not None}
    return prepare_file(path, source=public, results_root=Path(job["results_root"]), name=job["name"],
                        max_flows=int(job["max_flows"]), other_attack=bool(job["other_attack"]),
                        limits=lim, progress=report, environment=job.get("environment"))


def session_progress(job: dict[str, Any]) -> dict[str, Any]:
    """Completed scenarios per model, read-only from the run's session.db (latest run)."""
    from ..session.benchmark import SESSION_DB

    models = list(job["models"])
    if not job.get("run_dir"):                      # Phase 46: still waiting for its prepare step
        return {"completed": 0, "total": 0, "per_model": {m: 0 for m in models}, "current_model": None,
                "percent": 0.0, "phase": "waiting for data"}
    total_flows = _triaged_flows(Path(job["run_dir"])) or int(job.get("n_flows") or 0)
    per_model = {m: 0 for m in models}
    db = Path(job["run_dir"]) / SESSION_DB
    if db.exists():
        try:
            con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2)
            try:
                # this job's own run; jobs from before runs were owned: the latest run
                row = ((job["run_id"],) if job.get("run_id") else
                       con.execute("SELECT run_id FROM runs ORDER BY started_at DESC, rowid DESC "
                                   "LIMIT 1").fetchone())
                if row:
                    for model, n in con.execute(
                            "SELECT model, COUNT(*) FROM scenario_results WHERE run_id=? AND "
                            "status='complete' GROUP BY model", (row[0],)):
                        for m in models:            # DB label is the model id, or mock:<id>
                            if model in (m, f"mock:{m}"):
                                per_model[m] = int(n)
            finally:
                con.close()
        except sqlite3.Error:
            pass                                    # DB being created/locked: report what we have
    completed = sum(per_model.values())
    total = total_flows * len(models)
    current = next((m for m in models if per_model[m] < total_flows), None)
    return {"completed": completed, "total": total, "per_model": per_model,
            "flows_per_model": total_flows, "n_models": len(models),
            "model_index": (models.index(current) + 1) if current else None,
            "current_model": current if job.get("status") == "running" else None,
            "all_flows_done": bool(total) and completed >= total,
            "percent": round(100.0 * completed / total, 1) if total else 0.0}


def _triaged_flows(run_dir: Path) -> int:
    """The flows each model runs: the session's scenario list, written after the IDS gate (only the
    flows it flags), so it can be fewer than the prepared set's. 0 until it exists."""
    from ..session.benchmark import SCENARIOS_CSV
    try:
        with open(run_dir / SCENARIOS_CSV, encoding="utf-8") as f:
            return max(0, sum(1 for _ in f) - 1)
    except OSError:
        return 0


# ---------------------------------------------------------------------------
# Job manager
# ---------------------------------------------------------------------------
class JobManager:
    def __init__(self, jobs_dir: str | Path = DEFAULT_JOBS_DIR,
                 results_root: str | Path = DEFAULT_RESULTS_ROOT,
                 runner: Callable[[dict], str] = run_benchmark_job,
                 progress_fn: Callable[[dict], dict] = session_progress,
                 prepare_runner: Callable[[dict, Callable], str] = run_prepare_job,
                 gpu_available: Callable[[], bool] = default_gpu_available,
                 autostart: bool = True,
                 stop_runner: Callable[[], None] = _default_stop_runner,
                 clear_stop: Callable[[], None] = _default_clear_stop,
                 model_preparer: Optional[Callable[[dict, Callable], Any]] = None,
                 verify_runner: Optional[Callable[[str], dict]] = None,
                 explainer: Optional[Callable[[dict], str]] = explain_after_done):
        self.jobs_dir = Path(jobs_dir)
        self.explainer = explainer                         # after a session is done (its results show at once)
        # downloads extra models on first use (real GPU); None = model_store.ensure_job_models
        self.model_preparer = model_preparer
        self.verify_runner = verify_runner                # 4-bit test-load; None = model_store.verify_model
        self.stop_runner = stop_runner
        self.clear_stop = clear_stop
        self._stopping: set[str] = set()            # running jobs a user asked to stop
        self.results_root = Path(results_root)
        self.runner = runner
        self.progress_fn = progress_fn
        self.prepare_runner = prepare_runner
        self.gpu_available = gpu_available
        self._lock = threading.RLock()
        self._queue: "queue.Queue[str]" = queue.Queue()
        self._worker: Optional[threading.Thread] = None
        self._autostart = autostart
        self.on_event: Optional[Callable[[dict, bool], None]] = None
        self._recover()

    # --- store -------------------------------------------------------------------
    def _path(self, job_id: str) -> Path:
        if not _JOB_ID.match(job_id or ""):
            raise JobError(f"no such job: {job_id!r}", "not_found", 404)
        return self.jobs_dir / f"{job_id}.json"

    def _save(self, job: dict[str, Any]) -> None:
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        job["updated_at"] = _now()
        path = self._path(job["job_id"])
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(job, indent=2), encoding="utf-8")
        os.replace(tmp, path)                       # atomic on POSIX/NTFS

    def _load(self, job_id: str) -> dict[str, Any]:
        path = self._path(job_id)
        if not path.exists():
            raise JobError(f"no such job: {job_id}", "not_found", 404)
        return json.loads(path.read_text(encoding="utf-8"))

    def _update(self, job_id: str, **fields) -> dict[str, Any]:
        with self._lock:
            job = self._load(job_id)
            before = job.get("status")
            job.update(fields)
            self._save(job)
        if "status" in fields and fields["status"] != before:
            self._emit(job)
        return job

    def _emit(self, job: dict[str, Any], created: bool = False) -> None:
        """Phase 47: tell the control plane (on_event, set by scripts/serve.py) about a new job or
        a status change. Best effort and non-blocking: a slow or offline control plane never
        affects a job."""
        cb = self.on_event
        if cb is None:
            return
        try:
            cb(dict(job), created)
        except Exception:  # noqa: BLE001
            pass

    def _all(self) -> list[dict[str, Any]]:
        if not self.jobs_dir.exists():
            return []
        # Parsed records are cached by (mtime, size): a file is re-read only after _save replaced it,
        # so listing the queue does not re-parse every job each time (the files stay the truth).
        cache = self.__dict__.setdefault("_parsed", {})
        jobs, seen = [], set()
        for p in self.jobs_dir.glob("job_*.json"):
            try:
                st = p.stat()
                key = (st.st_mtime_ns, st.st_size)
                hit = cache.get(p.name)
                if hit is None or hit[0] != key:
                    hit = (key, json.loads(p.read_text(encoding="utf-8")))
                    cache[p.name] = hit
                seen.add(p.name)
                jobs.append(dict(hit[1]))                     # a copy: callers may change top-level fields
            except (OSError, ValueError):
                continue
        for gone in set(cache) - seen:
            cache.pop(gone, None)
        return sorted(jobs, key=_order)

    def _recover(self) -> None:
        """Startup: running -> interrupted (process died); re-queue queued jobs (FIFO)."""
        for job in self._all():
            if job["status"] == "running" and job.get("explanation") == "writing" and job.get("result_path") \
                    and Path(job["result_path"]).is_file():
                # scored already; only the written explanation was cut short: the session is done
                # (the control plane gets it on the next heartbeat, cp_uploaded is unset)
                self._update(job["job_id"], status="done", finished_at=_now(), explanation="interrupted",
                             final_progress=self.progress_fn(job), stop_requested=False,
                             message="done — results ready; the explanation was cut short by a server restart")
            elif job["status"] == "running":
                self._update(job["job_id"], status="interrupted", finished_at=_now(),
                             message="the server stopped while this job was running; "
                                     "resume to continue from the last completed flow")
            elif job["status"] == "queued":
                self._enqueue(job["job_id"])

    # --- validation ----------------------------------------------------------------
    def resolve_run(self, run: str | Path) -> Path:
        """A run name ('csv_runs/<name>', 'pcap_runs/<name>' or '<name>') under the
        results root, or an existing directory path (Python API)."""
        s = str(run or "").strip().strip("/")
        if not s:
            raise JobError("missing 'run' (e.g. csv_runs/<name>)", "run_missing", 400)
        parts = s.split("/")
        if len(parts) == 2 and parts[0] in RUN_ROOTS and _RUN_NAME.match(parts[1]):
            cands = [self.results_root / parts[0] / parts[1]]
        elif len(parts) == 1 and _RUN_NAME.match(parts[0]):
            cands = [self.results_root / r / parts[0] for r in RUN_ROOTS]
        else:
            raise JobError(f"invalid run name {s!r} (use csv_runs/<name> or pcap_runs/<name>)",
                           "bad_request", 400)
        for c in cands:
            if (c / "input.json").exists():
                return c.resolve()
        raise JobError(f"prepared run not found: {s} (ingest the file first)", "run_missing", 404)

    def _base_config(self, name: Optional[str]) -> Optional[str]:
        """None (config.yaml), a file name in configs/ ('run_full_l4.yaml' or
        'configs/run_full_l4.yaml'), or an absolute path (Python API only)."""
        if not name:
            return None
        p = Path(name)
        if not p.is_absolute():
            p = PROJECT_ROOT / "config.yaml" if p.name == "config.yaml" else CONFIGS_DIR / p.name
        if not p.is_file() or p.suffix not in (".yaml", ".yml"):
            raise JobError(f"unknown base config {name!r} (use a file in configs/)", "bad_request", 400)
        return str(p)

    def _lab_default_config(self, run_dir: str | Path) -> Optional[str]:
        """A live-lab prepared set (input_role lab_pcap) uses configs/lab.yaml: its own class
        scheme, MITRE map, triage policy and severity. None for any other set."""
        try:
            meta = json.loads((Path(run_dir) / "input.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return "lab.yaml" if meta.get("input_role") == "lab_pcap" else None

    def _config_for(self, run_dir: str | Path, base_config: Optional[str]) -> Optional[str]:
        """The config path a benchmark of this prepared set runs with. A lab set needs a config with
        the lab's classes: a real-GPU server passes its study config (run_full_l4.yaml) for every
        job, and with those five classes the models could never answer Web Attack or HTTP Flood."""
        path, lab = self._base_config(base_config), self._lab_default_config(run_dir)
        if lab and (path is None or load_config(path).get("class_scheme") != "lab-6"):
            return self._base_config(lab)
        return path

    def validate(self, run_dir: Path, models: list[str], provider: Optional[str],
                 base_config: Optional[str]) -> dict[str, Any]:
        from ..ingest.unified import InputContractError, load_input_run
        from ..session.benchmark import SessionError, validate_models

        try:
            models = validate_models(models or [])
        except SessionError as e:
            code = "too_many_models" if "at most" in str(e) else "bad_models"
            raise JobError(str(e), code, 400) from e
        if provider not in (None, "mock", "hf"):
            raise JobError(f"unknown provider {provider!r} (mock | hf)", "bad_request", 400)
        try:
            meta = load_input_run(run_dir).metadata
        except (InputContractError, FileNotFoundError, OSError, ValueError) as e:
            raise JobError(f"prepared run is not usable: {e}", "run_missing", 404) from e
        cfg = load_config(base_config)
        eff_provider = provider or cfg.get("model.provider")
        if eff_provider == "hf" and not self.gpu_available():
            raise JobError("no GPU available: real models need a CUDA GPU (require_gpu) — this job "
                           "will not fall back to CPU. Run on a GPU host (e.g. Colab A100).",
                           "no_gpu", 503)
        return {"models": models, "provider": eff_provider,
                "n_flows": int(meta.get("rows_selected") or 0),
                "evaluation_mode": meta.get("evaluation_mode"),
                "class_scheme": (meta.get("class_scheme") or {}).get("name")}

    # --- Phase 47: who created a prepared set (free follow-up benchmark check) ------------
    def record_set_grant(self, set_id: str, meta: dict[str, Any]) -> None:
        d = self.jobs_dir / "set_grants"
        d.mkdir(parents=True, exist_ok=True)
        (d / (set_id.replace("/", "__") + ".json")).write_text(json.dumps(meta), encoding="utf-8")

    def set_grant(self, set_id: str) -> Optional[dict[str, Any]]:
        """{user, grant_jti} of the import or prepare job that created this prepared set."""
        p = self.jobs_dir / "set_grants" / (str(set_id).replace("/", "__") + ".json")
        if _RUN_NAME.match(p.stem.replace("__", "")) and p.is_file():
            try:
                return json.loads(p.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return None
        for j in self._all():
            if j.get("kind") == "prepare" and j.get("prepared") == set_id and j.get("grant_jti"):
                return {"user": j.get("user"), "grant_jti": j["grant_jti"]}
        return None

    # --- public API ------------------------------------------------------------------
    def create_job(self, run: Optional[str | Path], models: list[str], provider: Optional[str] = None,
                   base_config: Optional[str] = None,
                   environment: Optional[dict[str, Any]] = None,
                   after_prepare: Optional[str] = None,
                   meta: Optional[dict[str, Any]] = None, ids: Any = None) -> dict[str, Any]:
        """Validate, persist as 'queued', enqueue; returns immediately.

        Phase 46: `after_prepare=<prepare job id>` queues the benchmark BEHIND that prepare
        job (one wizard = one session): the single FIFO worker runs the prepare first, and
        this job picks up its prepared set when it starts."""
        if after_prepare and not run:
            return self._create_chained(after_prepare, models, provider, base_config, environment, meta, ids)
        run_dir = Path(run).resolve() if Path(str(run)).is_absolute() else self.resolve_run(run)
        if not (run_dir / "input.json").exists():
            raise JobError(f"prepared run not found: {run_dir}", "run_missing", 404)
        cfg_path = self._config_for(run_dir, base_config)
        v = self.validate(run_dir, models, provider, cfg_path)
        job = {
            "job_id": _new_job_id(), "status": "queued",
            "run_dir": str(run_dir), "run_name": f"{run_dir.parent.name}/{run_dir.name}",
            "models": v["models"], "provider": provider, "effective_provider": v["provider"],
            "base_config": cfg_path, "n_flows": v["n_flows"],
            "evaluation_mode": v["evaluation_mode"], "class_scheme": v["class_scheme"],
            "created_at": _now(), "created_ns": time.time_ns(),   # FIFO order key
            "started_at": None, "finished_at": None,
            "attempts": 0, "message": "queued", "error": None, "result_path": None,
            "non_validated": True, "environment": environment, "ids": ids, **(meta or {}),
        }
        return self._created(job)

    def events_path(self, job_id: str) -> Path:
        """The job's live telemetry (agentmeter/telemetry.py), beside its JSON file."""
        return self.jobs_dir / f"{job_id}.events.jsonl"

    def _created(self, job: dict[str, Any]) -> dict[str, Any]:
        if job.get("kind", "benchmark") == "benchmark":
            # Sessions on one prepared set share its session.db: each owns its run, so a later
            # session never resumes (or is blocked by) an earlier session's unfinished run.
            job.setdefault("run_id", "run_" + job["job_id"][len("job_"):])
        with self._lock:
            self._save(job)
            if job.get("kind", "benchmark") == "benchmark":
                telemetry.emit("queued", f"Queued: {len(job.get('models') or [])} model(s); one benchmark runs on the GPU at a time.",
                               path=self.events_path(job["job_id"]), models=job.get("models"))
            self._enqueue(job["job_id"])
        self._emit(job, created=True)
        return self.get(job["job_id"])

    def _create_chained(self, prep_id: str, models: list[str], provider: Optional[str],
                        base_config: Optional[str], environment: Optional[dict[str, Any]],
                        meta: Optional[dict[str, Any]] = None, ids: Any = None) -> dict[str, Any]:
        prep = self._load(prep_id)
        if prep.get("kind") != "prepare":
            raise JobError(f"{prep_id} is not a data-preparation job", "bad_request", 400)
        if prep["status"] == "done" and prep.get("prepared"):
            return self.create_job(prep["prepared"], models, provider, base_config, environment, meta=meta, ids=ids)
        if prep["status"] in ("failed", "interrupted", "stopped"):
            raise JobError(f"the data preparation {prep['status']}: {prep.get('error') or prep.get('message')}",
                           "prepare_failed", 409)
        from ..session.benchmark import SessionError, validate_models
        try:
            models = validate_models(models or [])
        except SessionError as e:
            raise JobError(str(e), "too_many_models" if "at most" in str(e) else "bad_models", 400) from e
        if provider not in (None, "mock", "hf"):
            raise JobError(f"unknown provider {provider!r} (mock | hf)", "bad_request", 400)
        cfg_path = self._base_config(base_config)
        eff = provider or load_config(cfg_path).get("model.provider")
        if eff == "hf" and not self.gpu_available():
            raise JobError("no GPU available: real models need a CUDA GPU (require_gpu) — this job "
                           "will not fall back to CPU.", "no_gpu", 503)
        job = {
            "job_id": _new_job_id(), "status": "queued", "after_prepare": prep_id,
            "run_dir": None, "run_name": prep.get("run_name"),
            "models": models, "provider": provider, "effective_provider": eff,
            "base_config": cfg_path, "n_flows": None, "evaluation_mode": None, "class_scheme": None,
            "created_at": _now(), "created_ns": time.time_ns(),
            "started_at": None, "finished_at": None,
            "attempts": 0, "message": "queued — waiting for the data to be prepared", "error": None,
            "result_path": None, "non_validated": True, "environment": environment, "ids": ids, **(meta or {}),
        }
        return self._created(job)

    def _resolve_chained(self, job: dict[str, Any]) -> dict[str, Any]:
        """At run time: take the prepared set of the prepare job this benchmark waited for."""
        prep = self._load(job["after_prepare"])
        if prep["status"] != "done" or not prep.get("prepared"):
            raise JobError(f"the data preparation {prep['status']}: "
                           f"{prep.get('error') or prep.get('message') or 'not finished'}", "prepare_failed", 409)
        run_dir = self.resolve_run(prep["prepared"])
        base = self._config_for(run_dir, job.get("base_config"))
        v = self.validate(run_dir, job["models"], job.get("provider"), base)
        return self._update(job["job_id"], run_dir=str(run_dir), run_name=f"{run_dir.parent.name}/{run_dir.name}",
                            base_config=base, n_flows=v["n_flows"], evaluation_mode=v["evaluation_mode"],
                            class_scheme=v["class_scheme"])

    def create_verify_job(self, model: str, *, environment: Optional[dict] = None,
                          meta: Optional[dict] = None) -> dict[str, Any]:
        """Admin: a 4-bit test-load of one catalog model on this GPU (downloads it first if needed).
        Queued like a benchmark, so it never shares the GPU with one."""
        if not self.gpu_available():
            raise JobError("4-bit verification needs the GPU (this server has none)", "no_gpu", 503)
        job = {"job_id": _new_job_id(), "kind": "verify_model", "status": "queued", "model": model,
               "models": [model], "provider": "hf", "created_at": _now(), "created_ns": time.time_ns(),
               "started_at": None, "finished_at": None, "attempts": 0, "message": "queued",
               "error": None, "result_path": None, "environment": environment, **(meta or {})}
        return self._created(job)

    def create_prepare_job(self, source: dict[str, Any], *, name: str, max_flows: int,
                           other_attack: bool, limits: dict[str, Any],
                           environment: Optional[dict[str, Any]] = None,
                           meta: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        """Queue a Prepare job. `source` is {"kind": "upload", "path", "filename",
        "size_bytes", "sha256"} (already saved) or {"kind": "url", "url"}."""
        if source.get("kind") not in ("upload", "url"):
            raise JobError("source must be an upload or a URL", "bad_request", 400)
        if source["kind"] == "upload" and not Path(source.get("path") or "").is_file():
            raise JobError("the uploaded file was not saved", "invalid_file", 400)
        if source["kind"] == "url":
            from .urlfetch import UrlImportError, check_url, test_loopback_allowed
            try:
                check_url(source.get("url"), test_loopback_allowed())
            except UrlImportError as e:
                raise JobError(str(e), e.code, e.status) from e
        if not (isinstance(max_flows, int) and 1 <= max_flows <= 500):
            raise JobError("max_flows must be between 1 and 500", "bad_request", 400)
        job = {
            "job_id": _new_job_id(), "kind": "prepare", "status": "queued",
            "name": name, "source": source, "max_flows": max_flows,
            "other_attack": bool(other_attack), "limits": limits,
            "results_root": str(self.results_root), "uploads_dir": str(self.results_root / "uploads"),
            "prepared": None, "prep_progress": {"phase": "queued"}, "environment": environment,
            "run_name": source.get("filename") or source.get("url"), "models": [],
            "created_at": _now(), "created_ns": time.time_ns(),
            "started_at": None, "finished_at": None,
            "attempts": 0, "message": "queued", "error": None, "result_path": None, **(meta or {}),
        }
        return self._created(job)

    def _reporter(self, job_id: str) -> Callable[..., None]:
        """Progress callback for a prepare job: merged into prep_progress (source=
        updates the job's source). Writes at most every 0.5 s unless the phase changes."""
        state = {"t": 0.0, "phase": None}

        def report(**kw) -> None:
            if job_id in self._stopping:
                raise JobStopped("stopped by a user")
            src = kw.pop("source", None)
            now = time.monotonic()
            phase = kw.get("phase", state["phase"])
            if src is None and phase == state["phase"] and now - state["t"] < 0.5:
                return
            state.update(t=now, phase=phase)
            with self._lock:
                job = self._load(job_id)
                if src is not None:
                    job["source"] = src
                job["prep_progress"] = {**(job.get("prep_progress") or {}), **kw}
                if kw.get("message"):
                    job["message"] = kw["message"]
                self._save(job)
        return report

    def resume(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            job = self._load(job_id)
            if job["status"] not in RESUMABLE:
                raise JobError(f"job {job_id} is {job['status']}; only interrupted or failed jobs "
                               "can be resumed", "not_resumable", 409)
            # Phase 46: a session queued behind its data preparation re-runs that step first
            # (FIFO: the prepare is queued ahead of the benchmark) when it is what failed.
            prep_id = job.get("after_prepare") if not job.get("run_dir") else None
            if prep_id:
                prep = self._load(prep_id)
                if prep["status"] == "stopped":     # stopping is final: nothing to resume behind
                    raise JobError(f"job {job_id} waited for a data preparation that was stopped; "
                                   "prepare the data again and start a new benchmark", "not_resumable", 409)
                if prep["status"] in RESUMABLE:
                    self._update(prep_id, status="queued", error=None, finished_at=None,
                                 message="queued to retry the prepare step")
                    self._enqueue(prep_id)
            self._update(job_id, status="queued", error=None, finished_at=None,
                         message=("queued to retry the prepare step" if job.get("kind") == "prepare"
                                  else "queued — waiting for the data to be prepared" if prep_id
                                  else "queued to resume (completed flows will be skipped)"))
            self._enqueue(job_id)
        return self.get(job_id)

    def stop(self, job_id: str, by: Optional[str] = None) -> dict[str, Any]:
        """Stop a queued job (it never starts) or a running one. Final: a stopped benchmark is
        never scored or uploaded (half a run would misrepresent a model)."""
        who = f" by {by}" if by else ""
        self._stop_siblings(job_id, by)
        with self._lock:
            job = self._load(job_id)
            st = job["status"]
            if st not in STOPPABLE:
                raise JobError(f"job {job_id} is {st}; only queued or running jobs can be stopped",
                               "not_stoppable", 409)
            if st == "queued":
                self._update(job_id, status="stopped", finished_at=_now(), stopped_by=by,
                             message=f"stopped{who} before it started — not scored")
                return self.get(job_id)
            if job.get("explanation") == "writing":     # scored already: end only the explanation
                from ..session.explain import stop_running
                stop_running()
                self._update(job_id, stop_requested=True, message=f"stopping the explanation{who}; the results are kept…")
                return self.get(job_id)
            self._stopping.add(job_id)
            self._update(job_id, stop_requested=True, stopped_by=by, message=f"stopping{who}…")
        if job.get("kind") != "prepare":
            self.stop_runner()                      # ends the current model's worker process
        return self.get(job_id)

    def _stop_siblings(self, job_id: str, by: Optional[str]) -> None:
        """Stopping one run of an experiment stops the whole experiment: its runs still waiting are
        cancelled (finished runs keep their results)."""
        exp = (self._load(job_id).get("experiment") or {}).get("id")
        if not exp:
            return
        who = f" by {by}" if by else ""
        with self._lock:
            for j in self._all():
                if j.get("job_id") != job_id and (j.get("experiment") or {}).get("id") == exp and j.get("status") == "queued":
                    self._update(j["job_id"], status="stopped", finished_at=_now(), stopped_by=by,
                                 message=f"stopped{who} with its experiment, before it started — not scored")

    def experiment(self, exp_id: str) -> list[dict[str, Any]]:
        """Every job of an experiment, in run order."""
        jobs = [j for j in self._all() if (j.get("experiment") or {}).get("id") == exp_id]
        return sorted(jobs, key=lambda j: (j.get("experiment") or {}).get("index") or 0)

    def get(self, job_id: str) -> dict[str, Any]:
        job = self._load(job_id)
        if job.get("kind") == "prepare":
            job["progress"] = job.get("prep_progress") or {}
        else:
            job["progress"] = job.get("final_progress") or self.progress_fn(job)
        job["result_ready"] = job["status"] == "done" and bool(job.get("result_path")) \
            and Path(job["result_path"]).exists()
        if job["status"] == "queued":
            ahead = [j for j in self._all() if j["status"] in ("queued", "running")
                     and _order(j) < _order(job)]
            job["queue_position"] = len(ahead)
        if job.get("after_prepare") and not job.get("run_dir"):
            try:
                p = self._load(job["after_prepare"])
                job["prepare"] = {"job_id": p["job_id"], "status": p["status"], "message": p.get("message"),
                                  "progress": p.get("prep_progress") or {}, "error": p.get("error")}
            except JobError:
                job["prepare"] = None
        return job

    def list_jobs(self, limit: int = 20, visible: Optional[Callable[[dict[str, Any]], bool]] = None) -> list[dict[str, Any]]:
        """The newest jobs; with `visible`, only those it accepts (runtoken.may_read: a user's own)."""
        keys = ("job_id", "kind", "status", "run_name", "models", "effective_provider", "prepared",
                "created_at", "started_at", "finished_at", "message", "after_prepare")
        return [{**{k: j.get(k) for k in keys}, "kind": j.get("kind") or "benchmark"}
                for j in reversed(self._all()) if visible is None or visible(j)][:max(1, int(limit))]

    def set_visible(self, set_id: str, may_read: Callable[[dict[str, Any]], bool]) -> bool:
        """A prepared set is someone's when they prepared or imported it, or ran a benchmark on it."""
        g = self.set_grant(set_id)
        if may_read({"user": (g or {}).get("user")}):
            return True
        return any((j.get("prepared") == set_id or j.get("run_name") == set_id) and may_read(j) for j in self._all())

    def result(self, job_id: str) -> dict[str, Any]:
        job = self._load(job_id)
        if job["status"] != "done":
            raise JobError(f"job {job_id} is {job['status']}; results are available when it is done",
                           "not_ready", 409)
        path = Path(job.get("result_path") or "")
        if not path.exists():
            raise JobError(f"results file missing for job {job_id}", "result_missing", 404)
        if job.get("kind") == "prepare":
            from .prepare import summarize
            return {"prepared": job["prepared"], "summary": summarize(path.parent)}
        return json.loads(path.read_text(encoding="utf-8"))

    def running_job(self) -> Optional[str]:
        return next((j["job_id"] for j in self._all() if j["status"] == "running"), None)

    def wait(self, job_id: str, timeout: float = 120.0) -> dict[str, Any]:
        """Block until the job reaches a terminal state (tests / CLI)."""
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            job = self._load(job_id)
            if job["status"] in TERMINAL:
                return self.get(job_id)
            time.sleep(0.05)
        raise TimeoutError(f"job {job_id} still {self._load(job_id)['status']} after {timeout}s")

    # --- worker (single thread = single-job lock) ---------------------------------------------
    def _enqueue(self, job_id: str) -> None:
        self._queue.put(job_id)
        if self._autostart:
            self.start()

    def start(self) -> None:
        with self._lock:
            if self._worker is None or not self._worker.is_alive():
                self._worker = threading.Thread(target=self._loop, name="agentmeter-jobs", daemon=True)
                self._worker.start()

    def _loop(self) -> None:
        while True:
            job_id = self._queue.get()
            try:
                # One at a time on the machine (gpulock.py): a waiting data preparation goes first,
                # and none runs while this job does, so preparing never changes a reading.
                gpulock.wait_for_prep()
                try:
                    j = self._load(job_id)
                    info = {"kind": j.get("kind") or "benchmark", "job_id": job_id, "models": len(j.get("models") or [])}
                except JobError:
                    info = {"kind": "benchmark", "job_id": job_id}
                with gpulock.hold(info):
                    self._run_one(job_id)
            finally:
                self._queue.task_done()

    def _run_one(self, job_id: str) -> None:
        try:
            job = self._load(job_id)
        except JobError:
            return
        if job["status"] != "queued":             # e.g. duplicate queue entry
            return
        prep = job.get("kind") == "prepare"
        job = self._update(job_id, status="running", started_at=_now(),
                           attempts=int(job.get("attempts") or 0) + 1,
                           message=("preparing the input" if prep else
                                    f"running {len(job['models'])} model(s) sequentially"))
        if prep:
            self._run_prepare(job)
            return
        if job.get("kind") == "verify_model":
            self._run_verify(job)
            return
        self.clear_stop()
        telemetry.bind(self.events_path(job_id))
        try:
            telemetry.emit("start", ("Resumed" if job.get("attempts", 1) > 1 else "Started") +
                           f" on {((job.get('environment') or {}).get('gpu_name')) or ('the demo provider (no GPU)' if job.get('effective_provider') == 'mock' else 'the GPU')}.",
                           attempt=job.get("attempts"))
            if not job.get("run_dir") and job.get("after_prepare"):
                job = self._resolve_chained(job)
            telemetry.emit("data", f"Prepared set ready: {job.get('n_flows')} flows ({job.get('run_name')}).", n_flows=job.get("n_flows"))
            if job_id in self._stopping:
                raise JobStopped("stopped by a user")
            self._prepare_models(job)
            result_path = self.runner(job)
        except BaseException as e:               # noqa: BLE001 — a job must never kill the worker
            if job_id in self._stopping:
                telemetry.emit("stopped", "Stopped by a user; the flows finished so far are not scored.")
                telemetry.unbind()
                self._finish_stopped(job_id, final_progress=self.progress_fn(self._load(job_id)))
                return
            telemetry.emit("failed", f"Failed: {type(e).__name__}: {e}"[:400])
            telemetry.unbind()
            code = getattr(e, "code", None) or {"FlowTimeout": "flow_timeout", "WorkerError": "worker_failed"}.get(type(e).__name__, "failed")
            logging.getLogger("agentmeter.jobs").error("benchmark %s failed (%s): %s", job_id, code, f"{type(e).__name__}: {e}"[:400])
            self._update(job_id, status="failed", finished_at=_now(), error_code=code,
                         error=f"{type(e).__name__}: {e}",
                         error_trace=traceback.format_exc(limit=5),
                         final_progress=self.progress_fn(self._load(job_id)),
                         message="failed — resume to retry from the last completed flow")
            return
        self._stopping.discard(job_id)             # finished before the stop took effect: keep it
        # the written explanation, before the session is done: the results open with it. A stop
        # now ends only the explanation (the measured results are kept, with the standard text).
        explain = self.explainer is not None and not self._load(job_id).get("experiment")
        status = self._explain(job_id, str(result_path)) if explain else None
        telemetry.emit("done", "Done: results are ready.")
        telemetry.unbind()
        self._stopping.discard(job_id)
        done = self._load(job_id)
        done["status"] = "done"
        self._update(job_id, status="done", finished_at=_now(), result_path=str(result_path),
                     final_progress=self.progress_fn(done), message="done — results ready",
                     stop_requested=False, **({"explanation": status} if explain else {}))

    def _explain(self, job_id: str, result_path: str) -> str:
        """The explanation of a scored session (the job is still running). Never fails the session."""
        job = self._update(job_id, result_path=result_path, explanation="writing", message="writing the explanation")
        from ..session.explain import clear_stop
        clear_stop()                     # a Stop from now on ends this explanation, however early
        try:
            return str(self.explainer(job) or "skipped")
        except Exception as e:  # noqa: BLE001
            logging.getLogger("agentmeter.jobs").warning("explanation of %s failed: %s", job_id, e)
            return "failed"

    def _prepare_models(self, job: dict[str, Any]) -> None:
        """Download-on-first-use for extra models (real GPU only). Progress goes to
        job["model_download"]; a stop request ends the download (the runner kills it)."""
        if job.get("provider") != "hf":
            telemetry.emit("hf", "Demo mode: the mock provider runs no real model, so nothing is fetched from Hugging Face.")
            return
        prep = self.model_preparer
        if prep is None:
            from .model_store import ensure_job_models as prep
        job_id, last = job["job_id"], [0.0, None]
        seen = {"t": 0.0, "bytes": 0, "pct": -1}

        def report(**kw):
            if job_id in self._stopping:
                raise JobStopped("stopped by a user")
            now = time.monotonic()
            if kw.get("phase") == "downloading":          # telemetry: every 10 % or 15 s, with the speed
                done_b, total_b = kw.get("done_bytes") or 0, kw.get("total_bytes")
                pct = int(100 * done_b / total_b) // 10 * 10 if total_b else -1
                if pct != seen["pct"] or now - seen["t"] >= 15:
                    dt = now - seen["t"] if seen["t"] else 0
                    speed = (done_b - seen["bytes"]) / dt / 2 ** 20 if dt > 0 and done_b >= seen["bytes"] else None
                    telemetry.emit("download", f"Downloading {kw.get('model')}: {done_b / 2 ** 30:,.2f}"
                                   + (f" / {total_b / 2 ** 30:,.2f} GB ({100 * done_b / total_b:.0f} %)" if total_b else " GB")
                                   + (f" at {speed:,.0f} MB/s" if speed else ""),
                                   model=kw.get("model"), done_bytes=done_b, total_bytes=total_b, mb_per_s=speed)
                    seen.update(t=now, bytes=done_b, pct=pct)
            if kw.get("phase") == last[1] and now - last[0] < 0.5:
                return
            last[0], last[1] = now, kw.get("phase")
            self._update(job_id, model_download={k: v for k, v in kw.items()},
                         message=(f"downloading {kw.get('model')} ({kw.get('index')}/{kw.get('count')})"
                                  if kw.get("phase") == "downloading" else
                                  f"running {len(job['models'])} model(s) sequentially"))
        prep(job, report)

    def _run_verify(self, job: dict[str, Any]) -> None:
        job_id, model = job["job_id"], job["model"]
        self.clear_stop()
        user = job.get("user") if isinstance(job.get("user"), dict) else {}
        env = job.get("environment") or {}
        base = {"transformers": env.get("transformers"), "gpu": env.get("gpu_name"), "by": user.get("uname")}
        try:
            self._prepare_models(job)                         # download first if needed (with progress)
            self._update(job_id, message=f"loading {model} in 4-bit NF4")
            res = (self.verify_runner or _default_verify_runner)(model)
        except BaseException as e:                            # noqa: BLE001 — a job must never kill the worker
            if job_id in self._stopping:
                self._finish_stopped(job_id)
                return
            v = {**base, "status": "failed", "error": f"{type(e).__name__}: {e}"[:400]}
            self._record_verification(model, v)
            self._update(job_id, status="failed", finished_at=_now(), error=v["error"], verification=v,
                         message="verification failed — see the error")
            return
        self._stopping.discard(job_id)
        v = {**base, **{k: res.get(k) for k in ("status", "weights_mb", "seconds", "share_4bit", "error")}}
        if v.get("status") not in ("ok", "failed"):
            v["status"] = "failed"
        self._record_verification(model, v)
        self._update(job_id, status="done", finished_at=_now(), verification=v,
                     message=("verified: loads and generates in 4-bit NF4" if v["status"] == "ok"
                              else "verification failed — " + str(v.get("error") or "")[:200]))

    @staticmethod
    def _record_verification(model: str, v: dict) -> None:
        try:
            from .model_catalog import record_verification
            from datetime import datetime, timezone
            record_verification(model, {**v, "at": datetime.now(timezone.utc).isoformat(timespec="seconds")})
        except Exception:  # noqa: BLE001 — local bookkeeping only
            pass

    def _run_prepare(self, job: dict[str, Any]) -> None:
        job_id = job["job_id"]
        report = self._reporter(job_id)
        try:
            prepared = self.prepare_runner(job, report)
        except BaseException as e:               # noqa: BLE001 — a job must never kill the worker
            if job_id in self._stopping:
                self._finish_stopped(job_id)
                return
            msg = str(e) if getattr(e, "code", None) else f"{type(e).__name__}: {e}"
            self._update(job_id, status="failed", finished_at=_now(), error=msg,
                         error_code=getattr(e, "code", "prepare_failed"),
                         error_status=int(getattr(e, "status", 500)),
                         error_trace=traceback.format_exc(limit=5),
                         message="failed — fix the input or resume to retry")
            return
        self._stopping.discard(job_id)
        kind, name = prepared.split("/")
        self._update(job_id, status="done", finished_at=_now(), prepared=prepared,
                     result_path=str(self.results_root / kind / name / "manifest.json"),
                     prep_progress={**(self._load(job_id).get("prep_progress") or {}), "phase": "done"},
                     message="done — prepared set ready")

    def _finish_stopped(self, job_id: str, **fields) -> None:
        self._stopping.discard(job_id)
        by = self._load(job_id).get("stopped_by")
        self._update(job_id, status="stopped", finished_at=_now(), stop_requested=False,
                     message=f"stopped{' by ' + by if by else ''} — not scored; benchmark these flows again to restart",
                     **fields)
