#!/bin/zsh
# Starts one kit script of evaluation item 06 from the root of an arm checkout on the run machine.
#
#   CR_ENV=<env file> CR_CONFIG=<run-config.json> tools/compact-ref-eval/run.sh <script.ts> [arguments]
#
# The env file must set the variable the run config names as keyEnv. It is sourced into this process only
# and is never printed. batch.sh passes the start gate once for a whole batch and then starts each run with
# CR_GATED=1.
set -eu
: ${CR_ENV:?} ${CR_CONFIG:?}
script=$1
shift
export PATH=$HOME/.local/bin:/opt/homebrew/bin:$PATH
gate() {
  # Shared machine: start only when the 1-minute load is at most CR_MAX_LOAD (22) and the disk has at least
  # CR_MIN_FREE_KB (1.5 GB) free; otherwise wait and poll every 3 minutes. Above a load of 12 this kit runs
  # one AGH session at a time (its scripts are sequential; do not start a second batch then).
  max=${CR_MAX_LOAD:-22}
  min=${CR_MIN_FREE_KB:-1572864}
  while :; do
    load=$(/usr/sbin/sysctl -n vm.loadavg | /usr/bin/awk '{print $2}')
    free=$(/bin/df -k / | /usr/bin/awk 'NR==2{print $4}')
    if /usr/bin/awk -v l="$load" -v m="$max" -v f="$free" -v n="$min" 'BEGIN{exit !(l<=m && f>=n)}'; then break; fi
    echo "load $load (limit $max), free ${free} KB (minimum $min); waiting 3 minutes" >&2
    sleep 180
  done
}
[ -n "${CR_GATED:-}" ] || gate
# Optional CR_CACHE_ROOT: one transpile cache per arm checkout under it, shared by every home of this kit
# (see lib/driver.ts). Without it every host start transpiles the product's packages again.
if [ -n "${CR_CACHE_ROOT:-}" ]; then
  export CR_TRANSPILE_CACHE="$CR_CACHE_ROOT/$(basename "$PWD")"
  mkdir -p "$CR_TRANSPILE_CACHE"
fi
set -a; . "$CR_ENV"; set +a
exec mise exec -- node --import tsx "tools/compact-ref-eval/$script" --config "$CR_CONFIG" "$@"
