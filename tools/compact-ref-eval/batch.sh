#!/bin/zsh
# Runs several kit scripts of evaluation item 06 as ONE batch, one after the other (one AGH session at a time).
#
#   CR_ENV=<env file> CR_CONFIG=<run-config.json> tools/compact-ref-eval/batch.sh <batch file>
#
# Batch file: one run per line, `<arm checkout> <script.ts> [arguments]`; empty lines and lines starting
# with # are skipped. The load gate is passed once, before the first run of the batch; the disk gate is
# checked before every run. A run that fails does not stop the batch; its exit status is printed.
set -u
: ${CR_ENV:?} ${CR_CONFIG:?}
batch=$1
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
gate
export CR_GATED=1
while IFS= read -r line; do
  case "$line" in ''|'#'*) continue ;; esac
  dir=${line%% *}
  rest=${line#* }
  free=$(/bin/df -k / | /usr/bin/awk 'NR==2{print $4}')
  if [ "$free" -lt "${CR_MIN_FREE_KB:-1572864}" ]; then echo "=== STOP: only ${free} KB free" >&2; exit 3; fi
  echo "=== $(date '+%H:%M:%S') $line" >&2
  (cd "$dir" && eval "zsh tools/compact-ref-eval/run.sh $rest" < /dev/null)
  echo "=== exit $? $(date '+%H:%M:%S')" >&2
done < "$batch"
