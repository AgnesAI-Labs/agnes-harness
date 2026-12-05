#!/bin/zsh
# Runs one arm of evaluation item #24 in shards, then the LongMemEval judge and the scorer.
# Spends model calls. From the code copy's root:
#
#   KB_ENV=~/.config/rsi-eval/env KB_MATERIAL=<material> KB_OUT=<out> KB_SHARDS=3 KB_ARM=a KB_BUDGET=10 \
#     tools/knowledge-eval/run-arm.sh [extra run.ts arguments, e.g. --items lme:x,mab:y]
#
# The env file must set the variable the run config names as keyEnv; it is sourced into this process only and
# never printed. Each shard gets its own proxy port (the config's port + shard - 1) and usage log.
set -eu
: ${KB_ENV:?} ${KB_MATERIAL:?} ${KB_OUT:?}
KB_SHARDS=${KB_SHARDS:-1}
KB_ARM=${KB_ARM:-a}
KB_BUDGET="${KB_BUDGET:-10}"
KB_CONFIG="${KB_CONFIG:-tools/knowledge-eval/run-config.deepseek.json}"
export PATH=$HOME/.local/bin:/opt/homebrew/bin:$PATH
set -a; . "$KB_ENV"; set +a
mkdir -p "$KB_OUT"
base_port=$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["proxyPort"])' "$KB_CONFIG")
pids=()
for i in $(seq 1 "$KB_SHARDS"); do
  cfg="$KB_OUT/run-config-shard$i.json"
  /usr/bin/python3 -I -c 'import json,sys; c=json.load(open(sys.argv[1])); c["proxyPort"]=int(sys.argv[2]); json.dump(c,open(sys.argv[3],"w"),indent=2)' \
    "$KB_CONFIG" $((base_port + i - 1)) "$cfg"
  mise exec -- node tools/toolchain/run.mjs exec tsx tools/knowledge-eval/run.ts --config "$cfg" \
    --material "$KB_MATERIAL" --out "$KB_OUT" --arm "$KB_ARM" --shard "$i/$KB_SHARDS" --budget-usd "$KB_BUDGET" "$@" \
    > "$KB_OUT/shard$i.log" 2>&1 &
  pids+=($!)
done
for pid in $pids; do wait $pid || true; done
mise exec -- node tools/toolchain/run.mjs exec tsx tools/knowledge-eval/judge.ts --config tools/knowledge-eval/judge-config.json \
  --material "$KB_MATERIAL" --out "$KB_OUT" > "$KB_OUT/judge.log" 2>&1
/usr/bin/python3 -I tools/knowledge-eval/score.py --material "$KB_MATERIAL" --out "$KB_OUT" \
  --write "$KB_OUT/results.jsonl" --summary "$KB_OUT/summary.json" > "$KB_OUT/score.log" 2>&1
echo "done: $KB_OUT/summary.json"
