#!/bin/bash
# In the task container, before the agent runs: start the AGH daemon for $AGH_HOME, turn memory on
# (both arms) and, for the on arm, task experience on with automatic reviews, the way a user does it.
# Env: AGH_HOME, TBRSI_ARM (off|on), AGNES_SECRET_TB_PK_KEY (conversation key, for the daemon),
#      TBRSI_REVIEW_KEY (on arm), NODE_EXTRA_CA_CERTS (CA of the review gateway proxy).
# Prints one status line per step; never prints a key. Every agh call has a time limit (coreutils timeout).
set -u
A="--profile local-dev --permission full-access"
L=${TBRSI_LOG:-/logs/agent}
say() { echo "rsi-setup $(date -u +%H:%M:%S) $*"; }

# The daemon is started on its own first: a fresh home on an emulated, CPU-limited container can take longer
# than the CLI's 30 s readiness deadline, and the start gives up then. Each try leaves the next one less to do
# (packages unpacked, tables made), so it is tried again, up to six times.
start_daemon() {
  for try in 1 2 3 4 5 6; do
    timeout 90 agh daemon start --profile local-dev >> "$L/daemon-start.log" 2>&1
    for i in $(seq 1 10); do
      case "$(timeout 20 agh daemon status --profile local-dev 2>&1)" in
        *'"socketReachable":true'*) say "daemon ready (try $try)"; return 0 ;;
      esac
      sleep 3
    done
  done
  say "daemon NOT ready"
  return 1
}
start_daemon || exit 1

# Memory: automatic, user memory read too (what the memory settings page saves).
printf '{"settings":{"mode":"auto","userEnabled":true}}' |
  timeout 120 agh settings memory set --file - --cwd /app $A > "$L/memory-set.log" 2>&1 && say "memory set" ||
  say "memory set FAILED: $(head -c 300 "$L/memory-set.log")"
timeout 120 agh settings memory get --cwd /app --json $A > "$L/memory-settings.json" 2>&1

if [ "${TBRSI_ARM:-off}" = on ]; then
  st=$(timeout 120 agh api refinement.get --json $A 2>&1)
  case "$st" in
    *'"enabled":true'*) say "rsi already on" ;;
    *)
      u=$(cat /proc/sys/kernel/random/uuid)
      mkdir -p -m 700 "$AGH_HOME/secrets" "$AGH_HOME/secrets/generic" "$AGH_HOME/auth" "$AGH_HOME/locks"
      f=$AGH_HOME/secrets/generic/$u
      # The credential store's own file (createCredentialStore().putGeneric): the review key the user adds.
      (
        umask 077
        printf '{"version":1,"kind":"api-key","provider":"generic","value":"%s","label":"RSI evaluation review service","createdAt":"%s"}\n' \
          "$TBRSI_REVIEW_KEY" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" > "$f"
      )
      chmod 600 "$f"
      rev=$(echo "$st" | sed -E 's/.*"revision":"([0-9a-f]+)".*/\1/')
      printf '{"settings":{"enabled":true,"mode":"auto","credentialRef":"secret://generic/%s","model":"%s","baseUrl":"https://api.llm.sg/v1"},"expectedRevision":"%s"}' \
        "$u" "${TBRSI_REVIEW_MODEL:-deepseek-v4.1-flash-1017}" "$rev" |
        timeout 120 agh api refinement.save --params - $A > "$L/rsi-save.log" 2>&1 && say "rsi on" ||
        say "rsi save FAILED: $(head -c 300 "$L/rsi-save.log")"
      ;;
  esac
  timeout 120 agh api refinement.get --json $A > "$L/rsi-settings.json" 2>&1
fi
exit 0
