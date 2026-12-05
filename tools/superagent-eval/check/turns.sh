#!/bin/sh
# Read-only: last turn start/end per Superagent session. A turn/start after the last daemon start with no turn/end
# and no progress for minutes = the session is stuck (TC-29-04 P1/P2). Usage: turns.sh [session-key-like]
. "${TC29_DIR:-$HOME/tc29-0304}/env.sh"
K=${1:-superagent:%}
sqlite3 -readonly "$SESSIONS_DB" "select session_key, max(case when type='turn/start' then ts end) last_start, max(case when type='turn/end' then ts end) last_end, max(ts) last_event from events where session_key like '$K' group by session_key order by last_event desc limit 15"
