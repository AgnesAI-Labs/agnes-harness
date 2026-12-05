#!/bin/sh
# GitHub side: comments (with Superagent's reply marker id) on issues/PRs, plus the sandbox PR list.
# Usage: github.sh <number> [number…]. Pass criterion TC-29-04b: exactly one comment per marker id.
. "${TC29_DIR:-$HOME/tc29-0304}/env.sh"
export GH_CONFIG_DIR="$GH_AGENT_CONFIG"
for n in "$@"; do
  echo "== #$n issue comments"
  "$GH_REAL" api "repos/$SA_REPO/issues/$n/comments?per_page=100" --jq '.[] | [.id, .user.login, .created_at, ((.body|capture("superagent:(?<m>[0-9a-f]+) -->")|.m) // "-"), (.body|.[0:70]|gsub("\n";" "))] | @tsv'
  echo "== #$n review comments (if PR)"
  "$GH_REAL" api "repos/$SA_REPO/pulls/$n/comments?per_page=100" --jq '.[] | [.id, .user.login, .created_at, (.in_reply_to_id//"-"), (.body|.[0:70]|gsub("\n";" "))] | @tsv' 2>/dev/null
done
echo "== PRs"
"$GH_REAL" pr list -R "$SA_REPO" --state all --limit 30 --json number,state,author,headRefName,createdAt,title --jq '.[] | [.number,.state,.author.login,.headRefName,.createdAt,.title] | @tsv'
