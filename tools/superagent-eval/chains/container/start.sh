#!/bin/sh
# Start `agnes serve` for this container's home (detached, own session), as on the 12-05 host; record the pid and wait
# for daemon.mjs and its socket. Usage: start.sh <reason>
. /eval-tools/chains/container/env.sh
L=$(cat "$SERVE_PID_FILE" 2>/dev/null)
i=0; while [ -n "$L" ] && kill -0 "$L" 2>/dev/null && [ $i -lt 120 ]; do sleep 0.5; i=$((i+1)); done
if [ -n "$L" ] && kill -0 "$L" 2>/dev/null; then echo "$(ts) START refused: front $L still alive" >> "$TC29_DIR/inject.log"; exit 1; fi
mkdir -p "$SA_STATE"
cd "$AGH_BUILD"
# Under host load `agnes serve` can hit its fixed readiness deadline: it then stops the daemon it spawned and exits.
# A start counts only if the front is still alive 90 s after launch; otherwise start again (at most 5 attempts).
n=0
while :; do
n=$((n+1))
env -i HOME=/home/sa USER=sa LOGNAME=sa SHELL=/bin/bash LANG=C.UTF-8 TMPDIR=/tmp PATH=/usr/local/bin:/usr/bin:/bin \
  AGNES_PROFILE=local-dev AGH_HOME="$AGH_HOME" GH_NO_UPDATE_NOTIFIER=1 \
  setsid nohup /usr/local/bin/node "$AGH_BUILD/agnes.mjs" serve --port "$AGH_PORT" --home "$AGH_HOME" --cwd "$SA_STATE" \
  >> "$SERVE_LOG" 2>&1 < /dev/null &
echo $! > "$SERVE_PID_FILE"
F=$(cat "$SERVE_PID_FILE")
echo "$(ts) START reason=$1 old=$L new=$F attempt=$n" >> "$TC29_DIR/inject.log"
# Up = daemon.mjs running, owner.json rewritten by it (pid matches; a SIGKILLed daemon leaves the old socket file) and
# its plugin worker started.
i=0; while [ $i -lt 120 ]; do
  D=$(pgrep -f "dist/local/daemon.mjs .*--data-dir $AGH_HOME/data" | head -1)
  if [ -n "$D" ] && [ "$(jq -r .pid "$AGH_HOME/daemon/owner.json" 2>/dev/null)" = "$D" ] && pgrep -P "$D" -f worker.mjs >/dev/null; then break; fi
  sleep 1; i=$((i+1))
done
j=$i; while [ $j -lt 90 ] && kill -0 "$F" 2>/dev/null; do sleep 1; j=$((j+1)); done
if kill -0 "$F" 2>/dev/null; then break; fi
echo "$(ts) START failed: front $F exited within ${j}s (readiness deadline under load)" >> "$TC29_DIR/inject.log"
if [ $n -ge 5 ]; then D=; break; fi
L=$F
done
sleep 2
echo "$(ts) daemon up pid=$D after ${i}s" >> "$TC29_DIR/inject.log"
[ -n "$D" ]
