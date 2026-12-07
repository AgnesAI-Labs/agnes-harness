#!/bin/sh
# One-time set-up of a fresh chain container, as user sa: fault dirs, the execution account's gh config (copied from
# the read-only mount, never printed), the gh-agent wrapper (fault/gh-agent.tc29: logs every call, injects only with a
# scoped flag), the lark wrapper when a lark-cli config is mounted, and sa-ops next to @agnes/sdk.
set -e
. /eval-tools/chains/container/env.sh
mkdir -p "$TC29_DIR/flags" "$TC29_DIR/req" "$TC29_DIR/feishu/flags" /home/sa/bin "$SA_STATE"
cp /eval-tools/chains/container/env.sh "$TC29_DIR/env.sh"
umask 077
mkdir -p "$GH_AGENT_CONFIG"
for f in hosts.yml config.yml; do [ -f "/run/gh-agent/$f" ] && cp "/run/gh-agent/$f" "$GH_AGENT_CONFIG/$f"; done
umask 022
printf '#!/bin/sh\nTC29_DIR=%s; export TC29_DIR\nexec /bin/sh /eval-tools/fault/gh-agent.tc29 "$@"\n' "$TC29_DIR" > /home/sa/bin/gh-agent
chmod 755 /home/sa/bin/gh-agent
if [ -d /run/lark-cli ]; then
  # /run/lark-cli = a HOME made by `dx.sh lark-init` (lark-cli keeps its config and, on Linux, its secrets under HOME)
  umask 077; mkdir -p /home/sa/lark-home; cp -R /run/lark-cli/. /home/sa/lark-home/; umask 022
  printf '#!/bin/sh\nTC29_DIR=%s; LARK_HOME=/home/sa/lark-home; export TC29_DIR LARK_HOME\nexec /bin/sh /eval-tools/fault/lark-cli-superagent.tc29 "$@"\n' "$TC29_DIR" > /home/sa/bin/lark-cli-superagent
  chmod 755 /home/sa/bin/lark-cli-superagent
fi
cp /eval-tools/sa-ops/*.mts /eval-tools/chains/container/*.mts "$AGH_BUILD/packages/cli/sa-ops/"
GH_CONFIG_DIR="$GH_AGENT_CONFIG" gh api user --jq '"agent account: " + .login'
echo "$(ts) init done" >> "$TC29_DIR/inject.log"
