#!/bin/sh
# Prints the pids of the daemon under test: D=daemon.mjs, W=its direct children (worker.mjs, lark-cli consumer),
# LC=lark-cli processes under the workers, L=`agnes serve` front (pid file). Killing only L does NOT stop the daemon.
. "${TC29_DIR:-$HOME/tc29-0304}/env.sh"
D=$(pgrep -a -f "dist/local/daemon.mjs .*--data-dir $AGH_HOME/data" | head -1)
W=""; [ -n "$D" ] && W=$(pgrep -a -P "$D" | tr '\n' ' ')
LC=""; for w in $W; do LC="$LC $(pgrep -a -P "$w" -f lark-cli | tr '\n' ' ')"; done
L=$(cat "$SERVE_PID_FILE" 2>/dev/null)
echo "D=$D W='$W' LC='$LC' L=$L"
