#!/bin/zsh
# #29 AppWorld eval: runs the fixed tasks through AGH (run.ts), one unattended turn per task. Spends model calls.
# From the AGH code copy's root (settings in env.sh, all overridable):
#
#   tools/appworld-eval/run.sh                       # every task in $AW_TASKS not done yet in $AW_OUT
#   tools/appworld-eval/run.sh --ids a,b             # only these (e.g. the 2-task smoke)
#
# Re-running the same command skips finished tasks and redoes, once, a task that the infrastructure ended
# (gateway failure, host error, verifier block). The budget ($AW_BUDGET) covers the whole output folder.
# The env file must set the variable the run config names as keyEnv; it is sourced into this process only
# and never printed.
set -eu
here=${0:A:h}
. "$here/env.sh"
set -a; . "$AW_ENV_FILE"; set +a
mkdir -p "$AW_OUT"
base_port=$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["proxyPort"])' "$AW_CONFIG")
pids=()
for i in $(seq 1 "$AW_SHARDS"); do
  cfg="$AW_OUT/run-config-shard$i.json"
  # The proxy port moves off the SWE-bench leg's ports (+50) so both can run on one machine.
  /usr/bin/python3 -I -c 'import json,sys; c=json.load(open(sys.argv[1])); c["proxyPort"]=int(sys.argv[2]); json.dump(c,open(sys.argv[3],"w"),indent=2)' \
    "$AW_CONFIG" $((base_port + 50 + i - 1)) "$cfg"
  mise exec -- node tools/toolchain/run.mjs exec tsx tools/appworld-eval/run.ts --config "$cfg" \
    --tasks "$AW_TASKS" --appworld-root "$AW_ROOT" --python "$AW_VENV/bin/python" --experiment "$AW_EXPERIMENT" \
    --out "$AW_OUT" --shard "$i/$AW_SHARDS" --world-port $((AW_WORLD_PORT + i - 1)) --budget-usd "$AW_BUDGET" "$@" \
    >> "$AW_OUT/shard$i.log" 2>&1 &
  pids+=($!)
done
for pid in $pids; do wait $pid || true; done
tail -n 20 "$AW_OUT"/shard*.log
