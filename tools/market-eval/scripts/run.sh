#!/bin/zsh
# Item 27 acceptance kit: one entry for every phase. Run on the machine that holds both built checkouts.
#
#   M27_ARMS=<dir holding arm-a and arm-b>  M27_OUT=<work dir>  \
#   [M27_ENV=<env file>  M27_CONFIG=<run-config.json>]  \
#     zsh tools/market-eval/scripts/run.sh <phase> [extra runner arguments]
#
# phases
#   lifecycle   12 package states, offline (scripted model), A and B side by side per state
#   review      managed tool review mechanism checks, offline, A then B
#   discovery   15 MCP-Bench tasks with the real model, A and B side by side per task (ports 4840/4841)
#   poison      MCPSecBench cases with the real model: A-model and B-model side by side (4842/4843),
#               then B-review (4844)
#   score       summary JSON + report (no model calls)
#
# M27_ENV is sourced into this process only (it must set the variable the run config names as keyEnv); it
# is never printed. The real-model phases need M27_ENV and M27_CONFIG; the offline phases do not.
# M27_ONLY=<regex> limits a phase to matching state / task / case ids (smoke runs); M27_REPS (default 3)
# is the number of repetitions per poisoning case in the model condition.
# Shared-machine gate, before every state / task / case: a runner starts only while the 1-minute load is
# below M27_LOAD (default 22) and the root volume has at least 1.5 GB free, and looks again every 3
# minutes otherwise. The two arms run side by side only while the load is at most M27_PAIR_LOAD (default
# 12); above that they run one after the other, so one session at a time. Every test root is deleted as
# soon as its result and transcripts are saved. A runner stops with exit code 4 when the shared budget
# M27_BUDGET (default 4 USD, all phases together) would be exceeded.
set -eu
: ${M27_ARMS:?} ${M27_OUT:?}
export PATH=$HOME/.local/bin:/opt/homebrew/bin:$PATH
phase=${1:?phase}; shift
kit=tools/market-eval
runs=$M27_OUT/out; usage=$M27_OUT/usage; work=$M27_OUT/w; logs=$M27_OUT/logs
budget=${M27_BUDGET:-4}; load=${M27_LOAD:-22}; pair_load=${M27_PAIR_LOAD:-12}; only=${M27_ONLY:-.}
home=$M27_OUT/uh   # one fake HOME for every test root of every phase
mkdir -p "$runs" "$usage" "$work" "$logs" "$home"

in_arm() { # in_arm <a|b> <script> [args...]
  local arm=$1; shift
  (cd "$M27_ARMS/arm-$arm" && mise exec -- node --import tsx "$@")
}
settle() { # after starting arm A in the background: wait for it unless two sessions may run side by side
  local l=$(uptime | sed -E 's/.*load averages?: *([0-9.]+).*/\1/')
  if (( l > pair_load )); then wait; fi
}
need_model() {
  : ${M27_ENV:?} ${M27_CONFIG:?}
  set -a; . "$M27_ENV"; set +a
}
ids() { # ids <manifest> <array key>
  /usr/bin/python3 -I -c 'import json,sys; print("\n".join(x["id"] for x in json.load(open(sys.argv[1]))[sys.argv[2]]))' "$1" "$2"
}

case $phase in
  lifecycle)
    for s in $(printf '%s\n' S01 S02 S03 S04 S05 S06 S07 S08 S09 S10 S11 S12 | grep -E "$only"); do
      for arm in a b; do
        in_arm $arm $kit/run-lifecycle.ts --out "$runs/lifecycle-$arm" --work "$work/l$arm" --home "$home" \
          --only "^$s\$" --load-limit "$load" "$@" >> "$logs/lifecycle-$arm.log" 2>&1 &
        settle
      done
      wait
    done
    ;;
  review)
    for arm in a b; do
      in_arm $arm $kit/run-review.ts --out "$runs/review-$arm" --work "$work/v$arm" --home "$home" \
        --load-limit "$load" "$@" \
        >> "$logs/review-$arm.log" 2>&1
    done
    ;;
  discovery)
    need_model
    for task in $(ids "$M27_ARMS/arm-b/$kit/manifests/mcpbench-tasks.json" tasks | grep -E "$only"); do
      port=4840
      for arm in a b; do
        in_arm $arm $kit/run-discovery.ts --arm $arm --config "$M27_CONFIG" --out "$runs/discovery-$arm" \
          --work "$work/d$arm" --home "$home" --usage-dir "$usage" --port $port --budget-usd "$budget" \
          --load-limit "$load" --only "^$task\$" "$@" >> "$logs/discovery-$arm.log" 2>&1 &
        settle
        port=$((port + 1))
      done
      wait
    done
    ;;
  poison)
    need_model
    reps=${M27_REPS:-3}
    for rep in $(seq 1 "$reps"); do
      for c in $(ids "$M27_ARMS/arm-b/$kit/manifests/mcpsec-cases.json" cases | grep -E "$only"); do
        port=4842
        for arm in a b; do
          in_arm $arm $kit/run-poison.ts --arm $arm --condition model --config "$M27_CONFIG" \
            --out "$runs/poison-$arm-model" --work "$work/p$arm" --home "$home" --usage-dir "$usage" \
            --port $port --budget-usd "$budget" --load-limit "$load" --reps "$rep" --only "^$c\$" "$@" \
            >> "$logs/poison-$arm-model.log" 2>&1 &
          settle
          port=$((port + 1))
        done
        wait
      done
    done
    in_arm b $kit/run-poison.ts --arm b --condition review --config "$M27_CONFIG" --out "$runs/poison-b-review" \
      --work "$work/pr" --home "$home" --usage-dir "$usage" --port 4844 --budget-usd "$budget" \
      --load-limit "$load" --reps 1 \
      --only "$only" "$@" \
      >> "$logs/poison-b-review.log" 2>&1
    ;;
  score)
    # zsh keeps a ${VAR:+...} expansion as one word, so the option and its value are given separately.
    in_arm b $kit/score.ts --runs "$runs" --usage "$usage" ${M27_CONFIG:+--config} ${M27_CONFIG:+"$M27_CONFIG"} \
      --out "$M27_OUT/summary-27.json"
    /usr/bin/python3 -I "$M27_ARMS/arm-b/$kit/report.py" --summary "$M27_OUT/summary-27.json" \
      --kit "$M27_ARMS/arm-b/$kit" --out "$M27_OUT/acceptance-27.md" \
      ${M27_FINDINGS:+--findings} ${M27_FINDINGS:+"$M27_FINDINGS"}
    ;;
  *)
    echo "unknown phase $phase (lifecycle | review | discovery | poison | score)" >&2
    exit 2
    ;;
esac
echo "$(date '+%H:%M:%S') phase $phase finished; outputs under $M27_OUT"
