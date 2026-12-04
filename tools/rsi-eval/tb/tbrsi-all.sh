#!/bin/bash
# The full RSI TB run: three lanes (off then on per task per attempt), started 90 s apart.
# Restartable: a lane first waits for a trial of its tasks still running from an earlier launch (the drivers
# skip trials that have a result), so the launcher can be stopped and started again between or during trials.
cd "$HOME/tb-pk"
mkdir -p rsi/state
lane() {
  local name=$1; shift
  local tasks; tasks=$(IFS='|'; echo "$*")
  while pgrep -f "harbor run -p tasks/terminal-bench -i ($tasks) " > /dev/null; do sleep 30; done
  rsi/tbrsi-drive.sh "$name" "$@"
}
lane A winning-avg-corewars make-mips-interpreter build-pmars >> logs/tbrsi-lane-A.log 2>&1 &
sleep 90
lane B fix-ocaml-gc path-tracing gpt2-codegolf >> logs/tbrsi-lane-B.log 2>&1 &
sleep 90
lane C schemelike-metacircular-eval torch-pipeline-parallelism make-doom-for-mips torch-tensor-parallelism >> logs/tbrsi-lane-C.log 2>&1 &
wait
echo "$(date "+%m-%d %H:%M") ALL LANES DONE"
