#!/bin/zsh
# TC-29-01: runs the selected SWE-bench Lite instances through AGH in shards, then writes predictions.jsonl.
# Spends model calls. From the code copy's root:
#
#   SWE_ENV=~/.config/rsi-eval/env SWE_MIRRORS=<bare clones> SWE_OUT=<out> SWE_SHARDS=2 SWE_BUDGET=8 \
#     tools/swebench-eval/run.sh [extra run.ts arguments, e.g. --ids a,b]
#
# The env file must set the variable the run config names as keyEnv; it is sourced into this process only and
# never printed. Each shard gets its own proxy port (the config's port + shard - 1) and usage log.
set -eu
: ${SWE_ENV:?} ${SWE_MIRRORS:?} ${SWE_OUT:?}
SWE_SHARDS=${SWE_SHARDS:-1}
SWE_BUDGET=${SWE_BUDGET:-8}
SWE_CONFIG=${SWE_CONFIG:-tools/swebench-eval/run-config.deepseek.json}
SWE_INSTANCES=${SWE_INSTANCES:-tools/swebench-eval/selection/instances.jsonl}
export PATH=$HOME/.local/bin:/opt/homebrew/bin:$PATH
set -a; . "$SWE_ENV"; set +a
mkdir -p "$SWE_OUT"
base_port=$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["proxyPort"])' "$SWE_CONFIG")
pids=()
for i in $(seq 1 "$SWE_SHARDS"); do
  cfg="$SWE_OUT/run-config-shard$i.json"
  /usr/bin/python3 -I -c 'import json,sys; c=json.load(open(sys.argv[1])); c["proxyPort"]=int(sys.argv[2]); json.dump(c,open(sys.argv[3],"w"),indent=2)' \
    "$SWE_CONFIG" $((base_port + i - 1)) "$cfg"
  mise exec -- node tools/toolchain/run.mjs exec tsx tools/swebench-eval/run.ts --config "$cfg" \
    --instances "$SWE_INSTANCES" --mirrors "$SWE_MIRRORS" --out "$SWE_OUT" --shard "$i/$SWE_SHARDS" --budget-usd "$SWE_BUDGET" "$@" \
    > "$SWE_OUT/shard$i.log" 2>&1 &
  pids+=($!)
done
for pid in $pids; do wait $pid || true; done
mise exec -- node tools/toolchain/run.mjs exec tsx tools/swebench-eval/run.ts --out "$SWE_OUT" --predictions-only
echo "done: $SWE_OUT/predictions.jsonl"
