# Shared settings for the #29 AppWorld eval scripts. Every value can be overridden from the environment.
# Defaults are the mbp setup of the 2026-12-05 baseline (arm A = develop bb4b55ad6).
: "${AW_HOME:=$HOME/eval-29-superagent/appworld}"                     # everything AppWorld lives under here
: "${AW_ROOT:=$AW_HOME}"                                      # APPWORLD_ROOT: data/ and experiments/outputs/
: "${AW_VENV:=$AW_HOME/venv}"                                         # Python 3.11 venv with appworld
: "${AW_VERSION:=0.1.3.post1}"                                        # appworld package version
: "${AW_PYTHON_BIN:=$HOME/.local/bin/python3.11}"                     # interpreter the venv is made from
: "${AW_CODE:=$HOME/eval-29-swebench/code}"                           # AGH code copy (git archive + pnpm install + native build)
: "${AW_ENV_FILE:=$HOME/.config/rsi-eval/env}"                        # sets RSI_EVAL_API_KEY; sourced, never printed
: "${AW_CONFIG:=tools/swebench-eval/run-config.deepseek.json}"        # model config, same file as the SWE-bench leg
: "${AW_TASKS:=tools/appworld-eval/selection/tasks.txt}"              # the 15 fixed task ids
: "${AW_DATASET:=agh29_15}"                                           # dataset name the evaluator gets (data/datasets/<name>.txt)
: "${AW_EXPERIMENT:=agh29-appworld-A}"                                # AppWorld experiment name (outputs folder)
: "${AW_OUT:=$HOME/eval-29-superagent/aw-runs/$AW_EXPERIMENT}"        # runner output; kept outside AW_HOME so the
                                                                      # agent's working folder is not next to data/
: "${AW_WORLD_PORT:=4790}"                                            # world server port (shard i uses +i-1)
: "${AW_SHARDS:=1}"
: "${AW_BUDGET:=3}"                                                   # USD, whole output folder (smoke included)
export AW_HOME AW_ROOT AW_VENV AW_VERSION AW_PYTHON_BIN AW_CODE AW_ENV_FILE AW_CONFIG AW_TASKS AW_DATASET \
  AW_EXPERIMENT AW_OUT AW_WORLD_PORT AW_SHARDS AW_BUDGET
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"
