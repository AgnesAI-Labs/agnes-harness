#!/bin/zsh
# Gate for a batch on the shared run host: waits until the 1-minute load is below the limit (polling every
# 3 minutes) and refuses to start when free disk space is under the floor. Then runs the command.
#   LOAD_LIMIT (default 22)   DISK_FLOOR_KB (default 1572864 = 1.5 GB)
limit=${LOAD_LIMIT:-22}
floor=${DISK_FLOOR_KB:-1572864}
while :; do
  load=$(sysctl -n vm.loadavg | awk '{print $2}')
  free=$(df -k / | awk 'NR==2 {print $4}')
  if [ "$free" -lt "$floor" ]; then
    echo "$(date +%H:%M:%S) free disk ${free} KB is under the floor ${floor} KB: not starting"
    exit 3
  fi
  if awk -v l="$load" -v m="$limit" 'BEGIN{exit !(l<m)}'; then break; fi
  echo "$(date +%H:%M:%S) load $load >= $limit, waiting"
  sleep 180
done
echo "$(date +%H:%M:%S) load $load, free ${free} KB, starting: $*"
exec "$@"
