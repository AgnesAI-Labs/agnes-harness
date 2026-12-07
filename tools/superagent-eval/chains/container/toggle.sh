#!/bin/sh
# Disable or enable the Superagent package and wait until the host reports it done (sa-ops/toggle.mts returns once the
# command is received). Usage: toggle.sh disable|enable
. /eval-tools/chains/container/env.sh
/eval-tools/chains/container/sa.sh toggle.mts "$1"
want=running; [ "$1" = disable ] && want=disabled
i=0; while [ $i -lt 60 ]; do
  st=$(cd "$AGH_BUILD" && node agnes.mjs plugins list --json 2>/dev/null | jq -r '.packages[] | select(.id=="@agnes/superagent") | "\(.desired) \(.actual)"')
  case "$want:$st" in
    disabled:*disabled\ not-running|disabled:*disabled\ stopped|disabled:*disabled\ disabled) break ;;
    running:"enabled running") break ;;
  esac
  sleep 2; i=$((i+2))
done
echo "$(ts) TOGGLE $1 -> $st after ${i}s" | tee -a "$TC29_DIR/inject.log"
