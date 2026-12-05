#!/bin/sh
# Read-only: Superagent's own replies (outbox) and Feishu delivery markers. A reply stuck at "sending" stays pending.
. "${TC29_DIR:-$HOME/tc29-0304}/env.sh"
sqlite3 -readonly "$SA_DB" "select substr(id,1,8), json_extract(value,'\$.channel.source'), json_extract(value,'\$.status'), json_extract(value,'\$.kind'), substr(json_extract(value,'\$.text'),1,50) from outbox order by rowid desc limit ${1:-10}"
echo "== feishu delivery markers (sent / sending / uncertain)"
sqlite3 -readonly "$SA_DB" "select key, value from kv where key like 'feishu-delivery:%' order by rowid desc limit ${1:-10}"
