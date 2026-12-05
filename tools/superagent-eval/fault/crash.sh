#!/bin/sh
# Crash the daemon under test: SIGKILL daemon.mjs, its children and the lark-cli consumer (tool subprocesses finish as
# orphans, as in a real crash), stop the serve front, then start again after 5 s.
# Usage: crash.sh <point> [norestart]   — "norestart" leaves it down (TC-29-03(4): messages arrive while down).
. "${TC29_DIR:-$HOME/tc29-0304}/env.sh"
eval "$("$TC29_DIR/procs.sh")"
[ -n "$D" ] && kill -9 $D $W $LC 2>/dev/null
echo "$(ts) CRASH point=$1 daemon=$D children='$W' lark='$LC' (SIGKILL) serve=$L" >> "$TC29_DIR/inject.log"
touch "$TC29_DIR/crashed.$1"
kill "$L" 2>/dev/null
[ "$2" = norestart ] && exit 0
sleep 5
"$TC29_DIR/start.sh" "after-crash:$1"
