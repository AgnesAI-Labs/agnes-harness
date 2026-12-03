#!/bin/bash
# The full RSI TB run: three lanes (off then on per task per attempt), started 90 s apart.
cd "$HOME/tb-pk"
mkdir -p rsi/state
rsi/tbrsi-drive.sh A winning-avg-corewars make-mips-interpreter build-pmars >> logs/tbrsi-lane-A.log 2>&1 &
sleep 90
rsi/tbrsi-drive.sh B fix-ocaml-gc path-tracing gpt2-codegolf >> logs/tbrsi-lane-B.log 2>&1 &
sleep 90
rsi/tbrsi-drive.sh C schemelike-metacircular-eval torch-pipeline-parallelism make-doom-for-mips torch-tensor-parallelism >> logs/tbrsi-lane-C.log 2>&1 &
wait
echo "$(date "+%m-%d %H:%M") ALL LANES DONE"
