#!/usr/bin/env bash
# Turnkey runner for FrontierHarness Arena Lite 25 with AGH `lean` preset (no `reasoning_effort`).
#
# Subcommands:
#   smoke              Run 1 trial of `fix-git` to verify Docker, gateway, and token reporting.
#   full               Run all 25 Arena Lite tasks x 4 attempts = 100 trials.
#   summary <job_dir>  Print pass rate, cache hit rate, reasoning tokens, and config sanity check.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MODE="${1:-}"

LITE_25_TASKS=(
  caffe-cifar-10
  chess-best-move
  code-from-image
  constraints-scheduling
  dna-insert
  fix-code-vulnerability
  fix-git
  hf-model-inference
  kv-store-grpc
  large-scale-text-editing
  log-summary-date-ranges
  model-extraction-relu-logits
  nginx-request-logging
  polyglot-c-py
  portfolio-optimization
  prove-plus-comm
  pypi-server
  pytorch-model-cli
  rstan-to-pystan
  sparql-university
  sqlite-db-truncate
  sqlite-with-gcov
  tune-mjcf
  video-processing
  vulnerable-secret
)

summarize_job() {
  local job_dir="$1"
  local check_mode="${2:-}"
  python3 - "$job_dir" "$check_mode" <<'PY'
import glob
import json
import os
import sys

job_dir = sys.argv[1]
check_mode = sys.argv[2] if len(sys.argv) > 2 else ""
results = sorted(glob.glob(os.path.join(job_dir, "*", "result.json")))
if not results:
    print(f"No trial result.json files found under: {job_dir}")
    sys.exit(1)

scored = passes = ungraded = 0
inp = cache = out = reasoning = calls = 0
per_task = {}

for path in results:
    data = json.load(open(path, encoding="utf-8"))
    task = data.get("task_name") or os.path.basename(os.path.dirname(path)).split("__")[0]
    vr = data.get("verifier_result") or {}
    rewards = vr.get("rewards") if isinstance(vr, dict) else None
    exc = data.get("exception_info")
    ar = data.get("agent_result") or {}
    meta = ar.get("metadata") or {}
    toks = meta.get("tokens") or {}

    inp += int(ar.get("n_input_tokens") or 0)
    cache += int(ar.get("n_cache_tokens") or 0)
    out += int(ar.get("n_output_tokens") or 0)
    reasoning += int(toks.get("reasoning") or 0)
    calls += int(meta.get("model_calls") or 0)

    row = per_task.setdefault(task, [0, 0, 0])  # [pass, scored, ungraded]
    if rewards and "reward" in rewards:
        scored += 1
        row[1] += 1
        if float(rewards["reward"]) > 0:
            passes += 1
            row[0] += 1
    else:
        ungraded += 1
        row[2] += 1

pass_rate = (100.0 * passes / scored) if scored else 0.0
cache_rate = (100.0 * cache / inp) if inp else 0.0

print(f"=== Job Summary: {job_dir} ===")
print(f"Trials found   : {len(results)} (scored: {scored}, ungraded/infra: {ungraded})")
print(f"Verifier pass  : {passes}/{scored} ({pass_rate:.2f}%)")
print(f"Model calls    : {calls}")
print(f"Input tokens   : {inp:,} (cached: {cache:,}, cache hit: {cache_rate:.2f}%)")
print(f"Output tokens  : {out:,} (reasoning tokens: {reasoning:,})")
print("")
print("Per-task breakdown:")
for task in sorted(per_task):
    p, s, u = per_task[task]
    extra = f" (ungraded={u})" if u else ""
    print(f"  {task:<30} {p}/{s}{extra}")

if check_mode == "smoke":
    print("")
    if scored == 1 and passes == 1 and reasoning > 0:
        print(f"SMOKE OK: pass=1/1, reasoning_tokens={reasoning:,} — ready to run 'full'.")
    elif scored == 1 and passes == 1 and reasoning == 0:
        print("SMOKE WARNING: pass=1/1, but reasoning_tokens=0 (check if gateway disabled thinking or stripped reasoning_content).")
    else:
        print(f"SMOKE FAILED: pass={passes}/{scored} — inspect {job_dir} before running 'full'.")
        sys.exit(1)
elif scored > 0 and reasoning == 0:
    print("")
    print("WARNING: reasoning tokens = 0. Check whether your gateway/model endpoint has thinking disabled")
    print("or strips `reasoning_content` from responses.")
PY
}

if [ "$MODE" = "summary" ]; then
  JOB_TARGET="${2:-}"
  if [ -z "$JOB_TARGET" ]; then
    echo "Usage: bash tools/arena-lite25/run-lite25.sh summary <job_dir>" >&2
    exit 1
  fi
  summarize_job "$JOB_TARGET"
  exit 0
fi

if [ "$MODE" != "smoke" ] && [ "$MODE" != "full" ]; then
  echo "Usage:" >&2
  echo "  bash tools/arena-lite25/run-lite25.sh smoke" >&2
  echo "  bash tools/arena-lite25/run-lite25.sh full" >&2
  echo "  bash tools/arena-lite25/run-lite25.sh summary <job_dir>" >&2
  exit 1
fi

HARBOR_BIN="${HARBOR_BIN:-harbor}"
if ! command -v "$HARBOR_BIN" >/dev/null 2>&1; then
  echo "ERROR: '$HARBOR_BIN' CLI not found in PATH. Install Harbor (>= 0.24.0) or set HARBOR_BIN." >&2
  exit 1
fi

DEFAULT_ARTIFACT="$HERE/out/agh-linux-x64.tar.gz"
ARTIFACT="${ARTIFACT:-$DEFAULT_ARTIFACT}"
if [ "${REBUILD:-false}" = "true" ] || { [ ! -f "$ARTIFACT" ] && [ "$ARTIFACT" = "$DEFAULT_ARTIFACT" ]; }; then
  echo "Building AGH Linux artifact ($ARTIFACT)..."
  bash "$HERE/build.sh"
fi
if [ ! -f "$ARTIFACT" ]; then
  echo "ERROR: AGH Linux artifact not found at $ARTIFACT" >&2
  exit 1
fi

if [ -z "${OPENAI_BASE_URL:-}" ]; then
  echo "ERROR: OPENAI_BASE_URL is required (e.g. export OPENAI_BASE_URL=\"https://api.deepseek.com/v1\")." >&2
  exit 1
fi

MODEL="${MODEL:-deepseek-v4.1-flash-1017}"
JOBS_DIR="${JOBS_DIR:-jobs}"
PRESET="${PRESET:-lean}"
THINKING="${THINKING:-off}"
FORCE_THINKING="${FORCE_THINKING:-false}"
ALLOW_UNKNOWN_MODEL="${ALLOW_UNKNOWN_MODEL:-false}"
THINKING_LEVELS="${THINKING_LEVELS:-}"
DATASET="${DATASET:-frontier-harness-eval/frontier-harness-eval-lite@1.0.0}"
DATASET_DIR="${DATASET_DIR:-}"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
SAFE_MODEL="$(printf '%s' "$MODEL" | tr '/: ' '---')"

if [ -z "${AGH_BENCH_API_KEY:-}" ] && [ -z "${OPENAI_API_KEY:-}" ]; then
  echo "NOTE: Neither AGH_BENCH_API_KEY nor OPENAI_API_KEY is set; AGH will connect without an API key." >&2
fi

export PYTHONPATH="$HERE${PYTHONPATH:+:$PYTHONPATH}"

DATASET_ARGS=()
if [ -n "$DATASET_DIR" ]; then
  DATASET_ARGS=(-p "$DATASET_DIR")
  if [ "$MODE" = "smoke" ]; then
    DATASET_ARGS+=(-i "fix-git")
  else
    for task in "${LITE_25_TASKS[@]}"; do
      DATASET_ARGS+=(-i "$task")
    done
  fi
else
  DATASET_ARGS=(-d "$DATASET")
  if [ "$MODE" = "smoke" ]; then
    DATASET_ARGS+=(-i "fix-git")
  fi
fi

AGENT_KWARGS=(
  --ak "artifact=$ARTIFACT"
  --ak "preset=$PRESET"
  --ak "thinking=$THINKING"
  --ak "time_limit=task"
  --ak "force_thinking=$FORCE_THINKING"
  --ak "allow_unknown_model=$ALLOW_UNKNOWN_MODEL"
)
if [ -n "$THINKING_LEVELS" ]; then
  AGENT_KWARGS+=(--ak "thinking_levels=$THINKING_LEVELS")
fi

EXTRA_ARGS=()
if [ "${UPLOAD:-false}" = "true" ]; then
  EXTRA_ARGS+=(--upload)
fi

if [ "$MODE" = "smoke" ]; then
  JOB_NAME="${JOB_NAME:-agh-${PRESET}-smoke-${SAFE_MODEL}-${TIMESTAMP}}"
  ATTEMPTS=1
  CONCURRENCY=1
else
  JOB_NAME="${JOB_NAME:-agh-${PRESET}-lite25-${SAFE_MODEL}-${TIMESTAMP}}"
  ATTEMPTS="${ATTEMPTS:-4}"
  CONCURRENCY="${CONCURRENCY:-6}"
fi

echo "=== Running AGH Arena Lite 25 ($MODE) ==="
echo "Job name    : $JOB_NAME"
echo "Model       : $MODEL"
echo "Base URL    : $OPENAI_BASE_URL"
echo "Preset      : $PRESET (thinking=$THINKING, force_thinking=$FORCE_THINKING, wire reasoning_effort omitted by default)"
echo "Attempts    : -k $ATTEMPTS, concurrency: -n $CONCURRENCY"
echo "Artifact    : $ARTIFACT"
echo ""

"$HARBOR_BIN" run \
  "${DATASET_ARGS[@]}" \
  --agent "agh_agent:AghAgent" \
  -m "$MODEL" \
  "${AGENT_KWARGS[@]}" \
  --ae "OPENAI_BASE_URL=$OPENAI_BASE_URL" \
  -k "$ATTEMPTS" \
  -n "$CONCURRENCY" \
  --jobs-dir "$JOBS_DIR" \
  --job-name "$JOB_NAME" \
  "${EXTRA_ARGS[@]}"

summarize_job "$JOBS_DIR/$JOB_NAME" "$MODE"
