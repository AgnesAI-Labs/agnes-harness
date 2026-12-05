#!/bin/zsh
# #29 AppWorld eval: scores the run with AppWorld's official evaluator, then joins it with the runner's
# per-task results. From the AGH code copy's root (settings in env.sh):
#
#   tools/appworld-eval/score.sh
#
# The 15 task ids go in as a dataset of their own ($AW_ROOT/data/datasets/$AW_DATASET.txt), so the official
# `appworld evaluate <experiment> <dataset>` scores exactly them. Reports land in
# $AW_ROOT/experiments/outputs/$AW_EXPERIMENT/evaluations/$AW_DATASET.{json,txt}; summary in $AW_OUT/summary.json.
# A task the runner never reached has no outputs and is scored as failed by the evaluator (suppress_errors).
set -eu
here=${0:A:h}
. "$here/env.sh"
cp "$AW_TASKS" "$AW_ROOT/data/datasets/$AW_DATASET.txt"
cd "$AW_ROOT"
APPWORLD_ROOT="$AW_ROOT" "$AW_VENV/bin/appworld" evaluate "$AW_EXPERIMENT" "$AW_DATASET" --root "$AW_ROOT" \
  | tee "$AW_OUT/evaluate.log"
cd - >/dev/null
/usr/bin/python3 -I "$here/summarize.py" \
  --evaluation "$AW_ROOT/experiments/outputs/$AW_EXPERIMENT/evaluations/$AW_DATASET.json" \
  --runs "$AW_OUT" --tasks "$AW_TASKS" --out "$AW_OUT/summary.json"
