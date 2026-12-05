#!/bin/zsh
# TC-29-01: grades predictions.jsonl with the official SWE-bench harness (swebench 4.1.0) on this machine.
#
#   SWE_VENV=<venv with swebench 4.1.0> SWE_OUT=<run output> SWE_RUN_ID=<id> tools/swebench-eval/harness.sh
#
# Images: the published x86_64 instance images (namespace swebench), pulled with --platform linux/amd64 and
# run under Docker Desktop's amd64 emulation on an arm64 Mac. DOCKER_CONFIG points at an empty config so the
# desktop credential helper (keychain, not reachable over ssh) is not asked for public pulls.
set -eu
here=${0:A:h}
: ${SWE_VENV:?} ${SWE_OUT:?} ${SWE_RUN_ID:?}
export PATH=/usr/local/bin:/opt/homebrew/bin:$PATH
export DOCKER_CONFIG=${DOCKER_CONFIG_OVERRIDE:-$SWE_OUT/../docker-config} DOCKER_HOST=${DOCKER_HOST:-unix:///var/run/docker.sock}
mkdir -p "$DOCKER_CONFIG"; [ -f "$DOCKER_CONFIG/config.json" ] || echo '{}' > "$DOCKER_CONFIG/config.json"
ids=($(/usr/bin/python3 -I -c 'import json,sys; print(" ".join(json.loads(l)["instance_id"] for l in open(sys.argv[1]) if l.strip()))' "$SWE_OUT/predictions.jsonl"))
for id in $ids; do
  img=swebench/sweb.eval.x86_64.${id//__/_1776_}:latest
  docker image inspect ${img:l} >/dev/null 2>&1 || docker pull -q --platform linux/amd64 ${img:l}
done
mkdir -p "$SWE_OUT/harness"
cd "$SWE_OUT/harness"
"$SWE_VENV/bin/python" -m swebench.harness.run_evaluation --dataset_name princeton-nlp/SWE-bench_Lite \
  --instance_ids $ids --predictions_path "$SWE_OUT/predictions.jsonl" --run_id "$SWE_RUN_ID" \
  --cache_level instance --max_workers 2 --timeout 1800 || echo "run_evaluation exited $? (see summary.json)"
# The harness's own final report can fail on a dead container of the shared daemon; this summary does not.
/usr/bin/python3 -I "$here/summarize.py" --harness "$SWE_OUT/harness" --run-id "$SWE_RUN_ID" \
  --predictions "$SWE_OUT/predictions.jsonl" --out "$SWE_OUT/harness/summary.json"
