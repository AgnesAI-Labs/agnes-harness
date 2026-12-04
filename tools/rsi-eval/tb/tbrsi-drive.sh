#!/bin/bash
# Usage: tbrsi-drive.sh <lane> <task> [<task> ...]
# One lane: for attempt 1..3, for each task: off, then on. On attempts of a task run in order, each starting
# from the home the previous one left. Skips trials that already have a result (restartable); kills a trial
# that outlives its budget and removes only its own compose project (<trial>__env).
# A trial with an infra failure (setup that did not take, agent never started, daemon not ready, gateway
# AUTH/TRANSPORT, storage fault, verifier that could not download, killed) is moved to jobs-void/ and redone, up to three goes; an on
# attempt is redone from the state it started from.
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
  # Docker Desktop can be stopped by others on this host: wait, do not burn the trial's goes.
  until docker info > /dev/null 2>&1; do log "docker down; waiting"; sleep 60; done
  until [ "$(gw)" = 200 ]; do log "gateway down; waiting"; sleep 60; done
  if ! curl -sf -o /dev/null http://127.0.0.1:8765/install.sh; then
    nohup /usr/bin/python3 -m http.server 8765 --bind 0.0.0.0 --directory "$H/cache" >> "$H/logs/cache-http.log" 2>&1 &
    sleep 2; log "cache server restarted"
  fi
  docker inspect -f '{{.State.Running}}' tbrsi-reviewproxy 2>/dev/null | grep -q true || { docker start tbrsi-reviewproxy >/dev/null; log "proxy restarted"; }
}
# Why a finished trial is void (empty: it counts).
void_reason() {
  local d
  d=$(ls -d "$H/jobs/$1"/*/ 2>/dev/null | head -1)
  [ -n "$d" ] && [ -f "$d/result.json" ] || { echo killed; return; }
  [ -f "$d/agent/setup-failed" ] && { echo setup; return; }
  [ -f "$d/agent/agh-start" ] || { echo noagent; return; }
  grep -qE 'error/(AUTH|TRANSPORT)|E_STORAGE_FAULT|did not become ready' "$d/agent/agh.err" 2>/dev/null && { echo infra; return; }
  if [ ! -f "$d/verifier/ctrf.json" ] &&
    grep -qE 'Failed to connect to host\.docker\.internal|uvx: command not found|Could not resolve host' "$d/verifier/test-stdout.txt" 2>/dev/null; then
    echo verifier; return
  fi
}
for rep in 1 2 3; do
  for t in "$@"; do
    for arm in off on; do
      job=tbrsi-$arm-r$rep-$t
      if ls "$H/jobs/$job"/*/result.json >/dev/null 2>&1; then log "skip $job (done)"; continue; fi
      agent=$(grep -E '^timeout_sec' "$T/$t/task.toml" | head -1 | sed -E 's/[^0-9.]//g' | awk '{print int($1)}')
      verifier=$(grep -E '^timeout_sec' "$T/$t/task.toml" | tail -1 | sed -E 's/[^0-9.]//g' | awk '{print int($1)}')
      budget=$(( agent * 25 / 10 + verifier + 1800 ))
      for go in 1 2 3; do
        rm -rf "$H/jobs/$job"
        if [ $arm = on ]; then
          # The state this attempt starts from is kept, so a voided attempt is redone from the same start.
          if [ -d "$S/$t.before-r$rep" ]; then rm -rf "$S/$t"; cp -R "$S/$t.before-r$rep" "$S/$t"; log "state of $t restored to before r$rep"
          else mkdir -p "$S/$t"; cp -R "$S/$t" "$S/$t.before-r$rep"; fi
        fi
        ready
        log "start $job (budget ${budget}s, go $go)"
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
        why=$(void_reason "$job")
        [ -z "$why" ] && break
        stamp=$(date +%m%d-%H%M%S)
        mkdir -p "$H/jobs-void"
        mv "$H/jobs/$job" "$H/jobs-void/$job.$why.$stamp" 2>/dev/null
        mv "$H/logs/$job.log" "$H/jobs-void/$job.$why.$stamp.log" 2>/dev/null
        log "VOID $job ($why)"
      done
    done
  done
done
log "lane done"
