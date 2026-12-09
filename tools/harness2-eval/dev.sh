#!/usr/bin/env bash
# #26 dev improvement on the evaluation machine: the improver (OpenCode) and the task executor (AGH) both go
# through the budget proxy, under separate run ids, so the two kinds of tokens are counted apart.
#   dev.sh proxy                 restart the budget proxy on the dev log (CAP_USD, default 25)
#   dev.sh sweep [run_sweep args] one adaptation sweep on the dev split, in the background; log under runs/dev
#                                (DEV_SPLIT: split file under frozen/; DEV_RUNS_DIR: a separate runs dir for a reserve round;
#                                 DEV_SUBSTRATE: executor, ag by default, oc for the Harness² default executor control;
#                                 DEV_EXEC_RUN: the executor's proxy run id, dev-exec by default)
#   dev.sh spend                 tokens and dollars per run id of the dev log
set -euo pipefail
E26="${E26:-$HOME/eval-26-harness2}"
T=$E26/agh-src/tools/harness2-eval
OUT="$E26/runs/dev"
CAP_USD=${CAP_USD:-25}
export PATH=$HOME/.local/share/mise/installs/node/24.20.0/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH
mkdir -p "$OUT"
PORT=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["proxyPort"])' "$T/run-config.deepseek.json")

gateway_up() {
  local up; up=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["upstream"])' "$T/run-config.deepseek.json")
  [ "$(curl -s -m 15 -o /dev/null -w '%{http_code}' "$up/models")" != "000" ] || { echo "gateway unreachable; not starting" >&2; exit 3; }
}

case "${1:-}" in
  proxy)
    # Stops only the proxy this script started.
    if [ -f "$OUT/proxy.pid" ] && kill "$(cat "$OUT/proxy.pid")" 2>/dev/null; then sleep 2; fi
    cd "$E26/agh-src"
    # --key-env: requests carrying the placeholder key (the Codex executor) are forwarded with the real key.
    set -a; . "$HOME/.config/rsi-eval/env"; set +a
    nohup node_modules/.bin/tsx tools/harness2-eval/budget-proxy.ts --config "$T/run-config.deepseek.json" \
      --log "$OUT/usage.jsonl" --port "$PORT" --cap-usd "$CAP_USD" --host 127.0.0.1 --key-env RSI_EVAL_API_KEY \
      > "$OUT/proxy.log" 2>&1 < /dev/null &
    echo $! > "$OUT/proxy.pid"; sleep 4; sed 's#https://[^ ]*#<upstream>#' "$OUT/proxy.log" ;;
  sweep)
    shift
    gateway_up
    set -a; . "$HOME/.config/rsi-eval/env"; set +a
    cd "$E26/harness2"
    set -a; . ./.env; set +a
    # A reserve round runs in its own runs dir (DEV_RUNS_DIR): the first namespace's identity pins its task list.
    if [ -n "${DEV_RUNS_DIR:-}" ]; then export HARNESS2_RUNS_DIR="$DEV_RUNS_DIR"; fi
    export HARNESS2_WB_BACKEND_URL="http://127.0.0.1:$PORT/run/${DEV_EXEC_RUN:-dev-exec}/chat/completions"
    export HARNESS2_WB_BACKEND_KEY="$RSI_EVAL_API_KEY"
    # The improver: OpenCode's `gw` provider (opencode-gw.json) to the proxy; its key comes from RSI_EVAL_API_KEY,
    # which scrub_env does not drop.
    export OPENCODE_CONFIG="$T/opencode-gw.json"
    export H2_IMPROVER_BASE_URL="http://127.0.0.1:$PORT/run/dev-improver"
    # The Codex executor (DEV_SUBSTRATE=cx) speaks the Responses API, which the gateway serves directly. Its job
    # YAML carries HARNESS2_CODEX_API_KEY in clear, so it gets the proxy's placeholder, never the key.
    run_cx=${DEV_EXEC_RUN:-dev-exec}
    export HARNESS2_CODEX_BASE_URL="http://127.0.0.1:$PORT/run/$run_cx"
    export HARNESS2_CODEX_CONTAINER_URL="http://host.docker.internal:$PORT/run/$run_cx"
    export HARNESS2_CODEX_API_KEY=budget-proxy-injects-key
    export HARNESS2_CODEX_MODEL=deepseek-v4.1-flash-1017
    log="$OUT/sweep-$(date +%Y%m%d-%H%M%S).log"
    # stdin closed: `opencode run` otherwise waits on an open stdin for more of the message.
    nohup .venv/bin/python -m harness2.cli.run_sweep --bench wb --subset code --substrate "${DEV_SUBSTRATE:-ag}" --k 1 \
      --split train --split-file "$E26/frozen/${DEV_SPLIT:-split-dev-26.json}" "$@" > "$log" 2>&1 < /dev/null &
    echo "$!" > "$OUT/sweep.pid"; echo "sweep pid $! log $log" ;;
  spend)
    cd "$E26/agh-src" && node_modules/.bin/tsx -e "
      import { readFileSync } from 'node:fs'
      import { summarizeUsage } from './tools/rsi-eval/usage-proxy.ts'
      const cfg = JSON.parse(readFileSync('$T/run-config.deepseek.json', 'utf8'))
      const rows = readFileSync('$OUT/usage.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      let total = 0
      for (const [id, u] of summarizeUsage(rows, cfg.prices)) { total += u.costUsd; console.log(id, JSON.stringify(u)) }
      console.log('total', total.toFixed(4))" ;;
  *) echo "usage: dev.sh proxy|sweep [args]|spend" >&2; exit 2 ;;
esac
