#!/bin/bash
# Machine gates before a batch (coordinator rule for the shared run machine, 2026-12-11):
#   - start only when the 1-minute load is below 22; poll every 3 minutes while it is not;
#   - while the load is above 12, run one AGH session at a time (prints SESSIONS=1, else SESSIONS=2);
#   - do not start when the root volume has less than 1.5 GB free.
# Usage: eval "$(scripts/gate.sh)"   -> sets SESSIONS, or exits 3 when the disk gate fails.
set -u
free_kb() { df -k / | awk 'NR==2 {print $4}'; }
load1() { uptime | sed 's/.*load averages\{0,1\}: *//' | awk '{gsub(",","",$1); print $1}'; }
if [ "$(free_kb)" -lt 1572864 ]; then
  echo "echo 'disk gate: less than 1.5 GB free on /, not starting' >&2; exit 3"
  exit 0
fi
while awk -v l="$(load1)" 'BEGIN { exit !(l >= 22) }'; do
  echo "load $(load1) >= 22, waiting 180 s" >&2
  sleep 180
done
if awk -v l="$(load1)" 'BEGIN { exit !(l > 12) }'; then echo "SESSIONS=1"; else echo "SESSIONS=2"; fi
echo "gate ok: load $(load1), free $(( $(free_kb) / 1024 )) MB" >&2
