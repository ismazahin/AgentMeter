#!/usr/bin/env bash
# vLLM for the session explainer, in its own Python environment (vLLM pins its own torch; the
# benchmark's environment is never touched). Run on the GPU machine; scripts/vast_up.sh starts it
# in the background on every rental. Until it finishes (.ready), explanations use transformers.
#
#   bash scripts/install_vllm_explainer.sh        # about 5 to 10 minutes, about 8 GB of disk
#
# Settings: AGENTMETER_VLLM_VENV (default /workspace/vllm-venv), VLLM_SPEC (default "vllm>=0.11").
set -euo pipefail
V="${AGENTMETER_VLLM_VENV:-/workspace/vllm-venv}"
if [ -f "$V/.ready" ]; then echo "vLLM explainer: ready ($V)"; exit 0; fi
PY="$(command -v python3)"
echo "vLLM explainer: installing into $V with $PY ($("$PY" --version 2>&1))"
case "$V" in /*/*) ;; *) echo "AGENTMETER_VLLM_VENV must be an absolute path below /"; exit 1;; esac
[ -d "$V" ] && rm -rf -- "$V"            # an earlier install that did not finish
"$PY" -m venv "$V" || { "$PY" -m pip install -q virtualenv && "$PY" -m virtualenv -q "$V"; }
"$V/bin/python" -m pip install -q --upgrade pip
"$V/bin/python" -m pip install -q "${VLLM_SPEC:-vllm>=0.11}"
# the explainer's worker needs nothing else (scripts/explain_worker.py loads only agentmeter/session)
"$V/bin/python" -c "import vllm, torch; print('vllm', vllm.__version__, 'torch', torch.__version__, 'CUDA', torch.cuda.is_available())"
touch "$V/.ready"
echo "vLLM explainer: ready ($V)"
