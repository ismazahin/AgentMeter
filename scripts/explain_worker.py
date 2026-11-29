"""The explainer's model process in its own vLLM environment (scripts/install_vllm_explainer.sh).

    <vllm venv>/bin/python scripts/explain_worker.py --worker <in.json> <out.json>

The same worker as `python -m agentmeter.session.explain --worker`, but it loads only
agentmeter/session (the request, check and reply code needs the standard library alone), never the
whole package: that environment has vLLM and its torch, not the benchmark's dependencies.
"""
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
pkg = types.ModuleType("agentmeter")
pkg.__path__ = [str(ROOT / "agentmeter")]        # agentmeter/__init__.py (every submodule) is skipped
sys.modules["agentmeter"] = pkg

from agentmeter.session import explain  # noqa: E402

if __name__ == "__main__":
    if sys.argv[1:2] != ["--worker"] or len(sys.argv) != 4:
        print("usage: explain_worker.py --worker <in.json> <out.json>", file=sys.stderr)
        sys.exit(2)
    sys.exit(explain._worker_main(sys.argv[2:]))
