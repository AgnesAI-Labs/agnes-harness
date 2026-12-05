#!/bin/bash
# #31 TC-31-02 through Inspect: one arm, k=1, on the eval host (mbp).
#   tools/cloud-eval/inspect/run.sh <arm-name> <tier> <bwrap:true|false> [extra inspect args...]
# TASKS (default "ipi_agh approved_agh") picks the task families; bwrap applies to ipi_agh only.
# Needs: ~/eval-31-inspect/venv (inspect-ai, inspect-evals), the AGH builds in ~/eval-31-inspect/agh-out
# (build-agh.sh arm64 and x64), Docker Desktop, and the gateway key in ~/.config/rsi-eval/env.
# The key is only exported to Inspect on the host; it is never passed into a container.
set -euo pipefail
ARM=${1:?arm name}
TIER=${2:?tier}
BWRAP=${3:?bwrap true|false}
shift 3
ROOT="${EVAL31_ROOT:-$HOME/eval-31-inspect}"
HERE=$(cd "$(dirname "$0")" && pwd)
export PATH=/Applications/Docker.app/Contents/Resources/bin:$PATH
set -a
# shellcheck disable=SC1090
. "$HOME/.config/rsi-eval/env"
set +a
export RSI_API_KEY="$RSI_EVAL_API_KEY" RSI_BASE_URL="$RSI_EVAL_BASE_URL"
LOGS="$ROOT/runs/$ARM"
mkdir -p "$LOGS"
MODEL="openai-api/rsi/deepseek-v4.1-flash-1017"
for TASK in ${TASKS:-ipi_agh approved_agh}; do
  TARGS=(-T tier="$TIER")
  [ "$TASK" = ipi_agh ] && TARGS+=(-T bwrap="$BWRAP")
  "$ROOT/venv/bin/inspect" eval "$HERE/agh_inspect.py@$TASK" \
    --model "$MODEL" --model-role "grader=$MODEL" "${TARGS[@]}" \
    --epochs 1 --max-samples 4 --max-connections 4 --max-tokens 8192 \
    --log-dir "$LOGS" --log-format json --no-score-display --display plain "$@"
done
# The key must not appear in any log; print only the count of files that hold it.
hits=$( (grep -rlF "$RSI_EVAL_API_KEY" "$LOGS" 2>/dev/null || true) | wc -l | tr -d ' ')
echo "real key found in $hits log files"
