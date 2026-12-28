#!/usr/bin/env bash
# Runs AGH on FrontierHarness Arena Lite (25 tasks) with Harbor.
#
#   run.sh smoke              five tasks, one attempt each
#   run.sh full               one job on the published dataset: every task, four attempts each
#   run.sh resume <job>       goes on with a job that was stopped
#   run.sh summary <job>      results, tokens and how each attempt ended
#
# Anything after the word is passed to Harbor. Needs in the environment: AGH_BENCH_API_KEY, OPENAI_BASE_URL. README.md lists the rest.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MODE="${1:-}"
JOBS_DIR="${JOBS_DIR:-$HERE/jobs}"
DATASET="${DATASET:-frontier-harness-eval/frontier-harness-eval-lite@1.0.0}"
MODEL="${MODEL:-deepseek-v4.1-flash-1017}"
HARBOR="${HARBOR_BIN:-harbor}"
ARTIFACT="${ARTIFACT:-$HERE/out/agh-linux-x64.tar.gz}"
# One for each thing that can break by itself: git, pictures, a service that has to stay up, a long job
# in a small container, and a call the interceptor refuses.
SMOKE_TASKS=(fix-git code-from-image kv-store-grpc pytorch-model-cli chess-best-move)

stop() {
  echo "run.sh: $1" >&2
  exit 2
}
need() {
  [ -n "${AGH_BENCH_API_KEY:-${OPENAI_API_KEY:-}}" ] || stop "AGH_BENCH_API_KEY is not set; nothing was started"
  [ -n "${OPENAI_BASE_URL:-}" ] || stop "OPENAI_BASE_URL is not set; nothing was started"
  command -v "$HARBOR" >/dev/null 2>&1 || stop "$HARBOR is not installed (Harbor 0.24 or later)"
  export PYTHONPATH="$HERE${PYTHONPATH:+:$PYTHONPATH}"
}

case "$MODE" in
  smoke | full)
    need
    [ -f "$ARTIFACT" ] || stop "no build at $ARTIFACT: run bash bench/arena/build.sh"
    JOB="${JOB_NAME:-agh-$MODE-$(printf '%s' "$MODEL" | tr '/: ' '---')-$(date +%Y%m%d-%H%M%S)}"
    chosen=()
    attempts="${ATTEMPTS:-4}"
    if [ "$MODE" = smoke ]; then
      # A dataset names its tasks with their organization in front.
      for task in "${SMOKE_TASKS[@]}"; do chosen+=(-i "*$task"); done
      attempts="${ATTEMPTS:-1}"
    fi
    [ -z "${OPENROUTER_PROVIDER:-}" ] || chosen+=(--ak "openrouter_provider=$OPENROUTER_PROVIDER")
    [ -z "${THINKING_LEVELS:-}" ] || chosen+=(--ak "thinking_levels=$THINKING_LEVELS")
    # Tasks from a folder are for trying things out; a round that is submitted uses the dataset.
    source=(-d "$DATASET")
    [ ! -d "$DATASET" ] || source=(-p "$DATASET")
    echo "job $JOB: $DATASET, $MODEL, $attempts attempts, ${CONCURRENCY:-4} at a time"
    "$HARBOR" run "${source[@]}" --agent agh_agent:AghAgent -m "$MODEL" \
      --ak "artifact=$ARTIFACT" --ak "image_input=${IMAGE_INPUT:-1}" \
      --ak "context_window=${CONTEXT_WINDOW:-1048576}" --ak "max_output_tokens=${MAX_OUTPUT_TOKENS:-131072}" \
      ${chosen[@]+"${chosen[@]}"} \
      -k "$attempts" -n "${CONCURRENCY:-4}" --jobs-dir "$JOBS_DIR" --job-name "$JOB" -y "${@:2}"
    python3 "$HERE/summary.py" "$JOBS_DIR/$JOB"
    ;;
  resume)
    [ -d "${2:-}" ] || stop "resume needs the folder of a job"
    need
    # Attempts that have a result are kept. What the caller adds goes to Harbor, such as
    # `-f <error type>` to run again the attempts that ended with that error.
    "$HARBOR" jobs resume -p "$2" "${@:3}"
    python3 "$HERE/summary.py" "$2"
    ;;
  summary)
    [ -d "${2:-}" ] || stop "summary needs the folder of a job"
    python3 "$HERE/summary.py" "$2"
    ;;
  *)
    sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//' >&2
    exit 2
    ;;
esac
