#!/bin/bash
# Usage: tbrsi-drive.sh <lane> <task> [<task> ...]
# One lane: for attempt 1..3, for each task: off, then on. On attempts of a task run in order, each starting
# from the home the previous one left. Skips trials that already have a result (restartable); kills a trial
# that outlives its budget and removes only its own compose project (<trial>__env).
set -u
lane=$1; shift
export PATH=/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH
H=$HOME/tb-pk; T=$H/tasks/terminal-bench
log() { echo "$(date '+%m-%d %H:%M:%S') [$lane] $*"; }
for rep in 1 2 3; do
  for t in "$@"; do
    for arm in off on; do
      job=tbrsi-$arm-r$rep-$t
      if ls "$H/jobs/$job"/*/result.json >/dev/null 2>&1; then log "skip $job (done)"; continue; fi
      agent=$(grep -E '^timeout_sec' "$T/$t/task.toml" | head -1 | sed -E 's/[^0-9.]//g' | awk '{print int($1)}')
      verifier=$(grep -E '^timeout_sec' "$T/$t/task.toml" | tail -1 | sed -E 's/[^0-9.]//g' | awk '{print int($1)}')
      budget=$(( agent * 16 / 10 + verifier + 1800 ))
      rm -rf "$H/jobs/$job"
      log "start $job (budget ${budget}s)"
      start=$(date +%s)
      "$H/rsi/tbrsi-run.sh" "$arm" "$job" "$t" > "$H/logs/$job.log" 2>&1 &
      pid=$!
      while kill -0 $pid 2>/dev/null; do
        if [ $(( $(date +%s) - start )) -gt $budget ]; then
          log "KILL $job after ${budget}s"
          kill $pid; sleep 10; kill -9 $pid 2>/dev/null
          for d in "$H/jobs/$job"/"${t}"__*/; do
            [ -d "$d" ] || continue
            project=$(basename "$d" | tr '[:upper:]' '[:lower:]')__env
            docker ps -aq --filter "label=com.docker.compose.project=$project" | xargs -r docker rm -f >/dev/null
          done
          break
        fi
        sleep 15
      done
      wait $pid 2>/dev/null
      log "end $job after $(( $(date +%s) - start ))s"
    done
  done
done
log "lane done"
