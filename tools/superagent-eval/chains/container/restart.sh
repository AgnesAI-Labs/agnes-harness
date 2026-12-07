#!/bin/sh
# Graceful restart: SIGTERM daemon.mjs, wait for it to exit, stop the serve front, start again. Usage: restart.sh <reason>
. /eval-tools/chains/container/env.sh
eval "$(/eval-tools/chains/container/procs.sh)"
[ -n "$D" ] && kill "$D"
i=0; while [ -n "$D" ] && kill -0 "$D" 2>/dev/null && [ $i -lt 120 ]; do sleep 0.5; i=$((i+1)); done
echo "$(ts) RESTART sigterm daemon=$D exited_after=$((i/2))s serve=$L reason=$1" >> "$TC29_DIR/inject.log"
kill "$L" 2>/dev/null
/eval-tools/chains/container/start.sh "restart:$1"
