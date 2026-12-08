#!/bin/zsh
# Runs the 20 knowledge chains of evaluation item #24 (chains.py material) for one arm, in shards, then scores
# them with check.py (rules, plus the judge for contested answers). Spends model calls. From the code copy's root:
#
#   KB_ENV=~/.config/rsi-eval/env KB_MATERIAL=<material> KB_OUT=<out> KB_SHARDS=3 KB_ARM=a KB_BUDGET=3 \
#     tools/knowledge-eval/run-chains.sh [extra run.ts arguments, e.g. --items chain:c01:s1,chain:c01:s2]
#
# The env file must set the variable the run configs name as keyEnv; it is sourced into this process only and
# never printed. KB_PORT overrides the run config's proxy port (shard i uses KB_PORT + i - 1).
# Arm b also needs KB_SNAPSHOTS, the kb-load.ts output for the same material; its answers then get cite-check.ts.
set -eu
: ${KB_ENV:?} ${KB_MATERIAL:?} ${KB_OUT:?}
KB_SHARDS=${KB_SHARDS:-1}
KB_ARM=${KB_ARM:-a}
if [[ "$KB_ARM" == b ]]; then : ${KB_SNAPSHOTS:?arm b needs KB_SNAPSHOTS (kb-load.ts output)}; fi
KB_BUDGET=${KB_BUDGET:-3}
KB_CONFIG="${KB_CONFIG:-tools/knowledge-eval/run-config.deepseek.json}"
export PATH=$HOME/.local/bin:/opt/homebrew/bin:$PATH
set -a; . "$KB_ENV"; set +a
mkdir -p "$KB_OUT"
# zsh does not split an unquoted ${VAR:+--kb "$VAR"} into two words, so the flag goes through an array.
kb_args=()
if [[ -n "${KB_SNAPSHOTS:-}" ]]; then kb_args=(--kb "$KB_SNAPSHOTS"); fi
base_port=${KB_PORT:-$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["proxyPort"])' "$KB_CONFIG")}
pids=()
for i in $(seq 1 "$KB_SHARDS"); do
  cfg="$KB_OUT/run-config-shard$i.json"
  /usr/bin/python3 -I -c 'import json,sys; c=json.load(open(sys.argv[1])); c["proxyPort"]=int(sys.argv[2]); json.dump(c,open(sys.argv[3],"w"),indent=2)' \
    "$KB_CONFIG" $((base_port + i - 1)) "$cfg"
  mise exec -- node tools/toolchain/run.mjs exec tsx tools/knowledge-eval/run.ts --config "$cfg" \
    --material "$KB_MATERIAL" --out "$KB_OUT" --arm "$KB_ARM" --shard "$i/$KB_SHARDS" --budget-usd "$KB_BUDGET" \
    "${kb_args[@]}" "$@" > "$KB_OUT/shard$i.log" 2>&1 &
  pids+=($!)
done
for pid in $pids; do wait $pid || true; done
/usr/bin/python3 -I tools/knowledge-eval/check.py --material "$KB_MATERIAL" --out "$KB_OUT" \
  --judge-config tools/knowledge-eval/judge-config.json --prices "$KB_CONFIG" > "$KB_OUT/check.log" 2>&1
if [[ "$KB_ARM" == b ]]; then
  mise exec -- node tools/toolchain/run.mjs exec tsx tools/knowledge-eval/cite-check.ts --material "$KB_MATERIAL" \
    --kb "$KB_SNAPSHOTS" --out "$KB_OUT" > "$KB_OUT/cite-check.log" 2>&1
fi
echo "done: $KB_OUT/chains-summary.json"
