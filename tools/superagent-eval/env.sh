# Shared settings for the #29 Superagent eval scripts. Every value can be overridden from the environment.
# Defaults are the mbp setup of the 2026-12-05 baseline.
: "${AGH_HOME:=$HOME/superagent-agh-1205}"                                        # AGH home of the daemon under test
: "${AGH_BUILD:=$HOME/.local/share/agh-builds/develop-bb4b55ad6-20261205}"         # build:local output (arm A or arm B)
: "${AGH_START:=$AGH_BUILD/start-1205.sh}"                                         # starts `agnes serve` for AGH_HOME on port 4277
: "${SERVE_PID_FILE:=$HOME/superagent-agh-1205-serve.pid}"
: "${SERVE_LOG:=$HOME/superagent-agh-1205-serve.log}"
: "${TC29_DIR:=$HOME/tc29-0304}"                                                   # where these scripts are installed; logs and flags live here
: "${SA_REPO:=lookfree/superagent-sandbox}"                                        # sandbox repo watched by the GitHub source
: "${GH_REAL:=/opt/homebrew/bin/gh}"
: "${GH_AGENT_CONFIG:=$HOME/.config/gh-agent}"                                     # gh config dir of the execution account
: "${LARK_REAL:=$HOME/.local/bin/lark-cli}"
: "${SA_DB:=$(ls "$AGH_HOME"/data/bundled-apps/*/superagent.sqlite 2>/dev/null | head -1)}"   # Superagent store (read-only use)
: "${SESSIONS_DB:=$AGH_HOME/data/sessions.db}"                                     # session ledger (read-only use)
export AGH_HOME AGH_BUILD AGH_START SERVE_PID_FILE SERVE_LOG TC29_DIR SA_REPO GH_REAL GH_AGENT_CONFIG LARK_REAL SA_DB SESSIONS_DB
export PATH="/opt/homebrew/bin:/usr/bin:/bin:$PATH"
ts() { /usr/bin/perl -MPOSIX=strftime -MTime::HiRes=time -e '$t=time; print strftime("%H:%M:%S",localtime($t)).sprintf(".%03d",($t-int($t))*1000)'; }
