#!/bin/zsh
# Shared-machine gate for one command: start only while the 1-minute load is below M27_LOAD (default 22)
# and the root volume has at least 1.5 GB free (`df -k /`); otherwise look again every 3 minutes.
#   zsh tools/market-eval/scripts/gate.sh <command> [args...]
limit=${M27_LOAD:-22}
while true; do
  load=$(uptime | sed -E 's/.*load averages?: *([0-9.]+).*/\1/')
  free=$(df -k / | tail -1 | awk '{print $4}')
  if /usr/bin/python3 -I -c 'import sys; sys.exit(0 if float(sys.argv[1]) < float(sys.argv[2]) and int(sys.argv[3]) >= 1572864 else 1)' "$load" "$limit" "$free"; then
    break
  fi
  echo "$(date '+%H:%M:%S') gate closed: load $load (start below $limit), free $((free / 1024)) MB (need 1536); waiting 180 s" >&2
  sleep 180
done
echo "$(date '+%H:%M:%S') gate open: load $load, free $((free / 1024)) MB; starting: $1 ..." >&2
exec "$@"
