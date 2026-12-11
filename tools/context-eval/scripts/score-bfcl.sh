#!/bin/zsh
# Official BFCL scoring of the arms of one output folder, inside the kit's container (upstream code never
# runs on the host). No model calls.
#
#   scripts/score-bfcl.sh <out> a b bp
#
# CTX_DATA (default: <out>/../../data) holds the pinned gorilla checkout. Mounts: the upstream checkout and
# the kit read-only, the output folder read-write. Writes <out>/<arm>/bfcl-scored.json.
set -eu
export PATH=/usr/local/bin:/opt/homebrew/bin:$PATH
out=$(cd "$1" && pwd); shift
kit=$(cd "$(dirname "$0")/.." && pwd)
data=${CTX_DATA:-$(cd "$out/../.." && pwd)/data}
for arm in "$@"; do
  [ -d "$out/$arm/runs" ] || { echo "$arm: no runs"; continue; }
  echo -n "$arm: "
  docker run --rm --network none -v "$data/gorilla/berkeley-function-call-leaderboard:/bfcl:ro" -v "$kit:/kit:ro" -v "$out:/runs" \
    ctxeval-bfcl:6ea5797 python /kit/bfcl-backend/score.py --manifest /kit/manifests/bfcl-120.json \
    --runs "/runs/$arm/runs" --out "/runs/$arm/bfcl-scored.json"
done
