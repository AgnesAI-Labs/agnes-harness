#!/bin/bash
# Usage: tbrsi-run.sh <off|on> <job-name> <task>
# One Harbor trial of one task with the RSI evaluation agent (agents/tbrsi_agents.py); results in ~/tb-pk/jobs/<job>.
# AGH's own --timeout is the task's agent limit; Harbor's is 2.5 times that, room for the daemon start on a busy
# host and the end-of-task review (1.6 until 12-04 14:50; only one trial, voided, ever reached it).
set -euo pipefail
arm=$1; job=$2; task=$3
export PATH=$HOME/.local/bin:$HOME/Library/Python/3.9/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH
set -a; . "$HOME/.config/tb-pk/env"; . "$HOME/.config/rsi-eval/env"; set +a
export PYTHONPATH=$HOME/tb-pk/agents
export TBPK_AGH_TARBALL=$HOME/tb-pk/agh-out-RSI2/agnes-linux-x64.tar.gz
export TBRSI_ARM=$arm TBRSI_STATE_DIR=${TBRSI_STATE_DIR:-$HOME/tb-pk/rsi/state} TBRSI_DIR=$HOME/tb-pk/rsi
cd "$HOME/tb-pk"
exec harbor run -p tasks/terminal-bench -i "$task" -a tbrsi_agents:AghRsiAgent -m "agrouter/$TB_MODEL_ID" \
  --skip-credential-checks -n 1 -o jobs --job-name "$job" --agent-timeout-multiplier 2.5 -y
