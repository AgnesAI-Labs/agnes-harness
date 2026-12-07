# Settings inside one chain container (Linux). Sourced by the container scripts and by the gh wrapper
# (fault/gh-agent.tc29 sources $TC29_DIR/env.sh, which init.sh points here).
: "${AGH_HOME:=/home/sa/agh}"                         # fresh AGH home of this container
: "${AGH_BUILD:=/opt/agh}"                             # build:local output in the image
: "${AGH_PORT:=4378}"                                  # web port inside the container (not published)
: "${SA_STATE:=/home/sa/state}"                        # daemon cwd
: "${TC29_DIR:=/eval/fault}"                           # flags, req, gh-calls.log, inject.log of this chain
: "${SERVE_PID_FILE:=$TC29_DIR/serve.pid}"
: "${SERVE_LOG:=/eval/serve.log}"
: "${SA_REPO:=lookfree/superagent-sandbox}"
: "${GH_REAL:=/usr/local/bin/gh}"
: "${GH_AGENT_CONFIG:=/home/sa/.config/gh-agent}"      # execution account, copied in by init.sh
: "${LARK_REAL:=/usr/local/bin/lark-cli}"
: "${SA_DB:=$(ls "$AGH_HOME"/data/bundled-apps/*/superagent.sqlite 2>/dev/null | head -1)}"
: "${SESSIONS_DB:=$AGH_HOME/data/sessions.db}"
export AGH_HOME AGH_BUILD AGH_PORT SA_STATE TC29_DIR SERVE_PID_FILE SERVE_LOG SA_REPO GH_REAL GH_AGENT_CONFIG LARK_REAL SA_DB SESSIONS_DB
export AGNES_PROFILE=local-dev
export PATH="/home/sa/bin:/usr/local/bin:/usr/bin:/bin"
ts() { date -u +%FT%T.%3NZ; }
