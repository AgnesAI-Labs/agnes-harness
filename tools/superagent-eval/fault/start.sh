#!/bin/sh
# Wait for the old `agnes serve` front to exit, start the daemon exactly as AGH_START does (detached), record the pid.
. "${TC29_DIR:-$HOME/tc29-0304}/env.sh"
L=$(cat "$SERVE_PID_FILE" 2>/dev/null)
i=0; while [ -n "$L" ] && kill -0 "$L" 2>/dev/null && [ $i -lt 120 ]; do sleep 0.5; i=$((i+1)); done
if [ -n "$L" ] && kill -0 "$L" 2>/dev/null; then echo "$(ts) START refused: front $L still alive" >> "$TC29_DIR/inject.log"; exit 1; fi
cd "$HOME"
env -i HOME="$HOME" USER="$(id -un)" LOGNAME="$(id -un)" SHELL=/bin/zsh TMPDIR="${TMPDIR:-/tmp}" PATH=/usr/bin:/bin \
  /usr/bin/perl -MPOSIX -e 'setsid; exec @ARGV' /usr/bin/nohup /bin/sh "$AGH_START" >> "$SERVE_LOG" 2>&1 </dev/null &
echo $! > "$SERVE_PID_FILE"
echo "$(ts) START reason=$1 old=$L new=$(cat "$SERVE_PID_FILE")" >> "$TC29_DIR/inject.log"
i=0; while [ $i -lt 60 ]; do D=$(pgrep -a -f "dist/local/daemon.mjs .*--data-dir $AGH_HOME/data" | head -1); [ -n "$D" ] && break; sleep 1; i=$((i+1)); done
echo "$(ts) daemon up pid=$D after ${i}s" >> "$TC29_DIR/inject.log"
