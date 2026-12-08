#!/bin/bash
# Docker-host side of the 12 ticket chains: one container per chain. run-chains.sh calls it locally (DX=./dx.sh) or
# over ssh (DX="ssh <host> <path>/dx.sh") when the requester's gh login lives on another machine.
#
#   dx.sh up <run> <chain>          new container sa-<run>-<chain>, fresh home, daemon started (not configured)
#   dx.sh configure <run> <chain>   model account + Superagent settings from /eval/chain-config.json in the container
#   dx.sh exec <run> <chain> cmd…   run a command in the container as sa (stdin passes through)
#   dx.sh watcher <run> <chain>     start the crash watcher in the container (detached)
#   dx.sh put <run> <chain> <file>  write stdin to the chain's evidence dir on the host
#   dx.sh down <run> <chain>        copy the stores into the evidence dir, remove the container
#   dx.sh set-aside <run> <chain> <label>  move a removed chain's evidence to runs/<run>/_aborted/<chain>-<label>
#   dx.sh recheck <run> <chain>     re-run the checker offline on a finished chain's evidence (writes <evidence>/recheck/)
#   dx.sh ps                        list chain containers
#   dx.sh lark-init <dir> <app-id>  for Feishu chains, run ONCE by the bot's owner in a terminal (over ssh: ssh -t): makes
#                                   a Linux lark-cli HOME in <dir> (app secret typed hidden, strict-mode bot); pass it
#                                   as LARK_CONFIG_DIR
#
# Settings (environment; defaults are the mbp run):
#   EVAL_ROOT       evidence and tools root on this host            ($HOME/eval-29-chains)
#   SA_IMAGE        image from build-image.sh                        (sa-chains:arm-a-bb4b55ad6)
#   GH_AGENT_CONFIG gh config dir of the execution account           ($HOME/.config/gh-agent) — mounted read-only, not read here
#   LARK_CONFIG_DIR lark-cli config dir of the bot, for Feishu chains (unset = no Feishu) — mounted read-only, not read here
#   SA_MODEL_ENV    env file with the model key, sourced only, never printed ($HOME/.config/rsi-eval/env)
#   SA_MODEL_KEY_VAR name of the key variable in it                  (RSI_EVAL_API_KEY)
set -euo pipefail
export PATH=/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:/usr/bin:/bin:$PATH
: "${EVAL_ROOT:=$HOME/eval-29-chains}"
: "${SA_IMAGE:=sa-chains:arm-a-bb4b55ad6}"
: "${GH_AGENT_CONFIG:=$HOME/.config/gh-agent}"
: "${SA_MODEL_ENV:=$HOME/.config/rsi-eval/env}"
: "${SA_MODEL_KEY_VAR:=RSI_EVAL_API_KEY}"
TOOLS="$EVAL_ROOT/tools/superagent-eval"
op=${1:?op}; shift
name() { echo "sa-$1-$2"; }
evid() { echo "$EVAL_ROOT/runs/$1/$2"; }
case "$op" in
  up)
    run=$1 chain=$2 c=$(name "$1" "$2") e=$(evid "$1" "$2")
    mkdir -p "$e"
    if docker ps -a --format '{{.Names}}' | grep -qx "$c"; then echo "container $c exists" >&2; exit 1; fi
    other=$(docker ps --format '{{.Names}}' | grep '^sa-' | grep -v -x "$c" || true)
    [ -z "$other" ] || { echo "another chain container is running: $other (one at a time)" >&2; exit 1; }
    lark=()
    [ -n "${LARK_CONFIG_DIR:-}" ] && lark=(-v "$LARK_CONFIG_DIR:/run/lark-cli:ro")
    docker run -d --name "$c" --hostname "$c" \
      -v "$e:/eval" -v "$TOOLS:/eval-tools:ro" -v "$GH_AGENT_CONFIG:/run/gh-agent:ro" ${lark[@]+"${lark[@]}"} \
      --label sa-chains=1 "$SA_IMAGE" >/dev/null
    docker exec -u sa "$c" /eval-tools/chains/container/init.sh
    docker exec -u sa "$c" sh -c 'date -u +%FT%TZ > /eval/home-created-at'
    docker exec -u sa "$c" /eval-tools/chains/container/start.sh first-start
    docker image inspect "$SA_IMAGE" --format '{{.Id}}' > "$e/image-id"
    echo "up $c"
    ;;
  configure)
    c=$(name "$1" "$2")
    set -a; . "$SA_MODEL_ENV"; set +a
    docker exec -u sa -e "$SA_MODEL_KEY_VAR" -e SA_MODEL_KEY_VAR="$SA_MODEL_KEY_VAR" "$c" \
      /eval-tools/chains/container/sa.sh configure.mts /eval/chain-config.json
    ;;
  exec)
    c=$(name "$1" "$2"); shift 2
    docker exec -i -u sa "$c" "$@"
    ;;
  watcher)
    c=$(name "$1" "$2")
    docker exec -d -u sa "$c" /eval-tools/chains/container/watcher.sh
    ;;
  put)
    e=$(evid "$1" "$2"); mkdir -p "$(dirname "$e/$3")"
    cat > "$e/$3"
    ;;
  set-aside)
    # Moves a chain attempt's evidence out of the way (after down) so the chain can run again: runs/<run>/_aborted/.
    run=$1 chain=$2 label=$3 e=$(evid "$1" "$2")
    d="$(dirname "$e")/_aborted/$chain-$label"; [ -e "$d" ] && d="$d-$(date -u +%H%M%S)"
    mkdir -p "$(dirname "$e")/_aborted"; mv "$e" "$d"
    echo "set aside $chain-$label"
    ;;
  recheck)
    # Re-runs the checker on a finished chain's evidence (store backups + the GitHub view saved in result.json) in a
    # throwaway container without a daemon; writes <evidence>/recheck/result.json and keeps the first result as is.
    run=$1 chain=$2 e=$(evid "$1" "$2")
    [ -f "$e/result.json" ] && [ -d "$e/stores" ] || { echo "no result.json or stores in $e" >&2; exit 1; }
    rm -rf "$e/recheck"; mkdir -p "$e/recheck"; cp -R "$e/facts.json" "$e/fault" "$e/stores" "$e/recheck/"
    docker run --rm --entrypoint "" -u sa -v "$e:/eval-src:ro" -v "$e/recheck:/eval" -v "$TOOLS:/eval-tools:ro" \
      -e CHECK_SA_DB=/eval/stores/superagent.sqlite -e CHECK_SESSIONS_DB=/eval/stores/sessions.db \
      -e CHECK_GITHUB_FROM=/eval-src/result.json "$SA_IMAGE" python3 -I /eval-tools/chains/check_chain.py
    ;;
  down)
    c=$(name "$1" "$2") e=$(evid "$1" "$2")
    docker exec -u sa "$c" sh -c '. /eval-tools/chains/container/env.sh; touch $TC29_DIR/stop-watcher; mkdir -p /eval/stores;
      for f in "$SA_DB" "$SESSIONS_DB"; do [ -n "$f" ] && [ -f "$f" ] && sqlite3 "$f" ".backup /eval/stores/$(basename "$f")"; done;
      cd "$AGH_HOME" 2>/dev/null && find . -type f \( -name "*.log" -o -name "*.log.*" -o -name "*.jsonl" \) -size -50M \
        -exec sh -c "mkdir -p /eval/agh-logs/\$(dirname \"\$1\") && cp \"\$1\" /eval/agh-logs/\$1" _ {} \; ; true' || true
    docker logs "$c" > "$e/container.log" 2>&1 || true
    docker rm -f "$c" >/dev/null
    echo "down $c"
    ;;
  lark-init)
    dir=$1 app=$2; mkdir -p "$dir"; chmod 700 "$dir"
    printf 'App Secret of %s (typed input is hidden; press Enter): ' "$app" >&2
    # A secret piped in without a final newline makes read return 1; keep what was read (set -e would exit here).
    IFS= read -rs secret || [ -n "$secret" ]; echo >&2
    printf '%s\n' "$secret" | docker run -i --rm --entrypoint "" -e HOME=/lark-home -v "$dir:/lark-home" "$SA_IMAGE" sh -c \
      "lark-cli config init --app-id '$app' --app-secret-stdin --brand feishu && lark-cli config strict-mode bot && lark-cli config default-as bot"
    unset secret
    docker run --rm --entrypoint "" -e HOME=/lark-home -v "$dir:/lark-home" "$SA_IMAGE" sh -c \
      "lark-cli config strict-mode; lark-cli api GET /open-apis/bot/v3/info --as bot --format json | jq -c '{app_name: .bot.app_name, open_id: .bot.open_id}'"
    ;;
  ps)
    docker ps -a --filter label=sa-chains=1 --format '{{.Names}} {{.Status}}'
    ;;
  *) echo "unknown op $op" >&2; exit 2 ;;
esac
