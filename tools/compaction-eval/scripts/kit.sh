#!/bin/bash
# Runs one kit entry inside a built product checkout on the run machine.
#   scripts/kit.sh <a|b> <entry.ts> [args...]
# ACC_ROOT   root that holds arm-a/ and arm-b/ (default ~/rsi-eval-runs/acc-1211)
# KIT_ENV    env file with the model key; it is sourced into this process only and never printed.
set -euo pipefail
arm="$1"; entry="$2"; shift 2
export PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"
root="${ACC_ROOT:-$HOME/rsi-eval-runs/acc-1211}"
cd "$root/arm-$arm"
if [ -n "${KIT_ENV:-}" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$KIT_ENV"
  set +a
fi
exec mise exec -- node tools/toolchain/run.mjs exec tsx "tools/compaction-eval/$entry" "$@"
