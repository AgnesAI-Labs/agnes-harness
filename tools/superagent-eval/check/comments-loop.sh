#!/bin/sh
# TC-29-03(2): N plain comments on one issue, one every 2 minutes, from the REQUESTER account (default gh login).
# Usage: comments-loop.sh <issue> [count=5]
. "${TC29_DIR:-$HOME/tc29-0304}/env.sh"
n=${2:-5}
for k in $(seq 1 "$n"); do
  url=$(gh issue comment "$1" -R "$SA_REPO" --body "TC29N$k 记录（去重测试第 $k 条普通评论）：无需回复，不要改代码。")
  echo "$(ts) N$k $url"
  [ "$k" -lt "$n" ] && sleep 120
done
