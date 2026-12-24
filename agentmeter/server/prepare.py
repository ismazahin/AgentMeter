"""Prepare step (Phase 43b): raw PCAP/CSV -> a downloadable PREPARED SET.

Prepare is data preparation for benchmarking, not analysis: it validates the
input, draws a bounded representative candidate pool, and applies the existing
flow_rules.yaml selection (ingest/run.py — the Phase 35-37 code, unchanged in
what it computes). The Benchmark step then reads only the small prepared set.

A prepared set IS a run directory under results/csv_runs|pcap_runs/<name>/
(its id is "<kind>/<name>"). On top of the unified contract files it holds:

    features.csv    the selected flows: identification columns + the 78
                    CIC-IDS2017 features + selection provenance. NO labels.
    labels.csv      labelled CSV only, kept separate (label isolation).
    manifest.json   the ingestion manifest + a `prepared_set` block: source
                    (filename or URL, size, sha256), input type, caps and
                    sampling used, every rule (fired, flows admitted), class
                    counts before/after selection, classes lost, timestamps,
                    tool versions, and the input.json record (for re-import).

The same set can be re-uploaded (import_prepared) to benchmark it on another
server; the import checks the contract and the manifest's file hashes.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import platform
import re
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional

PREPARED_SCHEMA = 1
FEATURES_CSV = "features.csv"
LABELS_CSV = "labels.csv"
MANIFEST = "manifest.json"
# Live-lab prepared sets carry three more files: the per-flow Nginx and Suricata joins (read by the
# agents' prompt, Phase 6) and a held-out copy of the lab's ground truth. See ingest/lab.py.
LAB_FILES = ("http_details.csv", "suricata_alerts.csv", "lab_manifest.json")
DOWNLOADABLE = (FEATURES_CSV, LABELS_CSV, MANIFEST) + LAB_FILES
MAX_IMPORT_BYTES = 20 * 1024 ** 2        # a prepared set is <= 500 flows: a few MB at most
MAX_SELECTED = 500
# The traffic analysis's IDS files that travel with a re-uploaded set (scores of the whole
# candidate pool: up to 500,000 rows). The identity file (addresses) never travels.
IDS_IMPORT_FILES = ("ids_scores.csv", "ids_pool.json")
MAX_IMPORT_IDS_BYTES = 60 * 1024 ** 2
# Identification columns: kept in the backend's run folder, never shown to a model, stripped from
# the copy stored with a session in the control plane (Phase 47). flow_id stays: it joins labels.
IDENTIFICATION_COLUMNS = ("src_ip", "src_port", "dst_ip", "protocol", "protocol_name", "timestamp")
FRAMING = ("Prepared set for BENCHMARKING LLM resource efficiency (and accuracy where labels "
           "exist). Data preparation only: not an analysis and not a threat-detection result.")
_SAFE = re.compile(r"[^A-Za-z0-9_.-]+")

Progress = Callable[..., None]


class PrepareError(ValueError):
    """A prepare or import request cannot be completed. `code`/`status` map to HTTP."""

    def __init__(self, message: str, code: str = "invalid_file", status: int = 400):
        super().__init__(message)
        self.code = code
        self.status = status


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with Path(path).open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 ** 2), b""):
            h.update(chunk)
    return h.hexdigest()


def unique_name(filename: str) -> str:
    from ..ingest.run import safe_run_name

    stem = safe_run_name(Path(filename or "input").stem)[:48]
    return f"{stem}_{datetime.now(timezone.utc):%Y%m%d-%H%M%S}_{uuid.uuid4().hex[:4]}"


def tool_versions() -> dict[str, Optional[str]]:
    from importlib import metadata

    def ver(dist: str) -> Optional[str]:
        try:
            return metadata.version(dist)
        except metadata.PackageNotFoundError:
            return None
    out = {"python": platform.python_version()}
    for d in ("agentmeter", "pandas", "numpy", "scapy", "cicflowmeter"):
        out[d] = ver(d)
    if out["agentmeter"] is None:                  # running from a checkout: read pyproject
        try:
            import tomllib

            from ..config import PROJECT_ROOT
            out["agentmeter"] = tomllib.loads((PROJECT_ROOT / "pyproject.toml").read_text())["project"]["version"]
        except Exception:  # noqa: BLE001 — informational only
            pass
    return out


def _read(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


def _dump(path: Path, obj: Any) -> None:
    path.write_text(json.dumps(obj, indent=2, default=float), encoding="utf-8")


# ---------------------------------------------------------------------------
# Prepare: source file on disk -> prepared set
# ---------------------------------------------------------------------------
def prepare_file(src: Path, *, source: dict[str, Any], results_root: Path, name: str,
                 max_flows: int, other_attack: bool, limits: dict[str, int],
                 progress: Optional[Progress] = None, environment: Optional[dict] = None,
                 ids: Any = None) -> str:
    """Run the existing ingestion on `src` and finish the prepared set. Returns
    its id ("csv_runs/<name>" or "pcap_runs/<name>"). Raises PrepareError.

    ids: None = no traffic analysis; True = score the candidate pool with the default IDS model;
    a path = with that model (.joblib). The analysis files (ids_scores.csv, ids_pool.json,
    ids_flows_identity.csv) sit beside the prepared set, outside its hash and its downloads."""
    from ..ingest import run as ingest_run
    from ..ingest.csv_input import CsvValidationError
    from ..ingest.pcap import PcapValidationError
    from ..ingest.rules import RuleConfigError

    report = progress or (lambda **kw: None)
    started = _now()
    src = Path(src)
    if not src.is_file() or src.stat().st_size == 0:
        raise PrepareError("the input file is empty", "invalid_file", 400)
    packed = src.stat().st_size
    src = gunzip_if_needed(src)                # the browser compresses uploads (gzip) before sending them
    if src.stat().st_size != packed:           # the file's own size, and what was sent
        source = {**source, "size_bytes": src.stat().st_size, "uploaded_bytes": packed}
    kind = ingest_run.detect_input_type(src)
    out_root = Path(results_root) / ("pcap_runs" if kind == "pcap" else "csv_runs")
    label = source.get("filename") or src.name
    report(phase="validating", message=f"validating {label} ({kind.upper()})")
    alerts = alerts_filter(None if ids in (None, False, True) else Path(ids))
    try:
        if kind == "pcap":
            res = ingest_run.process_pcap(src, name=name, out_root=out_root, max_flows=max_flows,
                                    max_packets=limits["max_pcap_packets"],
                                    max_pool_flows=limits["max_pcap_flows"],
                                    windows=limits.get("pcap_windows"), progress=report, alerts=alerts)
        else:
            res = ingest_run.process_csv(src, name=name, out_root=out_root, max_flows=max_flows,
                                   other_attack=other_attack, max_rows=limits["max_csv_rows"],
                                   progress=report, max_bytes=src.stat().st_size, alerts=alerts)
    except (CsvValidationError, PcapValidationError) as e:
        raise PrepareError(str(e).replace(src.name, label), "invalid_file", 400) from e
    except ingest_run.AlertsError as e:
        raise PrepareError(str(e), "no_alerts", 400) from e
    except RuleConfigError as e:
        raise PrepareError(f"rule-base error: {e}", "server_config", 500) from e
    except ImportError as e:            # scapy / cicflowmeter not installed on this server
        raise PrepareError("PCAP ingestion is not installed on this server "
                           "(pip install -r requirements-pcap.txt; pip install --no-deps "
                           f"cicflowmeter==0.2.0): {e}", "pcap_unsupported", 501) from e
    run_dir = out_root / name
    report(phase="writing", message="writing the prepared set")
    finish_prepared_set(run_dir, source=source, limits=limits, started_at=started, environment=environment)
    if ids not in (None, False):
        write_ids_analysis(run_dir, res.get("flows"), res.get("pool_labels"),
                           None if ids is True else Path(ids), report)
    return f"{out_root.name}/{name}"


LAB_ARTIFACTS = ("capture.pcap", "nginx_access.json", "eve.json", "manifest.json")


def prepare_lab(artifacts: dict[str, Path], *, source: dict[str, Any], results_root: Path, name: str,
                max_flows: int, limits: dict[str, int], progress: Optional[Progress] = None,
                environment: Optional[dict] = None, ids: Any = None) -> str:
    """Prepare a live-lab capture into a LABELLED prepared set. `artifacts` maps each of the four
    lab artifact names (LAB_ARTIFACTS) to a file on disk. Returns the prepared-set id
    (\"pcap_runs/<name>\"). Raises PrepareError.

    ids: None/False = Suricata-only gate; True = the default IDS model; a path = that .joblib. The
    gate is the hybrid IDS gate (ingest/lab.py): a flow is a candidate when the Random Forest flags
    it OR it has a Suricata alert."""
    from ..ingest import lab as lab_ingest
    from ..ingest import run as ingest_run
    from ..ingest.pcap import PcapValidationError
    from ..ingest.rules import RuleConfigError

    report = progress or (lambda **kw: None)
    started = _now()
    # The browser may compress the big artifacts (capture.pcap, eve.json, nginx_access.json) with
    # gzip before upload; open each one if it is gzipped (gunzip_if_needed is a no-op otherwise, so a
    # plain file is untouched and the bytes are identical). manifest.json is small and sent as-is.
    pcap_path = artifacts.get("capture.pcap")
    if not pcap_path or not Path(pcap_path).is_file() or Path(pcap_path).stat().st_size == 0:
        raise PrepareError("the lab capture (capture.pcap) is missing or empty", "invalid_file", 400)
    pcap_path = gunzip_if_needed(Path(pcap_path))
    try:
        manifest = json.loads(Path(artifacts["manifest.json"]).read_text(encoding="utf-8"))
    except (KeyError, OSError, ValueError) as e:
        raise PrepareError(f"the lab manifest.json could not be read: {e}", "invalid_file", 400) from e
    nginx_rows = lab_ingest.read_jsonl(gunzip_if_needed(Path(artifacts["nginx_access.json"]))) if artifacts.get("nginx_access.json") else []
    eve_rows = lab_ingest.read_jsonl(gunzip_if_needed(Path(artifacts["eve.json"]))) if artifacts.get("eve.json") else []
    out_root = Path(results_root) / "pcap_runs"
    ids_path = None if ids in (None, False) else (None if ids is True else Path(ids))
    report(phase="validating", message="validating the lab capture")
    try:
        ingest_run.process_lab(Path(pcap_path), manifest=manifest, nginx_rows=nginx_rows, eve_rows=eve_rows,
                               name=name, out_root=out_root, max_flows=max_flows,
                               max_packets=limits.get("max_pcap_packets"), max_pool_flows=limits.get("max_pcap_flows"),
                               windows=limits.get("pcap_windows"), progress=report, ids_model_path=ids_path)
    except PcapValidationError as e:
        raise PrepareError(str(e), "invalid_file", 400) from e
    except lab_ingest.LabManifestError as e:
        raise PrepareError(f"the lab manifest is not usable: {e}", "invalid_file", 400) from e
    except ingest_run.AlertsError as e:
        raise PrepareError(str(e), "no_alerts", 400) from e
    except RuleConfigError as e:
        raise PrepareError(f"rule-base error: {e}", "server_config", 500) from e
    except ImportError as e:
        raise PrepareError("PCAP ingestion is not installed on this server "
                           "(pip install -r requirements-pcap.txt; pip install --no-deps "
                           f"cicflowmeter==0.2.0): {e}", "pcap_unsupported", 501) from e
    run_dir = out_root / name
    report(phase="writing", message="writing the prepared set")
    finish_prepared_set(run_dir, source=source, limits=limits, started_at=started, environment=environment)
    return f"pcap_runs/{name}"


GZIP_MAGIC = b"\x1f\x8b"
MAX_GUNZIP_BYTES = 4 * 1024 ** 3               # a decompression bomb stops here
MAX_GUNZIP_RATIO = 60                          # CICFlowMeter CSVs compress about 5 to 15 times


def gunzip_if_needed(src: Path) -> Path:
    """A gzip file (the browser's compressed upload) is opened beside it; anything else is returned
    as it is. Refuses output beyond MAX_GUNZIP_RATIO times the compressed size (or 4 GB)."""
    import gzip
    import shutil
    with open(src, "rb") as fh:
        if fh.read(2) != GZIP_MAGIC:
            return src
    cap = min(MAX_GUNZIP_BYTES, src.stat().st_size * MAX_GUNZIP_RATIO)
    out_dir = src.parent / "unpacked"          # the same file name, so the prepared set names it as uploaded
    out_dir.mkdir(exist_ok=True)
    out = out_dir / (src.name[:-3] if src.name.endswith(".gz") else src.name)
    n = 0
    try:
        with gzip.open(src, "rb") as fin, open(out, "wb") as fout:
            while True:
                chunk = fin.read(1024 * 1024)
                if not chunk:
                    break
                n += len(chunk)
                if n > cap:
                    raise PrepareError("the compressed file opens to more than this server accepts", "too_large", 413)
                fout.write(chunk)
    except (OSError, EOFError) as e:
        raise PrepareError(f"the compressed upload could not be opened: {e}", "invalid_file", 400) from e
    return out


def alerts_filter(model_path: Optional[Path] = None):
    """flows -> bool array: the flows the IDS flags at its own threshold. The benchmark sample is
    drawn from these, so the number the user asks for is the number of alerts the LLM agents
    triage. None when no IDS model is available (every flow is a candidate, as before)."""
    try:
        from ..ids.model import load_model
        model = load_model(model_path)
    except Exception:  # noqa: BLE001 - no model: no filter
        return None
    return lambda df: model.score(df)[0] >= model.threshold


def write_ids_analysis(run_dir: Path, pool, pool_labels, model_path: Optional[Path] = None,
                       progress: Optional[Progress] = None) -> dict[str, Any]:
    """Score every candidate-pool flow with the IDS (the traffic analysis, no GPU) and write
    ids_scores.csv, ids_pool.json and ids_flows_identity.csv into the run dir. The manifest's
    prepared_set block records the outcome under `ids_analysis`. No IDS model is not an error:
    the set is prepared without an analysis and the manifest says why."""
    import pandas as pd

    from ..ids.model import IdsError
    from ..ids.stage import IDS_IDENTITY_CSV, IDS_POOL_JSON, IDS_SCORES_CSV, score_pool

    run_dir = Path(run_dir)
    report = progress or (lambda **kw: None)
    man = _read(run_dir / MANIFEST)
    block: dict[str, Any]
    if pool is None or not len(pool):
        block = {"available": False, "reason": "no candidate pool to score"}
    else:
        pool = pool.copy()
        pool["flow_id"] = pool["flow_id"].astype(str)
        labelled = pool_labels is not None
        if labelled:
            lab = pool_labels.assign(flow_id=pool_labels["flow_id"].astype(str)).set_index("flow_id")["label"]
            pool["label"] = pool["flow_id"].map(lab).to_numpy()
        selected = pd.read_csv(run_dir / "selected_flows.csv", dtype={"flow_id": str}, usecols=["flow_id"])
        report(phase="ids", message=f"scoring {len(pool):,} flows with the IDS")
        try:
            scores, info = score_pool(pool, selected["flow_id"], labelled, model_path)
        except IdsError as e:
            block = {"available": False, "reason": str(e)}
        else:
            scores.to_csv(run_dir / IDS_SCORES_CSV, index=False)
            _dump(run_dir / IDS_POOL_JSON, info)
            ident = [c for c in IDENTIFICATION_COLUMNS if c in pool.columns]
            pool[["flow_id"] + ident].to_csv(run_dir / IDS_IDENTITY_CSV, index=False)
            block = {"available": True, "model": info["model"], "threshold": info["threshold"],
                     "n_flows_in": info["n_flows_in"], "n_flagged": info["n_flagged"],
                     "files": [IDS_SCORES_CSV, IDS_POOL_JSON, IDS_IDENTITY_CSV],
                     # checked when the set is re-uploaded with its scores (import_prepared)
                     "sha256": {f: sha256_file(run_dir / f) for f in (IDS_SCORES_CSV, IDS_POOL_JSON)}}
    man.setdefault("prepared_set", {})["ids_analysis"] = block
    _dump(run_dir / MANIFEST, man)
    return block


def _class_counts(meta: dict, man: dict) -> dict[str, Any]:
    """Class counts before/after selection and classes lost. Labelled CSV and live-lab sets.

    A live-lab capture is a labelled PCAP (input_role 'lab_pcap'): its ground truth comes from the
    lab manifest, so the class mix is available even though the source is not a CSV. The labelled
    pool counts are in the run manifest's lab block; the selected mix is in input.json."""
    if meta.get("input_role") == "lab_pcap":
        scheme = (meta.get("class_scheme") or {}).get("classes") or []
        selected = {k: int(n) for k, n in (meta.get("label_distribution_selected") or {}).items()}
        pool = {k: int(n) for k, n in
                (((man.get("lab") or {}).get("labelling") or {}).get("class_counts") or {}).items()}
        in_file = pool or selected
        scheme = scheme or sorted(set(in_file) | set(selected))
        return {
            "available": True, "class_set": scheme,
            "in_file": in_file,                    # the labelled flows found in the capture
            "in_pool": in_file,                    # (a lab capture is not sub-sampled before selection)
            "selected": selected,                  # the prepared set
            "absent_in_file": [c for c in scheme if not in_file.get(c)],
            "lost_in_sampling": [],
            "lost_in_selection": [c for c in scheme if in_file.get(c) and not selected.get(c)],
        }
    if meta.get("source_type") != "csv" or not meta.get("labelled"):
        return {"available": False, "reason": "no ground-truth labels in this input"}
    v = man.get("validation") or {}
    lab = v.get("label") or {}
    samp = v.get("sampling") or {}
    pool = {k: int(n) for k, n in (lab.get("distribution") or {}).items()}
    in_file = samp.get("class_counts_in_file") or pool
    selected = {k: int(n) for k, n in (meta.get("label_distribution_selected") or {}).items()}
    scheme = (meta.get("class_scheme") or {}).get("classes") or sorted(pool)
    return {
        "available": True, "class_set": scheme,
        "in_file": in_file,                    # usable rows per class across the whole file
        "in_pool": pool,                       # candidate pool after sampling + validation
        "selected": selected,                  # the prepared set
        "absent_in_file": [c for c in scheme if not in_file.get(c)],
        "lost_in_sampling": [c for c in scheme if in_file.get(c) and not pool.get(c)],
        "lost_in_selection": [c for c in scheme if pool.get(c) and not selected.get(c)],
    }


def finish_prepared_set(run_dir: Path, *, source: dict[str, Any], limits: dict[str, int],
                        started_at: Optional[str] = None,
                        environment: Optional[dict] = None) -> dict[str, Any]:
    """Write features.csv and the manifest's prepared_set block for a run dir."""
    run_dir = Path(run_dir)
    meta = _read(run_dir / "input.json")
    man = _read(run_dir / MANIFEST)
    audit = _read(run_dir / "selection_audit.json")
    shutil.copyfile(run_dir / "selected_flows.csv", run_dir / FEATURES_CSV)
    files = {FEATURES_CSV: {"rows": int(meta.get("rows_selected") or 0),
                            "sha256": sha256_file(run_dir / FEATURES_CSV)}}
    if (run_dir / LABELS_CSV).exists():
        files[LABELS_CSV] = {"rows": int(meta.get("rows_selected") or 0),
                             "sha256": sha256_file(run_dir / LABELS_CSV)}
    for lf in LAB_FILES:                               # a lab set's extra files, checked on re-import
        if (run_dir / lf).exists():
            files[lf] = {"sha256": sha256_file(run_dir / lf)}
    if meta.get("source_type") == "csv":
        sampling = (man.get("validation") or {}).get("sampling") or {}
    else:
        sampling = man.get("sampling") or {}
    classes = _class_counts(meta, man)
    from ..session.prepared_hash import PREPARED_SET_HASH_VERSION, prepared_set_sha256
    man["prepared_set"] = {
        "schema": PREPARED_SCHEMA,
        "id": f"{run_dir.parent.name}/{run_dir.name}",
        "framing": FRAMING,
        "source": source,
        "input_type": meta.get("source_type"), "input_role": meta.get("input_role"),
        "evaluation_mode": meta.get("evaluation_mode"),
        "limits": {k: limits.get(k) for k in ("max_upload_mb", "max_url_download_gb", "max_csv_rows",
                                               "max_pcap_packets", "max_pcap_flows", "pcap_windows")},
        "sampling": sampling,
        "selection": {
            "rulebase": (man.get("selection") or {}).get("rulebase"),
            "max_flows": (man.get("selection") or {}).get("max_flows"),
            "selected": int(meta.get("rows_selected") or 0),
            "pool_size": int(meta.get("rows_total") or 0),
            "selection_mode": meta.get("selection_mode"),
            "rules_fired": audit.get("rules_fired", []),
            "rules": [{"id": r["id"], "type": r["type"], "kind": r.get("kind", "admission"),
                       "enabled": r.get("enabled", True), "fired": r.get("fired", False),
                       "matched": r.get("matched", 0), "admitted": r.get("admitted", 0)}
                      for r in audit.get("rules", [])],
        },
        "class_counts": classes,
        "files": files,
        # Phase 47 follow-up: the hash Compare / Leaderboard group by (model-visible features +
        # labels) — the same for this full copy and the control plane's stripped copy
        "content_sha256": prepared_set_sha256(run_dir), "content_hash_version": PREPARED_SET_HASH_VERSION,
        "started_at": started_at, "finished_at": _now(),
        "tool_versions": tool_versions(),
        "backend": environment,                # provider / GPU of the server that prepared it
        "input_metadata": meta,                # the input.json record, for re-import
    }
    _dump(run_dir / MANIFEST, man)
    return man["prepared_set"]


def prepared_file(run_dir: Path, name: str) -> Path:
    """A downloadable file of a prepared set (features.csv, labels.csv, manifest.json)."""
    if name not in DOWNLOADABLE:
        raise PrepareError(f"unknown prepared-set file {name!r} (one of {', '.join(DOWNLOADABLE)})",
                           "not_found", 404)
    p = Path(run_dir) / name
    if not p.exists():
        raise PrepareError(f"{name} is not part of this prepared set", "not_found", 404)
    return p


# ---------------------------------------------------------------------------
# Re-upload of a prepared set (Benchmark page) — small files, strict checks
# ---------------------------------------------------------------------------
def _restore_identification_columns(data: bytes) -> bytes:
    """A stripped features.csv -> the prepared-set column layout, identification columns empty.
    Every other field is copied as the exact string (the content hash stays the same)."""
    from ..ingest.unified import SELECTED_COLUMNS
    rows = list(csv.reader(io.StringIO(data.decode("utf-8"))))
    pos = {c: i for i, c in enumerate(rows[0])}
    out = io.StringIO()
    w = csv.writer(out, lineterminator="\n")
    w.writerow(SELECTED_COLUMNS)
    for r in rows[1:]:
        if r:
            w.writerow(["" if c in IDENTIFICATION_COLUMNS else r[pos[c]] for c in SELECTED_COLUMNS])
    return out.getvalue().encode("utf-8")


def import_prepared(files: dict[str, bytes], results_root: Path) -> str:
    """Store an uploaded prepared set (manifest.json + features.csv [+ labels.csv])
    as a new run dir after checking it is a well-formed, unmodified prepared set.
    Returns its id. Raises PrepareError naming what is wrong."""
    import io

    import pandas as pd

    from ..ingest.unified import (SELECTED_COLUMNS, InputContractError, load_input_run)

    files = {k: v for k, v in files.items() if k != "ids_flows_identity.csv"}   # addresses never travel
    ids_files = {k: files.pop(k) for k in IDS_IMPORT_FILES if files.get(k)}
    if sum(len(b) for b in ids_files.values()) > MAX_IMPORT_IDS_BYTES:
        raise PrepareError(f"the IDS scores are larger than {MAX_IMPORT_IDS_BYTES // 1024 ** 2} MB",
                           "too_large", 413)
    total = sum(len(b) for b in files.values())
    if total > MAX_IMPORT_BYTES:
        raise PrepareError(f"a prepared set is small (<= {MAX_SELECTED} flows); these files are "
                           f"{total:,} bytes — prepare the raw file on the Prepare page instead",
                           "too_large", 413)
    for need in (MANIFEST, FEATURES_CSV):
        if not files.get(need):
            raise PrepareError(f"missing {need}: upload the manifest.json and features.csv "
                               "(and labels.csv for a labelled set) downloaded from Prepare",
                               "invalid_prepared_set", 400)
    try:
        man = json.loads(files[MANIFEST].decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as e:
        raise PrepareError(f"manifest.json is not valid JSON ({e})", "invalid_prepared_set", 400) from e
    ps = man.get("prepared_set") if isinstance(man, dict) else None
    if not isinstance(ps, dict) or ps.get("schema") != PREPARED_SCHEMA or not isinstance(
            ps.get("input_metadata"), dict):
        raise PrepareError("manifest.json is not an AgentMeter prepared-set manifest "
                           f"(prepared_set.schema {PREPARED_SCHEMA} with input_metadata)",
                           "invalid_prepared_set", 400)
    meta = dict(ps["input_metadata"])
    labelled = bool((meta.get("capabilities") or {}).get("accuracy"))
    if labelled and not files.get(LABELS_CSV):
        raise PrepareError("this prepared set is labelled: upload its labels.csv too",
                           "invalid_prepared_set", 400)
    if not labelled and files.get(LABELS_CSV):
        raise PrepareError("labels.csv given, but the manifest says the set is unlabelled",
                           "invalid_prepared_set", 400)
    try:
        header = next(csv.reader(io.StringIO(files[FEATURES_CSV].decode("utf-8"))))
    except (UnicodeDecodeError, StopIteration, csv.Error) as e:
        raise PrepareError(f"features.csv is not a readable CSV ({e})", "invalid_prepared_set", 400) from e
    stripped_cols = [c for c in SELECTED_COLUMNS if c not in IDENTIFICATION_COLUMNS]
    stripped = header == stripped_cols          # the control plane's copy (identification columns removed)
    for fname, info in (ps.get("files") or {}).items():
        if stripped and fname == FEATURES_CSV:
            continue                            # checked below by its content hash instead
        if fname in files and info.get("sha256") and \
                hashlib.sha256(files[fname]).hexdigest() != info["sha256"]:
            raise PrepareError(f"{fname} does not match its manifest (sha256 differs): the files "
                               "were edited or come from different prepared sets", "invalid_prepared_set", 400)
    try:
        head = pd.read_csv(io.BytesIO(files[FEATURES_CSV]), nrows=0)
    except Exception as e:  # noqa: BLE001
        raise PrepareError(f"features.csv is not a readable CSV ({e})", "invalid_prepared_set", 400) from e
    if any(str(c).strip().lower() == "label" for c in head.columns):
        raise PrepareError("features.csv contains a label column: labels must stay in labels.csv",
                           "invalid_prepared_set", 400)
    if stripped:                                # full copies are checked by their file hashes above
        from ..session.prepared_hash import prepared_set_content_hash
        if not ps.get("content_sha256"):
            raise PrepareError("this copy has no identification columns, and its manifest has no content hash "
                               "to check it against (a session stored before the hash migration: run "
                               "scripts/migrate_prepared_set_hash.py)", "invalid_prepared_set", 400)
        try:
            got = prepared_set_content_hash(files[FEATURES_CSV].decode("utf-8"),
                                            files[LABELS_CSV].decode("utf-8") if files.get(LABELS_CSV) else None,
                                            list(meta.get("feature_columns") or []))
        except (ValueError, UnicodeDecodeError) as e:
            raise PrepareError(f"features.csv does not match its manifest ({e})", "invalid_prepared_set", 400) from e
        if got != ps["content_sha256"]:
            raise PrepareError("features.csv / labels.csv do not match the manifest (content hash differs): the "
                               "files were edited or come from different prepared sets", "invalid_prepared_set", 400)
    if stripped:
        files = dict(files)
        files[FEATURES_CSV] = _restore_identification_columns(files[FEATURES_CSV])
        head = pd.read_csv(io.BytesIO(files[FEATURES_CSV]), nrows=0)
    if list(head.columns) != SELECTED_COLUMNS:
        raise PrepareError("features.csv does not have the prepared-set columns (identification "
                           "columns + 78 CIC-IDS2017 features + selection columns)",
                           "invalid_prepared_set", 400)
    ids_scores = _check_ids_import(ids_files, ps) if ids_files else None
    kind = {"csv": "csv_runs", "pcap": "pcap_runs"}.get(meta.get("source_type"))
    if kind is None:
        raise PrepareError("manifest input_metadata.source_type must be csv or pcap",
                           "invalid_prepared_set", 400)
    name = unique_name(f"{str(meta.get('run_name') or 'prepared')[:30]}_import")
    rn = str(meta.get("run_name") or "")
    if (ps.get("backend") or {}).get("provider") in ("browser", "cloud") and re.fullmatch(r"[A-Za-z0-9_.-]{1,120}", rn) \
            and not (Path(results_root) / kind / rn).exists():
        name = rn          # prepared just now in the browser or the cloud: its own (already unique) name
    out = Path(results_root) / kind / name
    out.mkdir(parents=True, exist_ok=False)
    try:
        (out / "selected_flows.csv").write_bytes(files[FEATURES_CSV])
        (out / FEATURES_CSV).write_bytes(files[FEATURES_CSV])
        if labelled:
            (out / LABELS_CSV).write_bytes(files[LABELS_CSV])
        meta["run_name"] = name
        _dump(out / "input.json", meta)
        run = load_input_run(out)                       # the unified contract check
        if len(run.selected) > MAX_SELECTED or len(run.selected) != int(meta.get("rows_selected") or -1):
            raise InputContractError(f"features.csv has {len(run.selected)} flows; the manifest "
                                     f"says {meta.get('rows_selected')} (max {MAX_SELECTED})")
        if run.selected["flow_id"].duplicated().any():
            raise InputContractError("features.csv has duplicate flow_id values")
        if ids_scores is not None:
            marked = set(ids_scores.loc[ids_scores["selected"], "flow_id"])
            if marked != set(run.selected["flow_id"].astype(str)):
                raise InputContractError("ids_scores.csv marks other flows as selected than features.csv holds")
            for f, b in ids_files.items():
                (out / f).write_bytes(b)
        man.setdefault("imported", {})
        man["imported"] = {"at": _now(), "from_prepared_set": ps.get("id"),
                           "identification_columns": "removed (restored as empty)" if stripped else "kept"}
        if stripped:                            # this run folder's features.csv is the restored file
            ps.setdefault("files", {})[FEATURES_CSV] = {"rows": int(meta.get("rows_selected") or 0),
                                                         "sha256": hashlib.sha256(files[FEATURES_CSV]).hexdigest()}
        ps["id"] = f"{kind}/{name}"
        _dump(out / MANIFEST, man)
        sel = ps.get("selection") or {}
        audit = {"rules": sel.get("rules", []), "rules_fired": sel.get("rules_fired", []),
                 # the report's "N of M flows were selected, with a budget of B"
                 "selected": sel.get("selected"), "total_flows": sel.get("pool_size"), "max_flows": sel.get("max_flows")}
        _dump(out / "selection_audit.json", audit)
    except (InputContractError, ValueError, KeyError) as e:
        shutil.rmtree(out, ignore_errors=True)
        raise PrepareError(f"not a usable prepared set: {e}", "invalid_prepared_set", 400) from e
    return f"{kind}/{name}"


def _check_ids_import(ids_files: dict[str, bytes], ps: dict[str, Any]):
    """The two IDS files of a re-uploaded set: both or neither, unedited (manifest sha256), readable."""
    import io

    import pandas as pd

    if set(ids_files) != set(IDS_IMPORT_FILES):
        raise PrepareError("upload both ids_scores.csv and ids_pool.json (or neither)", "invalid_prepared_set", 400)
    want = ((ps.get("ids_analysis") or {}).get("sha256") or {})
    for f, b in ids_files.items():
        if not want.get(f) or hashlib.sha256(b).hexdigest() != want[f]:
            raise PrepareError(f"{f} does not match the manifest's IDS analysis (sha256): the files were edited "
                               "or come from a different analysis", "invalid_prepared_set", 400)
    try:
        info = json.loads(ids_files["ids_pool.json"].decode("utf-8"))
        scores = pd.read_csv(io.BytesIO(ids_files["ids_scores.csv"]), dtype={"flow_id": str})
    except (UnicodeDecodeError, ValueError) as e:
        raise PrepareError(f"the IDS files are not readable ({e})", "invalid_prepared_set", 400) from e
    if not {"flow_id", "score", "selected"} <= set(scores.columns) or not (info.get("model") or {}).get("sha256"):
        raise PrepareError("ids_scores.csv / ids_pool.json do not have the IDS analysis fields",
                           "invalid_prepared_set", 400)
    scores["selected"] = scores["selected"].astype(str).str.lower().eq("true")
    return scores


# ---------------------------------------------------------------------------
# Summary of a prepared set (validation summary + sampling + downloads)
# ---------------------------------------------------------------------------
def _large_input(meta: dict[str, Any], man: dict[str, Any]) -> dict[str, Any]:
    """Whether the candidate pool is a sample of a larger input, stated plainly."""
    if meta["source_type"] == "csv":
        s = (man.get("validation") or {}).get("sampling") or {}
        if s.get("method") == "stratified_reservoir":
            return {"capped": True, "unit": "rows", "cap": s.get("max_pool_rows"),
                    "message": (f"Large input: the candidate pool is a stratified random sample of "
                                f"{s.get('pool_rows'):,} rows drawn from all {s.get('rows_in_file'):,} "
                                "rows of the file (not the first rows); the selection is drawn from it.")}
        return {"capped": False}
    s = man.get("sampling") or {}
    notes = []
    if s.get("method") == "time_windows":
        notes.append(f"Large input: flows come from {s.get('window_count')} time windows spread evenly "
                     f"across the {s.get('capture_span_s', 0):,.0f} s capture ({s.get('packets_parsed'):,} "
                     f"of {s.get('packets_in_capture'):,} packets parsed), not from its first packets.")
    if s.get("pool_capped"):
        notes.append(f"The {s.get('flows_extracted'):,} extracted flows were reduced to a random pool of "
                     f"{s.get('pool_flows'):,} (pool cap) before selection.")
    if notes:
        return {"capped": True, "unit": "windows" if s.get("method") == "time_windows" else "flows",
                "cap": s.get("max_packets") if s.get("method") == "time_windows" else s.get("max_pool_flows"),
                "message": " ".join(notes)}
    return {"capped": False}


def summarize(run_dir: Path) -> dict[str, Any]:
    """Validation summary of a prepared set, read from the files ingestion wrote."""
    run_dir = Path(run_dir)
    meta = _read(run_dir / "input.json")
    if not meta:
        raise PrepareError(f"prepared set not found: {run_dir.name}", "run_missing", 404)
    man = _read(run_dir / MANIFEST)
    audit = _read(run_dir / "selection_audit.json")
    ps = man.get("prepared_set") or {}
    rules = [{"id": r["id"], "type": r["type"], "kind": r.get("kind", "admission"),
              "enabled": r.get("enabled", True), "fired": r.get("fired", False),
              "matched": r.get("matched", 0), "admitted": r.get("admitted", 0),
              "description": r.get("description", "")} for r in audit.get("rules", [])]
    run_id = f"{run_dir.parent.name}/{run_dir.name}"
    out: dict[str, Any] = {
        "run": run_id, "prepared_set": run_id,
        "source_type": meta["source_type"], "source_file": meta.get("source_file"),
        "source": ps.get("source") or {},
        "input_role": meta["input_role"], "evaluation_mode": meta["evaluation_mode"],
        "accuracy_available": bool(meta["capabilities"]["accuracy"]),
        "accuracy_unavailable_reasons": meta.get("accuracy_unavailable_reasons", []),
        "class_scheme": meta.get("class_scheme"), "selection_mode": meta.get("selection_mode"),
        "feature_match": meta.get("feature_match"),
        "rows_total": meta.get("rows_total"), "rows_selected": meta.get("rows_selected"),
        "label_distribution_selected": meta.get("label_distribution_selected") or {},
        "rules": rules, "rules_fired": audit.get("rules_fired", []),
        "notes": [], "non_validated": True,
        "large_input": _large_input(meta, man),
        "sampling": ps.get("sampling") or {},
        "class_counts": ps.get("class_counts") or {},
        "file_size_bytes": None,
        "downloads": [f for f in DOWNLOADABLE if (run_dir / f).exists()] if ps else [],
        "imported": man.get("imported"),
        "framing": FRAMING,
    }
    if meta["source_type"] == "csv":
        v = man.get("validation", {})
        out.update({
            "rows_read": v.get("rows_read"), "rows_in_pool": v.get("rows_in_pool"),
            "rows_usable": v.get("rows_usable"),
            "rows_dropped": v.get("rows_dropped_nan_inf"),
            "rows_excluded_out_of_taxonomy": v.get("rows_excluded_out_of_taxonomy"),
            "rows_excluded_missing_label": v.get("rows_excluded_missing_label"),
            "columns_present": (v.get("columns") or {}).get("present"),
            "columns_missing": (v.get("columns") or {}).get("missing", []),
            "label_column": (v.get("label") or {}).get("column"),
            "class_distribution": (v.get("label") or {}).get("distribution", {}),
            "other_attack": (v.get("label") or {}).get("other_attack"),
            "file_size_bytes": v.get("file_size_bytes"),
        })
        out["notes"] = list(v.get("notes") or [])
    else:
        cap, ext = man.get("capture", {}), man.get("extraction", {})
        samp = man.get("sampling") or {}
        out.update({
            "packets": samp.get("packets_in_capture", cap.get("packet_count")),
            "packets_parsed": samp.get("packets_parsed", cap.get("packet_count")),
            "capture_duration_s": samp.get("capture_span_s", cap.get("duration_s")),
            "flows_extracted": ext.get("flows"), "packets_skipped": ext.get("packets_skipped"),
            "class_distribution": {}, "file_size_bytes": cap.get("file_size_bytes"),
        })
        out["notes"] = list(cap.get("notes") or []) + ([ext["skipped_note"]] if ext.get("skipped_note") else [])
    cc = out["class_counts"]
    lost = (cc.get("lost_in_sampling") or []) + (cc.get("lost_in_selection") or [])
    if lost:
        out["notes"].append("Classes in the file but absent from the prepared set: " + ", ".join(lost)
                            + " — accuracy cannot be measured for them.")
    if cc.get("absent_in_file"):
        out["notes"].append("Classes of the class set not present in the file at all: "
                            + ", ".join(cc["absent_in_file"]) + ".")
    return out
