#!/bin/bash
# #26 Stage 0 on the eval host (mbp): arm A (stock AGH) on the frozen WorkBuddy acceptance list and
# the EvalPlus off arm, all model calls through the budget proxy (one usage log, one dollar cap).
#
#   stage0.sh proxy            start the budget proxy (background; cap from CAP_USD, default 5)
#   stage0.sh smoke            arm A on the first 2 acceptance tasks (counted in arm A)
#   stage0.sh rest             arm A on acceptance tasks 3-10 (2 at a time)
#   stage0.sh evalplus [N]     EvalPlus off arm on the 30 held-out problems (or the first N)
#   stage0.sh spend            spend so far, per run id
#
# Layout (E26=~/eval-26-harness2): harness2/ (the fork, .env), agh-src/ (agnes-harness at the AGH
# commit, pnpm installed; these tools under tools/harness2-eval), frozen/lists-26.json, runs/stage0/.
# The key never leaves the environment: the env file is sourced, never printed.
set -euo pipefail
E26="${E26:-$HOME/eval-26-harness2}"
T=$E26/agh-src/tools/harness2-eval
OUT="$E26/runs/stage0"
CAP_USD=${CAP_USD:-5}
export PATH=$HOME/.local/share/mise/installs/node/24.20.0/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH
set -a; . "$HOME/.config/rsi-eval/env"; set +a
mkdir -p "$OUT"
PORT=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["proxyPort"])' "$T/run-config.deepseek.json")

# Stop before any run when the gateway does not answer at all (TCP or TLS failure); any HTTP status is fine.
gateway_up() {
  local up; up=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["upstream"])' "$T/run-config.deepseek.json")
  [ "$(curl -s -m 15 -o /dev/null -w '%{http_code}' "$up/models")" != "000" ] || { echo "gateway $up unreachable; not starting" >&2; exit 3; }
}

accept() {
  gateway_up
  export HARNESS2_WB_BACKEND_URL="http://127.0.0.1:$PORT/run/s0-A-deepseek/chat/completions"
  export HARNESS2_WB_BACKEND_KEY="$RSI_EVAL_API_KEY"
  cd "$E26/harness2"
  .venv/bin/python -m harness2.cli.accept --bench wb --subset code --substrate ag \
    --lists "$E26/frozen/lists-26.json" --list acceptance --arm s0-A --out "$OUT/wb-A" "$@"
}

case "${1:-}" in
  proxy)
    cd "$E26/agh-src"
    nohup node_modules/.bin/tsx tools/harness2-eval/budget-proxy.ts --config "$T/run-config.deepseek.json" \
      --log "$OUT/usage.jsonl" --port "$PORT" --cap-usd "$CAP_USD" --host 127.0.0.1 > "$OUT/proxy.log" 2>&1 &
    echo $! > "$OUT/proxy.pid"; sleep 3; cat "$OUT/proxy.log" ;;
  smoke) accept --first 2 --workers 1 ;;
  rest) HARNESS2_AG_MAX_JOBS=2 accept --skip 2 --workers 2 ;;
  evalplus)
    gateway_up
    /usr/bin/python3 -I "$T/evalplus_off.py" --config "$T/run-config.deepseek.json" \
      --data "$HOME/rsi-eval-data/evalplus/HumanEvalPlus-v0.1.10.jsonl.gz" --split "$T/evalplus/split.json" \
      --agh-dist "$E26/harness2/dependencies/agh/dist" \
      --proxy "http://host.docker.internal:$PORT/run/s0-off-deepseek" --out "$OUT/evalplus-off" \
      --workers 2 ${2:+--first $2} ;;
  spend)
    cd "$E26/agh-src" && node_modules/.bin/tsx -e "
      import { readFileSync } from 'node:fs'
      import { summarizeUsage } from './tools/rsi-eval/usage-proxy.ts'
      const cfg = JSON.parse(readFileSync('$T/run-config.deepseek.json', 'utf8'))
      const rows = readFileSync('$OUT/usage.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      let total = 0
      for (const [id, u] of summarizeUsage(rows, cfg.prices)) { total += u.costUsd; console.log(id, JSON.stringify(u)) }
      console.log('total', total.toFixed(4))" ;;
  *) echo "usage: stage0.sh proxy|smoke|rest|evalplus [N]|spend" >&2; exit 2 ;;
esac
