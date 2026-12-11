#!/bin/zsh
# One runner process of the context evaluation kit (items 02 and 03). Spends model calls. From the root of
# the arm's code copy on mbp:
#
#   CTX_ENV=<env file> CTX_CONFIG=<run-config.json> CTX_OUT=<out> CTX_ARM=a CTX_PORT=4810 \
#   CTX_BUDGET_DIR=<out>/budget-02 CTX_BUDGET=4 tools/context-eval/run-arm.sh --suite bfcl --set single
#
# The env file must set the variable the run config names as keyEnv; it is sourced into this process only
# and never printed. Two gates are checked before starting (mbp is shared):
#   load  the 1-minute load must be below CTX_MAX_LOAD (22); otherwise wait and look again every 3 minutes.
#         While the load is above 12 only one AGH session may run at a time, so arms are run one after
#         another (run-interleaved.sh), never side by side.
#   disk  `df -k /` must show at least CTX_MIN_FREE_KB (1.5 GB) available; otherwise the script stops.
set -eu
: ${CTX_ENV:?} ${CTX_CONFIG:?} ${CTX_OUT:?} ${CTX_ARM:?} ${CTX_PORT:?} ${CTX_BUDGET_DIR:?} ${CTX_BUDGET:?}
export PATH=$HOME/.local/bin:/opt/homebrew/bin:$PATH
free_kb=$(df -k / | awk 'NR==2 {print $4}')
if [ "$free_kb" -lt "${CTX_MIN_FREE_KB:-1572864}" ]; then
  echo "$(date '+%H:%M:%S') only $free_kb KB free on /; not starting (gate ${CTX_MIN_FREE_KB:-1572864} KB)"
  exit 3
fi
while :; do
  load=$(uptime | sed 's/.*load averages*: *//' | awk '{print $1}' | tr -d ,)
  if awk "BEGIN{exit !($load >= ${CTX_MAX_LOAD:-22})}"; then
    echo "$(date '+%H:%M:%S') 1-minute load $load is not below ${CTX_MAX_LOAD:-22}; waiting 180 s"
    sleep 180
  else
    echo "$(date '+%H:%M:%S') 1-minute load $load, $free_kb KB free; starting"
    break
  fi
done
set -a; . "$CTX_ENV"; set +a
exec mise exec -- node tools/toolchain/run.mjs exec tsx tools/context-eval/run.ts --config "$CTX_CONFIG" --arm "$CTX_ARM" \
  --out "$CTX_OUT" --port "$CTX_PORT" --budget-dir "$CTX_BUDGET_DIR" --budget-usd "$CTX_BUDGET" "$@"
