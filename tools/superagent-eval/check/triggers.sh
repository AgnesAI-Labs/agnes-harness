#!/bin/sh
# Read-only: triggers, decisions and tickets since a UTC time. Usage: triggers.sh 2026-12-05T08:25 [source]
. "${TC29_DIR:-$HOME/tc29-0304}/env.sh"
SINCE=${1:?usage: triggers.sh <UTC ISO time> [feishu|github]}; SRC=${2:-%}
echo "== triggers (one row per source message is the pass criterion for TC-29-03)"
sqlite3 -readonly "$SA_DB" "select at, substr(id,1,8), json_extract(value,'\$.source'), coalesce(json_extract(value,'\$.meta.messageId'), json_extract(value,'\$.meta.commentId'), json_extract(value,'\$.meta.number')), substr(json_extract(value,'\$.text'),1,40) from trigger where at > '$SINCE' and json_extract(value,'\$.source') like '$SRC' order by at"
echo "== same source message seen more than once (must be empty)"
sqlite3 -readonly "$SA_DB" "select coalesce(json_extract(value,'\$.meta.messageId'), json_extract(value,'\$.meta.commentId')) m, json_extract(value,'\$.meta.updatedAt') u, count(*) n from trigger where at > '$SINCE' group by m, u having m is not null and n > 1"
echo "== decisions"
sqlite3 -readonly "$SA_DB" "select json_extract(value,'\$.at'), json_extract(value,'\$.kind'), json_extract(value,'\$.strength'), substr(json_extract(value,'\$.ticketId'),1,8), substr(json_extract(value,'\$.reason'),1,120) from decision where json_extract(value,'\$.at') > '$SINCE' order by rowid"
echo "== tickets (open = active)"
sqlite3 -readonly "$SA_DB" "select substr(id,1,8), coalesce(open,'ended'), json_array_length(value,'\$.assignments'), substr(json_extract(value,'\$.title'),1,40) from ticket order by rowid desc limit 10"
