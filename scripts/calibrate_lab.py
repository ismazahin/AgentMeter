#!/usr/bin/env python3
"""Calibrate the lab SAW targets (configs/lab.yaml) from the most recent real-GPU lab run.

Live-lab captures (input_role lab_pcap) run under configs/lab.yaml, whose scoring targets
ship as placeholders. After a finished lab benchmark, run this to pin latency_s / vram_mb /
tokens_total to that run's real measurements, then commit configs/lab.yaml so the next GPU
bring-up picks it up. Accuracy (accuracy_pct) is left unchanged (GPU-independent).

  python scripts/calibrate_lab.py                  # newest lab run under results/pcap_runs/
  python scripts/calibrate_lab.py <run_dir|json>   # a specific lab run
  python scripts/calibrate_lab.py --preview         # show the proposal, do not write
  python scripts/calibrate_lab.py --rule median

Only real-GPU lab_pcap sessions are accepted. The actual calibration (and its real-GPU /
single-GPU guards) is delegated to scripts/calibrate_targets.py.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PCAP_RUNS = ROOT / "results" / "pcap_runs"
LAB_CONFIG = ROOT / "configs" / "lab.yaml"
CALIBRATE = ROOT / "scripts" / "calibrate_targets.py"
PUSH_BRANCH = "claude/cool-ride-mitmzl"


def _is_lab(run_dir: Path) -> bool:
    """A prepared set is a live-lab capture when its input.json input_role is lab_pcap."""
    try:
        meta = json.loads((run_dir / "input.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return meta.get("input_role") == "lab_pcap"


def _results(run_dir: Path) -> Path | None:
    f = run_dir / "session_results.json"
    return f if f.is_file() else None


def _newest_lab_run() -> Path | None:
    if not PCAP_RUNS.is_dir():
        return None
    cands = []
    for d in PCAP_RUNS.iterdir():
        if d.is_dir() and _is_lab(d):
            r = _results(d)
            if r:
                cands.append((r.stat().st_mtime, r))
    return max(cands)[1] if cands else None


def _resolve(arg: str | None) -> Path | None:
    if not arg:
        return _newest_lab_run()
    p = Path(arg)
    if p.is_dir():
        if not _is_lab(p):
            raise SystemExit(f"{p} is not a lab_pcap run (checked input.json input_role)")
        return _results(p)
    return p if p.is_file() else None


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("run", nargs="?",
                    help="a lab run dir or its session_results.json; "
                         "default: the newest real-GPU lab run under results/pcap_runs/")
    ap.add_argument("--rule", choices=("best", "median"), default="best")
    ap.add_argument("--preview", action="store_true",
                    help="print the proposal only; do not write configs/lab.yaml")
    a = ap.parse_args(argv)

    res = _resolve(a.run)
    if not res:
        raise SystemExit("no lab run found under results/pcap_runs/ "
                         "(run a lab benchmark first, or pass a run explicitly)")
    print(f"lab run: {res.parent.name}  ({res})\n", flush=True)

    cmd = [sys.executable, str(CALIBRATE), str(res), "--rule", a.rule]
    if not a.preview:
        cmd += ["--write", str(LAB_CONFIG)]
    rc = subprocess.run(cmd).returncode
    if rc == 0 and not a.preview:
        print(f"\nconfigs/lab.yaml updated. Commit and push so the next GPU bring-up uses it:")
        print(f"  git add configs/lab.yaml")
        print(f"  git commit -m 'Calibrate lab SAW targets from a real GPU run'")
        print(f"  git push -q origin HEAD:{PUSH_BRANCH}")
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
