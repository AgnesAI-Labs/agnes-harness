#!/bin/zsh
# Runs the same slice of items on each arm in turn, slice after slice, one AGH session at a time, so no arm
# runs long before the other (A/B interleaved, as the 03 sheet asks) and nothing runs side by side while
# the machine is loaded. Spends model calls. From anywhere on mbp:
#
#   CTX_ROOT=~/rsi-eval-runs/acc-1211 CTX_OUT=<out> CTX_ARMS="a b bp" CTX_BUDGET_DIR=<out>/budget-02 CTX_BUDGET=4 \
#   CTX_TOTAL=80 CTX_STEP=10 <kit>/run-interleaved.sh --suite bfcl --set single
#
# Arms a and b run from $CTX_ROOT/arm-a and arm-b; bp and bh from arm-b. Ports: a 4810, b 4811, bp 4812, bh 4813.
# Every slice passes the load and disk gates of run-arm.sh first. A file <out>/STOP ends the loop cleanly.
set -u
: ${CTX_ROOT:?} ${CTX_OUT:?} ${CTX_ARMS:?} ${CTX_BUDGET_DIR:?} ${CTX_BUDGET:?} ${CTX_TOTAL:?}
export CTX_ENV=${CTX_ENV:-$CTX_ROOT/kb.env} CTX_CONFIG=${CTX_CONFIG:-$CTX_ROOT/run-config.tokenhub.json} CTX_OUT CTX_BUDGET_DIR CTX_BUDGET
step=${CTX_STEP:-10}
# CTX_PORT_SHIFT moves the four ports up (a second chain in another output folder uses 4814..4817).
shift_by=${CTX_PORT_SHIFT:-0}
typeset -A port; port=(a $((4810 + shift_by)) b $((4811 + shift_by)) bp $((4812 + shift_by)) bh $((4813 + shift_by)))
from=${CTX_FROM:-0}
while [ $from -lt $CTX_TOTAL ]; do
  for arm in ${=CTX_ARMS}; do
    [ -e "$CTX_OUT/STOP" ] && { echo "STOP file found"; exit 0; }
    [ -e "$CTX_BUDGET_DIR/BUDGET_EXHAUSTED" ] && { echo "budget spent: $CTX_BUDGET_DIR"; exit 4; }
    case $arm in a) dir=$CTX_ROOT/arm-a ;; *) dir=$CTX_ROOT/arm-b ;; esac
    echo "=== $(date '+%H:%M:%S') arm $arm items $from..$((from + step - 1)) $*"
    (cd $dir && CTX_ARM=$arm CTX_PORT=$port[$arm] tools/context-eval/run-arm.sh "$@" --slice $from:$((from + step))) || echo "arm $arm slice $from exited with $?"
  done
  from=$((from + step))
done
echo "=== $(date '+%H:%M:%S') all slices done"
