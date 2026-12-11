#!/bin/bash
# Runs one phase of the acceptance on the run machine, one batch (= one arm, one Host boot) after another.
#   scripts/run-all.sh <smoke|smoke-a|smoke-b|smoke-128|check-128|item04|window|item05|ruler128|pins|item05-b1|item05-rest|item05-ruler-b2|item05-ruler-a2|ruler128-b|ruler128-a> [extra run.ts flags]
#   BUDGET    hard stop in USD for the phase's budget directory (default 4; lower it by what the smoke spent)
# Environment (defaults fit mbp):
#   ACC_ROOT  ~/rsi-eval-runs/acc-1211           holds arm-a/ arm-b/ run-config.tokenhub.json kb.env
#   WORK      $ACC_ROOT/compaction-eval          data/ and out/ live here
#   PORT      4820                               proxy port of this phase (4820..4829)
# Machine gates are in scripts/gate.sh. While the 1-minute load is above 12 only one AGH session runs,
# otherwise two: batches of all phases take turns through two slot directories under out/. Phases that
# run side by side need different PORT values.
set -uo pipefail
phase="${1:?phase}"; shift || true
extra=("$@")
ACC_ROOT="${ACC_ROOT:-$HOME/rsi-eval-runs/acc-1211}"
WORK="${WORK:-$ACC_ROOT/compaction-eval}"
PORT="${PORT:-4820}"
CFG="$ACC_ROOT/run-config.tokenhub.json"
ENVFILE="$ACC_ROOT/kb.env"
HERE="$(cd "$(dirname "$0")" && pwd)"
LOCK="$WORK/out/.session-lock"
mkdir -p "$WORK/out/logs"

SLOT=""
take_slot() { # one AGH session at a time while the 1-minute load is above 12, two otherwise
  local SESSIONS quiet=0
  while :; do
    SESSIONS=1
    if [ "$quiet" = 0 ]; then eval "$("$HERE/gate.sh")"; else eval "$("$HERE/gate.sh" 2>/dev/null)"; fi
    quiet=1
    if [ "$SESSIONS" = 1 ]; then
      if [ ! -d "$LOCK-2" ] && mkdir "$LOCK" 2>/dev/null; then SLOT="$LOCK"; return 0; fi
    else
      if mkdir "$LOCK" 2>/dev/null; then SLOT="$LOCK"; return 0; fi
      if mkdir "$LOCK-2" 2>/dev/null; then SLOT="$LOCK-2"; return 0; fi
    fi
    sleep 20
  done
}

batch() { # batch <checkout a|b> <arm> <budget dir> <suites> <real|offline> [flags...]
  local checkout="$1" arm="$2" out="$3" suites="$4" mode="$5"; shift 5
  take_slot
  trap 'rmdir "$SLOT" 2>/dev/null' EXIT
  echo "== $(date '+%H:%M:%S') batch arm=$arm suites=$suites mode=$mode out=$out $* (slot ${SLOT##*/})"
  local kit="$ACC_ROOT/arm-$checkout/tools/compaction-eval/scripts/kit.sh"
  if [ "$mode" = real ]; then
    KIT_ENV="$ENVFILE" "$kit" "$checkout" run.ts --arm "$arm" --suites "$suites" --config "$CFG" --out "$out" \
      --data "$WORK/data" --port "$PORT" --label "$phase" "$@" ${extra[@]+"${extra[@]}"} 2>&1 | grep --line-buffered -v '^Toolchain OK'
  else
    "$kit" "$checkout" run.ts --arm "$arm" --suites "$suites" --config "$CFG" --out "$out" \
      --data "$WORK/data" --port "$PORT" --label "$phase" --offline "$@" ${extra[@]+"${extra[@]}"} 2>&1 | grep --line-buffered -v '^Toolchain OK'
  fi
  rmdir "$SLOT" 2>/dev/null; trap - EXIT
}

O4="$WORK/out/item04"; O5="$WORK/out/item05"
case "$phase" in
  smoke)   # a thin slice of every suite on every arm; spend counts toward the item budgets
    batch b b "$O4/smoke" longbench:compact,longbench:nocompact,trajectory real --shard 1/20 --budget-usd 0.5
    batch a a "$O4/smoke" longbench:compact,trajectory real --shard 1/20 --budget-usd 0.5
    batch b b "$O5/smoke" ruler:compact,ruler:nocompact,failure,replay,replay:real real --shard 1/5 --budget-usd 0.5 --concurrent
    batch a a "$O5/smoke" ruler:compact,failure,replay,replay:real real --shard 1/5 --budget-usd 0.5 --concurrent
    ;;
  smoke-b) # tester-branch half of the smoke only
    batch b b "$O4/smoke" longbench:compact,longbench:nocompact,trajectory real --shard 1/20 --budget-usd 0.5
    batch b b "$O5/smoke" ruler:compact,ruler:nocompact,failure,replay,replay:real real --shard 1/5 --budget-usd 0.5 --concurrent
    ;;
  smoke-a)
    batch a a "$O4/smoke" longbench:compact,trajectory real --shard 1/20 --budget-usd 0.5
    batch a a "$O5/smoke" ruler:compact,failure,replay,replay:real real --shard 1/5 --budget-usd 0.5 --concurrent
    ;;
  smoke-128) # one 128k RULER item on the tester branch: checks the four-part delivery and what it costs
    batch b b "$O5/smoke" ruler:compact real --tiers 128k --limit 1 --budget-usd 0.5
    ;;
  check-128) # the same item offline (scripted answers, stand-in summaries): checks the delivery, spends nothing
    batch b b "$WORK/out/check" ruler:compact offline --tiers 128k --limit 1
    ;;
  item04)  # A and B alternate by half so that neither arm runs on a cache the other warmed
    batch b b "$O4" longbench:compact,longbench:nocompact,trajectory real --shard 1/2 --budget-usd "${BUDGET:-4}"
    batch a a "$O4" longbench:compact,trajectory real --shard 1/2 --budget-usd "${BUDGET:-4}"
    batch a a "$O4" longbench:compact,trajectory real --shard 2/2 --budget-usd "${BUDGET:-4}"
    batch b b "$O4" longbench:compact,longbench:nocompact,trajectory real --shard 2/2 --budget-usd "${BUDGET:-4}"
    ;;
  window)  # TC-04-04: the deployment declares a 32000-token model window
    batch b b "$O4" window real --profile-window 32000 --budget-usd "${BUDGET:-4}"
    batch a a "$O4" window real --profile-window 32000 --budget-usd "${BUDGET:-4}"
    ;;
  item05)  # replay never forwards a request (stand-in summaries, scripted turns); replay:real is the
           # real-model confirmation of five of them
    batch a a "$O5" ruler:compact,failure,replay,replay:real real --shard 1/2 --budget-usd "${BUDGET:-4}" --concurrent
    batch b b "$O5" ruler:compact,ruler:nocompact,failure,replay,replay:real real --shard 1/2 --budget-usd "${BUDGET:-4}" --concurrent
    batch b b "$O5" ruler:compact,ruler:nocompact,failure,replay,replay:real real --shard 2/2 --budget-usd "${BUDGET:-4}" --concurrent
    batch a a "$O5" ruler:compact,failure,replay,replay:real real --shard 2/2 --budget-usd "${BUDGET:-4}" --concurrent
    ;;
  # The same work as item05 / ruler128 in smaller pieces, for when the budget has to be spent in priority order
  # (after a compaction the model looks the material up again, which makes RULER cost several times the smoke).
  item05-b1)
    batch b b "$O5" ruler:compact,ruler:nocompact,failure,replay,replay:real real --shard 1/2 --budget-usd "${BUDGET:-4}" --concurrent
    ;;
  item05-rest) # the other half of the failure trajectories and replays, both arms
    batch a a "$O5" failure,replay,replay:real real --shard 2/2 --budget-usd "${BUDGET:-4}" --concurrent
    batch b b "$O5" failure,replay,replay:real real --shard 2/2 --budget-usd "${BUDGET:-4}" --concurrent
    ;;
  item05-ruler-b2)
    batch b b "$O5" ruler:compact,ruler:nocompact real --shard 2/2 --budget-usd "${BUDGET:-4}"
    ;;
  item05-ruler-a2)
    batch a a "$O5" ruler:compact real --shard 2/2 --budget-usd "${BUDGET:-4}"
    ;;
  ruler128-b)
    batch b b "$O5" ruler:compact real --tiers 128k --budget-usd "${BUDGET:-4}"
    ;;
  ruler128-a)
    batch a a "$O5" ruler:compact real --tiers 128k --budget-usd "${BUDGET:-4}"
    ;;
  one)     # one batch by hand: one <checkout a|b> <arm> <item04|item05> <suites> [run.ts flags]
    c="${extra[0]}"; a="${extra[1]}"; o="$WORK/out/${extra[2]}"; su="${extra[3]}"
    extra=(${extra[@]+"${extra[@]:4}"})
    batch "$c" "$a" "$o" "$su" real --budget-usd "${BUDGET:-4}"
    ;;
  ruler128) # 128k tier, "after compaction" only (no baseline fits the 128k model window): material in four parts
    batch b b "$O5" ruler:compact real --tiers 128k --budget-usd "${BUDGET:-4}"
    batch a a "$O5" ruler:compact real --tiers 128k --budget-usd "${BUDGET:-4}"
    ;;
  pins)    # B+pins: in-process HostedSessions with the pins on; offline, so it can never spend
    batch b bpins-sync "$O4" longbench:compact,trajectory offline
    batch b bpins-async "$O5" ruler:compact,failure,replay offline --concurrent
    ;;
  *) echo "unknown phase $phase" >&2; exit 2 ;;
esac
echo "== $(date '+%H:%M:%S') phase $phase finished"
