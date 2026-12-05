#!/bin/sh
# Runs OUTSIDE the worker sandbox (start it over ssh): the wrappers drop crash requests in $TC29_DIR/req; this executes
# them. Inside the sandbox a wrapper can neither see nor kill the daemon. Stop it with: touch $TC29_DIR/stop-watcher
. "${TC29_DIR:-$HOME/tc29-0304}/env.sh"
mkdir -p "$TC29_DIR/req"; rm -f "$TC29_DIR/stop-watcher"
while [ ! -e "$TC29_DIR/stop-watcher" ]; do
  for f in "$TC29_DIR"/req/*; do
    [ -e "$f" ] || continue
    read delay point < "$f"; rm -f "$f"
    [ "$delay" != 0 ] && sleep "$delay"
    "$TC29_DIR/crash.sh" "$point"
  done
  sleep 0.1
done
