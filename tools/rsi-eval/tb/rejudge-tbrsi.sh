#!/bin/bash
# Re-judge tbrsi torch trials whose verifier gave no verdict (timed out or produced no ctrf), the way F12's were
# (rejudge-f12.sh): solution file rebuilt from the run's write/edit calls (~/tb-pk/recon_agh.py), task limits
# (1 CPU, 4 GB), one at a time, shared uv cache, host DNS. Appends "<job>\t<reward>" to logs/rejudge-tbrsi.tsv,
# which tbrsi_report.py reads. Non-torch trials without a verdict are only listed (checked by hand).
cd "$HOME/tb-pk"
export PATH=/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH
LOG=logs/rejudge-tbrsi.log; TSV=logs/rejudge-tbrsi.tsv
C=$PWD/logs/uv-cache-tt; P=$PWD/logs/uv-python-tt
mkdir -p logs/tt-src
for d in jobs/tbrsi-o*-r*-*/*/; do
  job=$(basename "$(dirname "$d")")
  [ -f "$d/result.json" ] || continue
  [ -f "$d/verifier/ctrf.json" ] && continue
  [ "$(cat "$d/verifier/reward.txt" 2>/dev/null)" = 1 ] && continue
  grep -q "^$job	" "$TSV" 2>/dev/null && continue
  task=$(echo "$job" | sed -E 's/^tbrsi-(off|on)-r[0-9]+-//')
  case $task in
    torch-tensor-parallelism) file=parallel_linear.py ;;
    torch-pipeline-parallelism) file=pipeline_parallel.py ;;
    *) echo "$(date +%H:%M) $job no verdict, not torch: check by hand" | tee -a $LOG; continue ;;
  esac
  T=$HOME/tb-pk/tasks/terminal-bench/$task
  img=$(grep -E '^docker_image' "$T/task.toml" | sed -E 's/.*"(.*)".*/\1/')
  src=$PWD/logs/tt-src/$job.py; out=$PWD/logs/rejudge-$job
  if ! python3 recon_agh.py "$d/agent/agh.jsonl" "$file" > "$src" 2> "${src%.py}.recon.txt"; then
    printf '%s\t0\n' "$job" >> $TSV; echo "$(date +%H:%M) $job reward=0 (file never written)" | tee -a $LOG; continue
  fi
  rm -rf "$out"; mkdir -p "$out"
  docker run --rm --cpus 1 --memory 4g --add-host host.docker.internal:host-gateway --dns 223.5.5.5 \
    -e UV_HTTP_TIMEOUT=300 -v "$C":/root/.cache/uv -v "$P":/root/.local/share/uv/python \
    -v "$src":/app/$file:ro -v "$T/tests":/tests:ro -v "$out":/logs/verifier -w /app "$img" bash /tests/test.sh > "$out/stdout.txt" 2>&1
  rw=$(cat "$out/reward.txt" 2>/dev/null)
  if grep -qE "Failed to fetch|Request failed after|operation timed out" "$out/stdout.txt" || [ -z "$rw" ]; then
    echo "$(date +%H:%M) $job INVALID (network or no reward), rerun me" | tee -a $LOG; continue
  fi
  printf '%s\t%s\n' "$job" "$rw" >> $TSV
  echo "$(date +%H:%M) $job reward=$rw $(tail -1 "${src%.py}.recon.txt")" | tee -a $LOG
done
echo "$(date +%H:%M) ALL DONE" >> $LOG
