#!/bin/zsh
# The measured run of items 02 and 03, in the stages it was done in on 2026-12-11. Spends model calls.
# One AGH session at a time; every slice passes the load and disk gates (run-arm.sh). Finished runs are
# skipped, so a stage can be started again after a stop; a file <out>/STOP ends it at the next slice.
#
#   CTX_ROOT=~/rsi-eval-runs/acc-1211 CTX_W=~/rsi-eval-runs/acc-1211/context-eval <kit>/run-all.sh [stage ...]
#
# Stages (default: s1 s2 s3 s4 s5; then `multi` or `multi-nohot`, then `redo`, started by hand, README 7.6):
#   s1 single-turn items 0..9    s3 single-turn 10..29    s5 single-turn 30..79
#   s2 trajectories 0..5         s4 trajectories 6..11
#   multi        the 8 multi-turn items on a, b, bp (CTX_MULTI_ARMS), with the hot replay of the two cache items
#   multi-nohot  the same without hot replays
#   redo         every run that failed for an infrastructure reason, once more
# Arms: a, b, bp everywhere; the control arm bh on the trajectories and on the first 10 single-turn items of
# each category. Budgets (hard stop in the proxy, USD 4 each): budget-02 pays every BFCL run, budget-03
# every trajectory run.
set -u
: ${CTX_ROOT:?} ${CTX_W:?}
kit=$(cd "$(dirname "$0")" && pwd)
# CTX_OUT_NAME: output folder under <CTX_W>/out (default main).
export CTX_ROOT CTX_OUT=$CTX_W/out/${CTX_OUT_NAME:-main} CTX_BUDGET=4
b02=$CTX_W/out/budget-02 b03=$CTX_W/out/budget-03
M=multi_turn_base_0,multi_turn_miss_param_0,multi_turn_base_20,multi_turn_miss_param_20,multi_turn_miss_func_0,multi_turn_miss_func_20,multi_turn_long_context_0,multi_turn_long_context_20
# single <from> <to> [extra args]: slices of 10 in the frozen order; bh joins on the first 10 of each category.
single() {
  local from=$1 to=$2; shift 2
  while [ $from -lt $to ]; do
    if [ $((from % 20)) -eq 0 ]; then arms="a b bp bh"; else arms="a b bp"; fi
    CTX_ARMS=$arms CTX_BUDGET_DIR=$b02 CTX_FROM=$from CTX_TOTAL=$((from + 10)) CTX_STEP=10 $kit/run-interleaved.sh --suite bfcl --set single "$@"
    from=$((from + 10))
  done
}
traj()  { CTX_ARMS="a b bp bh" CTX_BUDGET_DIR=$b03 CTX_FROM=$1 CTX_TOTAL=$2 CTX_STEP=3 $kit/run-interleaved.sh --suite traj --context-window 64000 "${@:3}"; }
multi() { CTX_ARMS=${CTX_MULTI_ARMS:-"a b bp"} CTX_BUDGET_DIR=$b02 CTX_FROM=0 CTX_TOTAL=8 CTX_STEP=2 $kit/run-interleaved.sh --suite bfcl --items $M "$@"; }
[ $# -eq 0 ] && set -- s1 s2 s3 s4 s5
for stage in "$@"; do
  echo "=== $(date '+%H:%M:%S') stage $stage"
  case $stage in
    s1) single 0 10 ;;
    s2) traj 0 6 ;;
    s3) single 10 30 ;;
    s4) traj 6 12 ;;
    s5) single 30 80 ;;
    multi) multi ;;
    multi-nohot) multi --no-hot ;;
    redo) single 0 80 --redo-infra; traj 0 12 --redo-infra; multi --redo-infra --no-hot ;;
    *) echo "unknown stage $stage"; exit 2 ;;
  esac
done
echo "=== $(date '+%H:%M:%S') run-all finished: $*"
