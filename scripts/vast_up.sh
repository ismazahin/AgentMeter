#!/usr/bin/env bash
# Phase E/47 — bring the AgentMeter GPU backend up on a fresh Vast.ai instance, in ONE command.
#
#   export HF_TOKEN=hf_...                       # needs access to Llama-3-8B + gemma-2-9b (gated)
#   export AGENTMETER_CONTROL_PLANE_URL=https://<project-ref>.supabase.co/functions/v1/agentmeter
#   export AGENTMETER_RUN_TOKEN_SECRET=...       # = the control-plane secret RUN_TOKEN_SECRET
#   export AGENTMETER_BACKEND_SECRET=...         # = the control-plane secret BACKEND_SECRET
#   export AGENTMETER_ALLOWED_ORIGINS=https://agentmeter.pages.dev   # your front-end origin(s)
#   bash scripts/vast_up.sh                      # quick tunnel (random trycloudflare.com URL)
#   CF_TUNNEL_TOKEN=eyJ... CF_TUNNEL_HOSTNAME=gpu.example.org bash scripts/vast_up.sh   # named tunnel
#
# The backend REGISTERS its public URL with the control plane by itself (and heartbeats every
# 60 s): the front-end gets the URL from the control plane — nothing to paste. Users log in at
# the front-end; the backend only accepts requests carrying a run token the control plane issued.
#
# Optional:  VAST_API_KEY=...  IDLE_MIN=45  -> destroy the instance after 45 idle minutes
#            AGENTMETER_DATA_DIR=/workspace  (persistent disk: models, jobs, prepared sets)
#            PRELOAD_STUDY=1  (download all 5 study models before starting, the old behaviour;
#                             default: only the models marked "download at start-up" in Admin)
#            VERIFY=<model id>|all  (load it in 4-bit as a smoke test; default: none)
#            PORT=8000   SKIP_INSTALL=1
#            AGENTMETER_IDS_MODEL=/path/ids_rf.joblib  (else the IDS model stored in Admin › IDS model
#                             is downloaded by scripts/vast_ids.py; with neither, the demo IDS only)
#            CLOUD_PREP_SECRET=...  (= the control-plane secret CLOUD_PREP_SECRET: also starts the data
#                             preparation service here, scripts/prep_local.py, so uploads are prepared on
#                             this machine, never while a benchmark runs; without it nobody can upload)
#
# Steps: check env -> install deps -> check CUDA/GPU -> download the models marked "download at
# start-up" (the rest download on first use) -> start ONE server process in REAL mode (it refuses
# to start without GPU/bitsandbytes/control-plane secrets — no mock fallback) -> start Cloudflare
# Tunnel -> write its URL to $LOGS/public_url -> the backend registers it with the control plane.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"
PORT="${PORT:-8000}"
DATA="${AGENTMETER_DATA_DIR:-/workspace}"
LOGS="$DATA/agentmeter-logs"
mkdir -p "$LOGS"
export HF_HOME="${HF_HOME:-$DATA/hf}"           # model weights on the persistent disk
export PYTHONUNBUFFERED=1
# One at a time on this machine: a benchmark or a data preparation, never both (agentmeter/server/gpulock.py)
export AGENTMETER_BUSY_LOCK="${AGENTMETER_BUSY_LOCK:-$DATA/agentmeter.busy.lock}"

T0=$SECONDS
say()  { printf '\n\033[1m==> %s\033[0m  [+%dm%02ds]\n' "$*" $(( (SECONDS - T0) / 60 )) $(( (SECONDS - T0) % 60 )); }
die()  { printf '\n\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

# --- 1. environment ------------------------------------------------------------------
say "1/6 checking settings"
[ -n "${HF_TOKEN:-}" ] || die "HF_TOKEN is not set (needed for the gated Llama-3 / gemma-2 weights)."
# AGENTMETER_WORKER_URL is the older name of AGENTMETER_CONTROL_PLANE_URL
export AGENTMETER_CONTROL_PLANE_URL="${AGENTMETER_CONTROL_PLANE_URL:-${AGENTMETER_WORKER_URL:-}}"
for v in AGENTMETER_CONTROL_PLANE_URL AGENTMETER_RUN_TOKEN_SECRET AGENTMETER_BACKEND_SECRET; do
  [ -n "${!v:-}" ] || die "$v is not set — the backend only runs jobs the control plane authorised (docs/DEPLOY.md)."
done
case "$AGENTMETER_CONTROL_PLANE_URL" in https://*) ;; *) die "AGENTMETER_CONTROL_PLANE_URL must start with https://";; esac
[ "${#AGENTMETER_RUN_TOKEN_SECRET}" -ge 16 ] || die "AGENTMETER_RUN_TOKEN_SECRET is shorter than 16 characters."
[ "${#AGENTMETER_BACKEND_SECRET}" -ge 16 ] || die "AGENTMETER_BACKEND_SECRET is shorter than 16 characters."
if [ -z "${AGENTMETER_ALLOWED_ORIGINS:-}" ]; then
  echo "WARNING: AGENTMETER_ALLOWED_ORIGINS is not set: only the backend's own /service page will work"
  echo "         (a Vercel / Cloudflare Pages front-end will be blocked by CORS). Set it to e.g."
  echo "         https://agentmeter.vercel.app and re-run."
fi
echo "data dir: $DATA   HF_HOME: $HF_HOME   logs: $LOGS"
# the tunnel URL is written here once known; the backend re-reads it on every heartbeat
export AGENTMETER_PUBLIC_URL_FILE="$LOGS/public_url"
export AGENTMETER_LOG_DIR="$LOGS"          # agentmeter-explain.log: the written explanation, live
rm -f "$AGENTMETER_PUBLIC_URL_FILE"
[ -n "${CF_TUNNEL_HOSTNAME:-}" ] && echo "https://$CF_TUNNEL_HOSTNAME" > "$AGENTMETER_PUBLIC_URL_FILE"

# --- 2. dependencies ------------------------------------------------------------------
if [ "${SKIP_INSTALL:-0}" != "1" ]; then
  say "2/6 installing Python dependencies"
  python3 -m pip install -q --upgrade pip
  python3 -m pip install -q -r requirements.txt -r requirements-gpu.txt -r requirements-pcap.txt
  python3 -m pip install -q --no-deps cicflowmeter==0.2.0
  # The full PDF report (WeasyPrint) needs Pango's native libraries. Install them, then verify
  # WeasyPrint can actually RENDER - a library-presence check is not enough and the report
  # silently drops to the plain fallback when rendering fails, so make any failure loud here.
  apt-get update -qq >/dev/null 2>&1 || true
  apt-get install -y -qq libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz0b >/dev/null 2>&1 \
    || apt-get install -y -qq libpango-1.0-0 libpangoft2-1.0-0 >/dev/null 2>&1 || true
  if python3 -c "import weasyprint; weasyprint.HTML(string='<p>ok</p>').write_pdf()" >/dev/null 2>&1; then
    say "2/6 WeasyPrint OK: full PDF report enabled"
  else
    printf '\n\033[1;31m%s\033[0m\n' "########################################################################"
    printf '\033[1;31m%s\033[0m\n'   "## WEASYPRINT CANNOT RENDER - reports will use the PLAIN fallback     ##"
    printf '\033[1;31m%s\033[0m\n'   "## layout. Fix the Pango / WeasyPrint install before relying on a      ##"
    printf '\033[1;31m%s\033[0m\n'   "## report. Diagnose with:  python3 -c 'import weasyprint'              ##"
    printf '\033[1;31m%s\033[0m\n'   "########################################################################"
  fi
else
  say "2/6 skipping install (SKIP_INSTALL=1)"
fi

# --- 3. GPU ---------------------------------------------------------------------------
say "3/6 checking CUDA / GPU"
command -v nvidia-smi >/dev/null || die "nvidia-smi not found: this is not a GPU instance."
nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader
python3 - <<'PY' || die "PyTorch cannot see the GPU (CUDA). Pick a Vast template with CUDA >= 12.1 + PyTorch."
import torch, sys
ok = torch.cuda.is_available()
print("torch", torch.__version__, "CUDA", torch.version.cuda, "available:", ok)
if ok: print("GPU:", torch.cuda.get_device_name(0), round(torch.cuda.get_device_properties(0).total_memory / 2**30, 1), "GB")
sys.exit(0 if ok else 1)
PY

# --- 4. models ------------------------------------------------------------------------
say "4/6 models marked for start-up: access check, download to $HF_HOME (the rest download on first use)"
PRE=(); [ "${PRELOAD_STUDY:-0}" = "1" ] && PRE=(--all-study)
python3 scripts/vast_models.py --verify "${VERIFY:-none}" ${PRE[@]+"${PRE[@]}"} \
  || die "models are not ready (see the message above) — the server will not start in real mode."
export HF_HUB_OFFLINE=1        # from here on nothing is fetched: a missing model fails loudly

# --- the IDS gate's model: copied by vast_start.ps1, else fetched from the control plane ------
if [ -n "${AGENTMETER_IDS_MODEL:-}" ] && [ -f "$AGENTMETER_IDS_MODEL" ]; then
  echo "IDS model: $AGENTMETER_IDS_MODEL (copied to this instance)"
elif ids_out="$(python3 scripts/vast_ids.py --out "$DATA/ids")"; then
  printf '%s\n' "$ids_out" | sed '$d'
  export AGENTMETER_IDS_MODEL="$(printf '%s\n' "$ids_out" | tail -n 1)"
else
  echo "IDS model: none fetched — the IDS gate offers the bundled demo model only (Admin › IDS model)"
fi

# --- 5. server (ONE process, REAL provider, loopback only — the tunnel is the way in) ---
say "5/6 starting the AgentMeter backend (provider REAL) on 127.0.0.1:$PORT"
if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
  die "something already listens on port $PORT (an earlier run?). Stop it: pkill -f serve.py"
fi
GUARD=()
if [ -n "${VAST_API_KEY:-}" ] && [ -n "${IDLE_MIN:-}" ]; then
  GUARD=(--auto-destroy --idle-timeout "$IDLE_MIN")
  echo "cost guard: the instance DESTROYS itself after $IDLE_MIN idle minutes with no job (disk is lost)."
else
  echo "cost guard: off (set VAST_API_KEY and IDLE_MIN to destroy the instance when idle)."
fi
nohup python3 scripts/serve.py --provider real --host 127.0.0.1 --port "$PORT" \
  ${GUARD[@]+"${GUARD[@]}"} > "$LOGS/server.log" 2>&1 &
echo $! > "$LOGS/server.pid"
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then break; fi
  if ! kill -0 "$(cat "$LOGS/server.pid")" 2>/dev/null; then
    tail -n 30 "$LOGS/server.log" >&2; die "the server exited (see above / $LOGS/server.log)."
  fi
  sleep 1
done
curl -fsS "http://127.0.0.1:$PORT/health" | python3 -c 'import json,sys; h=json.load(sys.stdin); assert h["provider"]=="real", h; print("health:", h["provider"], h["gpu"]["name"], "| models on disk:", sum(h["models_local"].values()), "/ 5")' \
  || die "the server is up but not in REAL mode — refusing to expose it."

# --- 6. Cloudflare Tunnel ---------------------------------------------------------------
say "6/6 Cloudflare Tunnel"
if ! command -v cloudflared >/dev/null; then
  arch="$(uname -m)"; case "$arch" in x86_64) a=amd64;; aarch64|arm64) a=arm64;; *) die "unknown arch $arch";; esac
  curl -fsSL -o /usr/local/bin/cloudflared \
    "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$a"
  chmod +x /usr/local/bin/cloudflared
fi
cloudflared --version
if [ -n "${CF_TUNNEL_TOKEN:-}" ]; then
  # (a) NAMED tunnel: created once in the Cloudflare dashboard with a public hostname on your
  # domain pointing at http://localhost:$PORT. The hostname never changes between sessions.
  nohup cloudflared tunnel --no-autoupdate run --token "$CF_TUNNEL_TOKEN" > "$LOGS/tunnel.log" 2>&1 &
  echo $! > "$LOGS/tunnel.pid"
  sleep 5
  [ -n "${CF_TUNNEL_HOSTNAME:-}" ] || die "set CF_TUNNEL_HOSTNAME (the public hostname of the named tunnel) so the backend can register it."
  URL="https://$CF_TUNNEL_HOSTNAME"
else
  # (b) QUICK tunnel: no account needed; a NEW random https://*.trycloudflare.com URL each time.
  # Vast's own portal opens several quick tunnels at start-up, and Cloudflare answers a burst of
  # them with "429 Too Many Requests": try again, waiting longer each time, before giving up.
  URL=""
  for attempt in 1 2 3 4 5 6 7 8; do
    nohup cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:$PORT" > "$LOGS/tunnel.log" 2>&1 &
    echo $! > "$LOGS/tunnel.pid"
    for _ in $(seq 1 60); do
      URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOGS/tunnel.log" | grep -v 'api\.trycloudflare' | head -n1 || true)"
      [ -n "$URL" ] && break
      kill -0 "$(cat "$LOGS/tunnel.pid")" 2>/dev/null || break        # cloudflared gave up (e.g. 429)
      sleep 1
    done
    [ -n "$URL" ] && break
    kill "$(cat "$LOGS/tunnel.pid")" 2>/dev/null || true
    wait_s=$((attempt * 30))
    echo "no tunnel address yet (attempt $attempt: $(grep -oE 'status [0-9]+' "$LOGS/tunnel.log" | tail -n1 || echo 'no answer')); trying again in ${wait_s}s"
    sleep "$wait_s"
  done
  [ -n "$URL" ] || { tail -n 20 "$LOGS/tunnel.log" >&2; die "no trycloudflare URL appeared after 8 tries (Cloudflare may be limiting quick tunnels: rent again later, or use a named tunnel, CF_TUNNEL_TOKEN)."; }
fi
echo "$URL" > "$AGENTMETER_PUBLIC_URL_FILE"

# --- registration: the backend picks the URL up within ~5 s and registers with the control plane ---
REG=""
for _ in $(seq 1 30); do
  if curl -fsS "$AGENTMETER_CONTROL_PLANE_URL/api/health" >/dev/null 2>&1; then REG=ok; break; fi
  sleep 1
done
[ -n "$REG" ] || echo "WARNING: the control plane at $AGENTMETER_CONTROL_PLANE_URL did not answer /api/health — check the URL; the backend keeps retrying."

# --- the data preparation service: on THIS machine, lowest CPU priority, own quick tunnel ---
PREP="not started (set CLOUD_PREP_SECRET to prepare uploads on this machine)"
if [ -n "${CLOUD_PREP_SECRET:-}" ]; then
  if pgrep -f "scripts/prep_local.py" >/dev/null 2>&1; then
    PREP="already running"
  else
    nohup nice -n 19 python3 scripts/prep_local.py run \
      > "$LOGS/prep.log" 2>&1 &
    echo $! > "$LOGS/prep.pid"
    PREP="started (log $LOGS/prep.log); it registers with the control plane within a minute"
  fi
fi
echo "data preparation service: $PREP"

# --- stored sessions' PDFs: rebuild only those in an older layout (every rental, idempotent) ---
# Runs from the control plane's copies, so it does not matter which machine this is. One PDF at a
# time under the machine lock, lowest priority, and always after a waiting benchmark or preparation.
REBUILD="not started (no control plane)"
if [ -n "${AGENTMETER_CONTROL_PLANE_URL:-}" ] && [ -n "${AGENTMETER_BACKEND_SECRET:-}" ] && [ "${REBUILD_PDFS:-1}" != "0" ]; then
  nohup nice -n 19 python3 scripts/rebuild_pdfs.py --stale-only --gentle > "$LOGS/rebuild_pdfs.log" 2>&1 &
  REBUILD="checking stored PDFs in the background (log $LOGS/rebuild_pdfs.log, REBUILD_PDFS=0 turns it off)"
fi
echo "PDF rebuild: $REBUILD"

# --- vLLM for the written explanation (its own environment; transformers until it is ready) ---
VLLM="off (VLLM_EXPLAINER=0)"
if [ "${VLLM_EXPLAINER:-1}" != "0" ]; then
  nohup nice -n 19 bash scripts/install_vllm_explainer.sh > "$LOGS/vllm_install.log" 2>&1 &
  VLLM="installing in the background (log $LOGS/vllm_install.log); explanations use transformers until it is ready"
fi
echo "vLLM explainer: $VLLM"

cat <<EOF

============================================================================
 AgentMeter backend is UP — provider REAL on $(nvidia-smi --query-gpu=name --format=csv,noheader | head -n1)
   start-up took $(( (SECONDS - T0) / 60 )) min $(( (SECONDS - T0) % 60 )) s (models not marked for start-up download on first use)
   backend URL : $URL
   health      : $URL/health
   logs        : $LOGS/server.log   $LOGS/tunnel.log   $LOGS/prep.log
   preparation : $PREP

 Registered with the control plane: $AGENTMETER_CONTROL_PLANE_URL
   The front-end finds this backend through the control plane — nothing to paste. Log in and
   the Run button turns on (GPU online). Check: grep "control plane" $LOGS/server.log

 Stop billing when done:  destroy the instance in the Vast console (or: vastai destroy instance <id>).
 Stopping (pausing) still bills for disk.  Stop only the backend: bash scripts/vast_down.sh
============================================================================
EOF
