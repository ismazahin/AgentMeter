"""Run a prepared user input run (CSV or PCAP) through the EXISTING pipeline.

Nothing here re-implements execution or measurement. It prepares two files in
the user run's directory, then calls the existing Phase 6 runner:

  session_scenarios.csv  one row per selected flow: `flow_id` (scenario id, hidden),
                         the model-visible feature columns (input.json
                         `feature_columns`), and `label` (held out). The
                         identification columns (IPs, ports, timestamps) are not
                         written, so they cannot reach a prompt.
  session_config.yaml    the base config (e.g. configs/run_full_l4.yaml for
                         Colab: hf + 4-bit NF4 + require_gpu) with per-session
                         overrides: run.models (<=4), dataset -> the CSV above,
                         storage -> <run_dir>/session.db, and classes -> the
                         run's class set.

`runner.run_full(session_config)` then does what it always does: one
`agentmeter.run.worker` subprocess per model, SEQUENTIALLY (the OS reclaims VRAM
when each exits); each worker loads scenarios with DatasetLoader (label
isolation), runs Pipeline + make_instrumented_hook (MetricsCollector) via
get_provider, and persists every scenario atomically — resumable on a crash.

6-class runs: the Decide agent and normalize_class read `classes` from the config,
so setting classes to the 5 study classes + "Other Attack" is all that is needed
for Decide to offer and accept it. 5-class runs get the base config's classes
unchanged, so they behave exactly as before.
"""
from __future__ import annotations

import copy
import json
import os
from pathlib import Path
from typing import Any, Optional

import pandas as pd
import yaml

from ..config import PROJECT_ROOT, load_config
from ..ingest.csv_input import OTHER_ATTACK
from ..data.context import ALERT_CONTEXT_CSV, alert_context
from ..pipeline.agents import prompt_version
from ..pipeline.triage import (OTHER_ATTACK_CLASSTYPE, OTHER_ATTACK_PRIORITY, gate_config, severity_table,
                               triage_table)
from ..ingest.unified import load_input_run

MAX_MODELS = 4
SESSION_DB = "session.db"
SCENARIOS_CSV = "session_scenarios.csv"
SESSION_CONFIG = "session_config.yaml"
RESULTS_JSON = "session_results.json"
UNLABELLED = "UNLABELLED"   # placeholder held-out label for efficiency-only runs (never scored)
OTHER_ATTACK_MITRE = "N/A - outside the 5-class study taxonomy"
CANONICAL_MODELS_CONFIG = PROJECT_ROOT / "configs" / "run_full_l4.yaml"


class SessionError(ValueError):
    """The session request is invalid (model count, run dir, locked DB …)."""


def canonical_models() -> list[str]:
    """The fixed 5-model set of the locked study (read, never modified)."""
    try:
        return list(load_config(CANONICAL_MODELS_CONFIG).get("run.models") or [])
    except FileNotFoundError:
        return []


def validate_models(models: list[str], max_models: int = MAX_MODELS) -> list[str]:
    models = [str(m).strip() for m in models if str(m).strip()]
    if not models:
        raise SessionError(f"choose 1 to {max_models} models to benchmark")
    if len(models) > max_models:
        raise SessionError(
            f"at most {max_models} models per benchmark session (got {len(models)}: "
            f"{', '.join(models)}).")
    if len(set(models)) != len(models):
        raise SessionError(f"duplicate model in {models}")
    return models


def _locked_dbs() -> set[Path]:
    from ..analysis.analyze import _validated_study_dbs
    return _validated_study_dbs()


def prepare_session(run_dir: str | Path, models: list[str], *,
                    base_config: Optional[str] = None,
                    provider: Optional[str] = None,
                    ids: Any = None, precision: Optional[str] = None,
                    agents: Optional[int] = None, sample: Optional[dict[str, Any]] = None,
                    max_models: int = MAX_MODELS) -> dict[str, Any]:
    """Write session_scenarios.csv + session_config.yaml into run_dir and return
    what the session will do. Raises SessionError / InputContractError.

    ids: None/False = every selected flow goes to the LLM agents; True or {"threshold": t} = the
    IDS gate scores them first and only the flagged flows are triaged (agentmeter/ids).
    max_models: the web service keeps the default 4; the research CLI (scripts/benchmark.py) raises
    it so the full 5-model study set can run in one session."""
    run_dir = Path(run_dir).resolve()
    models = validate_models(models, max_models)
    run = load_input_run(run_dir)               # contract check (input.json + selected_flows)
    meta = run.metadata
    db_path = run_dir / SESSION_DB
    if db_path.resolve() in _locked_dbs():
        raise SessionError(f"refusing to write a session into the locked study DB ({db_path})")

    base = load_config(base_config)
    data = copy.deepcopy(base.data)

    # --- class set: 5 study classes, or the run's 6-class scheme ---------------------
    base_classes = list(base.get("classes") or [])
    scheme = meta.get("class_scheme")
    six = bool(scheme and scheme.get("name") == "6-class")
    is_lab = bool(scheme and scheme.get("name") == "lab-6")
    classes = list(scheme["classes"]) if six else base_classes
    if six:
        if classes[:-1] != base_classes or classes[-1] != OTHER_ATTACK:
            raise SessionError(f"unexpected 6-class scheme {classes} (base classes {base_classes})")
        data.setdefault("mitre", {})[OTHER_ATTACK] = OTHER_ATTACK_MITRE
        data["triage"] = {**triage_table(data), OTHER_ATTACK: OTHER_ATTACK_PRIORITY}
        data["severity"] = {**severity_table(data), OTHER_ATTACK: OTHER_ATTACK_CLASSTYPE}
    data["classes"] = classes
    data["triage"] = triage_table(data)            # the policy this session is triaged under
    data["severity"] = severity_table(data)
    data["triage_gate"] = gate_config(data)
    data.setdefault("pipeline", {})["prompt_version"] = prompt_version(data)
    # the cell of an experiment: model size (quantization) and pipeline size; 4-bit, 4 agents by default
    from .experiment import ExperimentError, apply_variant
    try:
        apply_variant(data, precision, agents)
    except ExperimentError as e:
        raise SessionError(str(e)) from e

    # --- scenarios: hidden id + model-visible features + held-out label ---------------
    feats = list(meta["feature_columns"])
    scen = run.selected[["flow_id"] + feats].copy()
    if run.labels is not None:
        scen["label"] = run.labels["label"].to_numpy()
    else:
        scen["label"] = UNLABELLED
    # --- the IDS gate: only flows it flags reach the LLM agents -------------------------
    from ..ids.model import IdsError
    from ..ids.stage import (IDS_JSON, IDS_RESULTS_CSV, apply_ids, apply_stored_scores, has_stored_scores,
                             normalize_ids_option)
    try:
        ids_opt = normalize_ids_option(ids)
        ids_info = None
        for stale in (IDS_JSON, IDS_RESULTS_CSV):       # a previous session's IDS output in this folder
            (run_dir / stale).unlink(missing_ok=True)
        if ids_opt is not None and has_stored_scores(run_dir):
            # the traffic analysis already scored these flows (data preparation): reuse its scores
            scen, ids_info = apply_stored_scores(run_dir, scen, ids_opt, labelled=run.labels is not None)
        elif ids_opt is not None:
            scen, ids_info = apply_ids(run_dir, scen, feats, ids_opt, labelled=run.labels is not None)
    except IdsError as e:
        raise SessionError(str(e)) from e
    if ids_info is not None and not len(scen):
        raise SessionError(f"the IDS flagged none of the {ids_info['n_flows_in']} flows at threshold "
                           f"{ids_info['threshold']:.3f}: there is nothing for the LLM agents to triage "
                           "(lower the threshold or select more flows)")
    # the alerts the user chose after seeing the file: how many, and which attack classes
    if sample:
        scen, data["sample"] = pick_alerts(scen, sample, labelled=run.labels is not None)
        if not len(scen):
            raise SessionError("no alert of the chosen attack classes in this data")
    scen.to_csv(run_dir / SCENARIOS_CSV, index=False)
    summary = is_lab and bool(data.get("alert_summary"))
    (run_dir / ALERT_CONTEXT_CSV).unlink(missing_ok=True)
    if summary:           # counted over every alert of the prepared set, before the user's sample
        alert_context(run.selected).to_csv(run_dir / ALERT_CONTEXT_CSV, index=False)
    if ids_info is not None:                       # the IDS that decided which flows were triaged
        data["ids"] = {**ids_info["model"], "threshold": ids_info["threshold"]}
    else:
        data.pop("ids", None)

    data.setdefault("run", {})
    data["run"]["models"] = models
    data["run"]["auto_analyze"] = False          # session scoring replaces analyze
    # A service backend runs many sessions against the same downloaded models (HF_HUB_OFFLINE):
    # deleting a model's cache after it finishes (the locked study's disk-safety setting) would
    # make every later session with that model fail. Measurements are unaffected either way.
    data["run"]["cleanup_model_cache_after"] = False
    data.setdefault("model", {})["name"] = models[0]
    if provider:
        data["model"]["provider"] = provider
    # the inference engine for real models (transformers by default; vLLM when the GPU server
    # runs with --engine vllm / AGENTMETER_ENGINE=vllm) — 4-bit NF4 either way
    engine = (os.environ.get("AGENTMETER_ENGINE") or "").strip().lower()
    if engine and engine != "transformers" and data["model"].get("provider") == "hf":
        if engine != "vllm":
            raise SessionError(f"unknown engine {engine!r} (transformers | vllm)")
        if (precision or "4bit") != "4bit":
            raise SessionError("the vLLM engine runs 4-bit only; 8-bit and 16-bit need the transformers engine")
        data["model"]["engine"] = "vllm"
    data["dataset"] = {
        "path": str(run_dir / SCENARIOS_CSV),
        "label_column": "label",
        "id_column": "flow_id",                  # scenario_id; hidden from the model
        "drop_columns": [],
        "limit": None,
        "max_feature_chars": base.get("dataset.max_feature_chars", 4000),
        "label_map": {},                         # labels are already canonical
        "drop_labels": [],
        # lab-v1: a lab set carries per-flow Nginx and Suricata joins (http_details.csv,
        # suricata_alerts.csv) beside the flows CSV; the loader adds the Request details
        # and sensor blocks to the prompt. The model-visible fields are whitelisted.
        "lab_details": is_lab,
        # prompt version triage-4: the short alert summary and its related alerts
        **({"alert_summary": True} if summary else {}),
    }
    if is_lab:
        # the agents' input contract for lab data; part of the settings fingerprint so a
        # lab run never pools with a public-dataset run (design 6, phase 6).
        data["input_format"] = "lab-v1"
    data["storage"] = {"sqlite_path": str(db_path)}
    data["session"] = {                          # informational; not read by the runner
        "source_run": str(run_dir), "base_config": str(base.path),
        "class_scheme": (meta.get("class_scheme") or {}).get("name") or ("6-class" if six else "5-class"),
        "evaluation_mode": meta["evaluation_mode"], "non_validated": True,
    }
    cfg_path = run_dir / SESSION_CONFIG
    cfg_path.write_text(yaml.safe_dump(data, sort_keys=False), encoding="utf-8")

    canon = set(canonical_models())
    return {
        "run_dir": str(run_dir), "config_path": str(cfg_path), "db_path": str(db_path),
        "models": [{"model": m, "canonical": m in canon} for m in models],
        "classes": classes, "six_class": six, "n_flows": int(len(scen)), "ids": ids_info,
        "provider": data["model"].get("provider"), "metadata": meta,
    }


def run_session(run_dir: str | Path, models: list[str], *, base_config: Optional[str] = None,
                provider: Optional[str] = None, fresh: bool = False,
                environment: Optional[dict[str, Any]] = None,
                run_id: Optional[str] = None, ids: Any = None, precision: Optional[str] = None,
                agents: Optional[int] = None, experiment: Optional[dict[str, Any]] = None,
                explain: bool = True, sample: Optional[dict[str, Any]] = None,
                max_models: int = MAX_MODELS) -> dict[str, Any]:
    """Prepare, execute (existing sequential runner), score, and write
    <run_dir>/session_results.json. Returns the results payload."""
    from ..run.runner import run_full
    from .scoring import score_session, write_results

    plan = prepare_session(run_dir, models, base_config=base_config, provider=provider, ids=ids,
                           precision=precision, agents=agents, sample=sample, max_models=max_models)
    if plan.get("ids"):
        from .. import telemetry
        i = plan["ids"]
        telemetry.emit("ids", f"IDS gate: {i['n_flagged']} of {i['n_flows_in']} flows flagged at threshold "
                              f"{i['threshold']:.3f}; only those go to the LLM agents.")
    real = plan["provider"] == "hf"
    ops = ops_settings()
    # Phase 46: GPU board power, sampled from THIS (parent) process while the worker
    # subprocesses run — the measured process is untouched. Real (GPU) runs only.
    sampler = None
    if real:
        from .power import PowerSampler
        sampler = PowerSampler(interval_s=ops["sample_interval_s"])
        sampler.start()
    elif os.environ.get("AGENTMETER_TEST_SYNTHETIC_GPU") == "1":     # TEST ONLY: the GPU charts in E2E
        from .power import PowerSampler
        sampler = PowerSampler(interval_s=0.1)
        sampler.start_synthetic()
    hook = None
    if sampler is not None and sampler.method and ops["idle_sample_s"] > 0:
        def hook(model_label: str) -> None:      # GPU idle between workers: idle power baseline
            from .. import telemetry
            telemetry.emit("idle", f"Measuring the GPU's idle power for {ops['idle_sample_s']:g} s (the energy baseline).", model=model_label)
            sampler.idle_window(model_label, ops["idle_sample_s"])
    try:
        result = run_full(config_path=plan["config_path"], fresh=fresh, auto_analyze=False,
                          before_model=hook, run_id=run_id)
    finally:
        energy = sampler.stop() if sampler is not None else None
    from .. import telemetry
    telemetry.emit("scoring", "Every flow measured. Scoring: efficiency (SAW), statistical tests, validity check.")
    payload = score_session(plan, run_id=result.run_id)
    if environment is None:                     # CLI: describe this machine the same way
        from ..server.runtime import environment as _env
        environment = _env("real" if real else "mock")
    # Phase E: provider, GPU, driver/CUDA and library versions — traceability only.
    payload["environment"] = environment
    # Phase 46: additive analyses (agents, latency distribution, effect sizes, cost and
    # energy, decision helper, identity) — read the DB + scored payload, change nothing.
    from .analyses import add_analyses
    from .price import resolve_price
    price = resolve_price(ops["gpu_usd_per_hour"]) if real else None
    telemetry.emit("analysis", "Analyses: agents, latency, output reliability, cost and energy, stability, trends.")
    add_analyses(payload, db_path=plan["db_path"], run_id=result.run_id, run_dir=plan["run_dir"],
                 config_data=load_config(plan["config_path"]).data, price=price, energy=energy)
    # Phase 45: rule-base stage 3 — external HF metadata as CONTEXT (model_context +
    # recommendation_stage3). Runs after scoring on a copy; never fails the session.
    from .stage3 import add_stage3
    add_stage3(payload)
    from .experiment import ungrade, variant_block
    payload.setdefault("session", {})["variant"] = variant_block(precision, agents)
    if not payload["session"]["variant"]["standard"]:
        ungrade(payload)                           # the score targets are set for 4-bit, 4 agents
    if experiment:
        payload["session"]["experiment"] = experiment
    write_results(Path(plan["run_dir"]) / RESULTS_JSON, payload)
    telemetry.emit("results", "Results written; the PDF report is generated on request.")
    # the flow explorer's data: every flow, every agent (own file per run, never in the results)
    from .analyses import flows_file, lab_flow_details
    label_of = {pm["model"]: pm.get("db_label") or pm["model"] for pm in payload.get("per_model") or []}
    cfg_data = load_config(plan["config_path"]).data
    from ..ids.stage import read_ids
    _, ids_df = read_ids(Path(plan["run_dir"]))
    ids_scores = dict(zip(ids_df["flow_id"].astype(str), ids_df["score"].astype(float))) if ids_df is not None else None
    # a lab-v1 run also records the Request details each flow showed the agents (the flow explorer)
    lab_details = lab_flow_details(plan["run_dir"]) if (cfg_data.get("dataset") or {}).get("lab_details") else None
    (Path(plan["run_dir"]) / f"flows_{result.run_id}.json").write_text(
        json.dumps(flows_file(plan["db_path"], result.run_id, label_of,
                              labelled=bool((payload.get("session") or {}).get("accuracy_available")),
                              triage=triage_table(cfg_data), severity=severity_table(cfg_data),
                              ids_scores=ids_scores, lab_details=lab_details)), encoding="utf-8")
    # Last step: the explainer writes this session's explanations from its finished results, in
    # its own process, after every measured model has released the GPU. Never fails the session.
    if not explain:                  # a cell of an experiment: one explanation for the experiment instead
        telemetry.emit("explained", "No explanation for this run: the experiment is explained as a whole.")
        return payload
    from .explain import explain_session
    telemetry.emit("explain", "Writing the explanation from this session's results.")
    ex = explain_session(payload, plan["run_dir"], real=bool(real))
    telemetry.emit("explained", {"ok": "Explanation written.", "partial": "Explanation written; some parts use the standard text.",
                                 "skipped": "No explanation written (" + str(ex.get("reason") or "") + ").",
                                 "failed": "The explanation could not be written; the standard text is shown."}.get(ex.get("status"), "Explanation step finished."))
    return payload


def pick_alerts(scen, sample: dict[str, Any], labelled: bool):
    """(the alerts to triage, what was chosen): `classes` keeps only those reference labels
    (labelled data), `n` keeps that many, taken in turn from each class so every class is
    represented. Deterministic: the same alerts for the same choice, on every run."""
    import hashlib

    import pandas as pd
    classes = [str(c) for c in sample.get("classes") or []]
    if classes and labelled:
        scen = scen[scen["label"].astype(str).isin(classes)]
    key = scen["flow_id"].astype(str).map(lambda f: hashlib.sha256(("alerts:" + f).encode()).hexdigest())
    scen = scen.assign(_k=key.to_numpy()).sort_values("_k")
    n = int(sample.get("n") or 0)
    if n and n < len(scen):
        if labelled:
            scen = scen.assign(_r=scen.groupby(scen["label"].astype(str)).cumcount()).sort_values(["_r", "_k"]).head(n)
            scen = scen.drop(columns=["_r"])
        else:
            scen = scen.head(n)
    scen = scen.drop(columns=["_k"]).sort_values("flow_id").reset_index(drop=True)
    chosen = {"n": n or None, "classes": sorted(classes) if classes and labelled else None}
    return scen, chosen


def ops_settings() -> dict[str, Any]:
    """Phase-46 operational settings from config.yaml (never the locked run config):
    pricing.gpu_usd_per_hour (env AGENTMETER_GPU_USD_PER_HOUR), energy.sample_interval_s
    (env AGENTMETER_POWER_SAMPLE_S) and energy.idle_sample_s (env AGENTMETER_IDLE_SAMPLE_S)."""
    import os
    try:
        cfg = load_config(None)
        price, interval = cfg.get("pricing.gpu_usd_per_hour"), cfg.get("energy.sample_interval_s")
        idle = cfg.get("energy.idle_sample_s")
    except Exception:  # noqa: BLE001
        price, interval, idle = None, None, None
    idle = os.environ.get("AGENTMETER_IDLE_SAMPLE_S") or idle
    try:
        idle = max(0.0, min(60.0, float(idle if idle not in (None, "") else 5.0)))
    except (TypeError, ValueError):
        idle = 5.0
    price = os.environ.get("AGENTMETER_GPU_USD_PER_HOUR") or price
    interval = os.environ.get("AGENTMETER_POWER_SAMPLE_S") or interval or 0.5
    try:
        price = float(price) if price not in (None, "") else None
    except (TypeError, ValueError):
        price = None
    try:
        interval = max(0.05, float(interval))
    except (TypeError, ValueError):
        interval = 0.5
    return {"gpu_usd_per_hour": price, "sample_interval_s": interval, "idle_sample_s": idle}


def read_scenarios(run_dir: str | Path) -> pd.DataFrame:
    return pd.read_csv(Path(run_dir) / SCENARIOS_CSV)
