#!/bin/sh
# Executes the crash requests the gh / lark wrappers drop in $TC29_DIR/req (the wrappers run inside ticket sessions).
# Start it with `docker exec -d`; stop it with: touch $TC29_DIR/stop-watcher
. /eval-tools/chains/container/env.sh
mkdir -p "$TC29_DIR/req"; rm -f "$TC29_DIR/stop-watcher"
echo "$(ts) watcher up pid=$$" >> "$TC29_DIR/inject.log"
while [ ! -e "$TC29_DIR/stop-watcher" ]; do
  for f in "$TC29_DIR"/req/*; do
    [ -e "$f" ] || continue
    read delay point < "$f"; rm -f "$f"
    [ "$delay" != 0 ] && sleep "$delay"
    /eval-tools/chains/container/crash.sh "$point"
  done
  sleep 0.1
done
