#!/bin/sh
# Runs one sa-ops script against this container's daemon. Usage: sa.sh <script> [args…]   e.g. sa.sh watch.mts
. /eval-tools/chains/container/env.sh
cd "$AGH_BUILD/packages/cli"
s=$1; shift
exec node --import tsx "sa-ops/$s" "$@"
