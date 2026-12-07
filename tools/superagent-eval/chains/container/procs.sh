#!/bin/sh
# Linux version of fault/procs.sh: D=daemon.mjs of this home, W=its direct children (worker.mjs, lark-cli consumer),
# LC=lark-cli processes under the workers, L=`agnes serve` front (pid file). Killing only L does NOT stop the daemon.
. /eval-tools/chains/container/env.sh
D=$(pgrep -f "dist/local/daemon.mjs .*--data-dir $AGH_HOME/data" | head -1)
W=""; [ -n "$D" ] && W=$(pgrep -P "$D" | tr '\n' ' ')
LC=""; for w in $W; do LC="$LC $(pgrep -P "$w" -f lark-cli | tr '\n' ' ')"; done
L=$(cat "$SERVE_PID_FILE" 2>/dev/null)
echo "D=$D W='$W' LC='$LC' L=$L"
