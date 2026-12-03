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
S=$H/rsi/state
# The gateway answers and the verifier cache (port 8765) is up, before every trial.
gw() { ( set -a; . "$HOME/.config/tb-pk/env"; set +a
  printf 'header = "Authorization: Bearer %s"\n' "$TB_MODEL_API_KEY" |
    curl -s -o /dev/null -w "%{http_code}" --max-time 15 -K - "$TB_MODEL_BASE_URL/models" ); }
ready() {
  until [ "$(gw)" = 200 ]; do log "gateway down; waiting"; sleep 60; done
  if ! curl -sf -o /dev/null http://127.0.0.1:8765/install.sh; then
    nohup /usr/bin/python3 -m http.server 8765 --bind 0.0.0.0 --directory "$H/cache" >> "$H/logs/cache-http.log" 2>&1 &
    sleep 2; log "cache server restarted"
  fi
  docker inspect -f '{{.State.Running}}' tbrsi-reviewproxy 2>/dev/null | grep -q true || { docker start tbrsi-reviewproxy >/dev/null; log "proxy restarted"; }
}
for rep in 1 2 3; do
  for t in "$@"; do
    for arm in off on; do
      job=tbrsi-$arm-r$rep-$t
      if ls "$H/jobs/$job"/*/result.json >/dev/null 2>&1; then log "skip $job (done)"; continue; fi
      agent=$(grep -E '^timeout_sec' "$T/$t/task.toml" | head -1 | sed -E 's/[^0-9.]//g' | awk '{print int($1)}')
      verifier=$(grep -E '^timeout_sec' "$T/$t/task.toml" | tail -1 | sed -E 's/[^0-9.]//g' | awk '{print int($1)}')
      budget=$(( agent * 16 / 10 + verifier + 1800 ))
      rm -rf "$H/jobs/$job"
      if [ $arm = on ]; then
        # The state this attempt starts from is kept, so a voided attempt is redone from the same start.
        if [ -d "$S/$t.before-r$rep" ]; then rm -rf "$S/$t"; cp -R "$S/$t.before-r$rep" "$S/$t"; log "state of $t restored to before r$rep"
        else mkdir -p "$S/$t"; cp -R "$S/$t" "$S/$t.before-r$rep"; fi
      fi
      ready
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
