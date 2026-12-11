#!/bin/zsh
# The 20 no-model protocol replays on one arm, then the rule check.
# Usage: run-arm.sh <a|b> <base port> <output name> [run-replays options, e.g. --only R01,R06]
#   CHAN_ROOT   run host working directory (default ~/rsi-eval-runs/acc-1211/channel-eval)
#   CHAN_ARMS   where the built checkouts arm-a / arm-b live (default ~/rsi-eval-runs/acc-1211)
set -eu
arm=$1; base=$2; name=$3; shift 3
case "$arm" in a|b) ;; *) echo "arm must be a or b" >&2; exit 2 ;; esac
root=${CHAN_ROOT:-$HOME/rsi-eval-runs/acc-1211/channel-eval}
arms=${CHAN_ARMS:-$HOME/rsi-eval-runs/acc-1211}
export PATH=$HOME/.local/bin:/opt/homebrew/bin:$PATH
out="$root/out/$name"
mkdir -p "$out"
cd "$arms/arm-$arm"
mise exec -- node --import tsx tools/channel-eval/run-replays.ts --arm "$arm" --port "$base" \
  --dir "$root/r$arm" --out "$out" "$@" || echo "runner exited with $?"
/usr/bin/python3 -I tools/channel-eval/check.py --evidence "$out" --out "$out/check.json" || echo "checker exited with $?"
echo "finished: $out/check.json"
