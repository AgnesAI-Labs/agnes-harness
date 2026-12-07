#!/bin/sh
# Crash the daemon: SIGKILL daemon.mjs, its children and lark-cli consumers (tool subprocesses finish as orphans, as in
# a real crash), stop the serve front, start again after 5 s. Usage: crash.sh <point> [norestart]
. /eval-tools/chains/container/env.sh
eval "$(/eval-tools/chains/container/procs.sh)"
[ -n "$D" ] && kill -9 $D $W $LC 2>/dev/null
echo "$(ts) CRASH point=$1 daemon=$D children='$W' lark='$LC' (SIGKILL) serve=$L" >> "$TC29_DIR/inject.log"
touch "$TC29_DIR/crashed.$1"
kill "$L" 2>/dev/null
[ "$2" = norestart ] && exit 0
sleep 5
/eval-tools/chains/container/start.sh "after-crash:$1"
