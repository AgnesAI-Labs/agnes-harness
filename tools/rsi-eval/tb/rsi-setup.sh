#!/bin/bash
# In the task container, before the agent runs: start the AGH daemon for $AGH_HOME, turn memory on
# (both arms) and, for the on arm, task experience on with automatic reviews, the way a user does it.
# Env: AGH_HOME, TBRSI_ARM (off|on), AGNES_SECRET_TB_PK_KEY (conversation key, for the daemon),
#      TBRSI_REVIEW_KEY (on arm), NODE_EXTRA_CA_CERTS (CA of the review gateway proxy).
# Prints one status line per step; never prints a key. Every agh call has a time limit (coreutils timeout).
# Each setting is read back; when one is not in force, it writes $L/setup-failed and exits 1, and the agent
# does not run (the driver voids the trial and runs it again).
set -u
A="--profile local-dev --permission full-access"
L=${TBRSI_LOG:-/logs/agent}
say() { echo "rsi-setup $(date -u +%H:%M:%S) $*"; }
fail() { say "$*"; touch "$L/setup-failed"; exit 1; }
up() { case "$(timeout 30 agh daemon status --profile local-dev 2>&1)" in *'"socketReachable":true'*) return 0 ;; esac; return 1; }

# The daemon is started on its own first. The CLI gives a new daemon 30 s to answer and stops it when it does
# not; on a busy host an emulated, CPU-limited container can need longer. Each try leaves the next one less to
# do (packages unpacked, tables made), so it is tried again, for up to 15 minutes.
start_daemon() {
  local t0 try=0
  t0=$(date +%s)
  while [ $(( $(date +%s) - t0 )) -lt 900 ]; do
    try=$((try + 1))
    if timeout 120 agh daemon start --profile local-dev >> "$L/daemon-start.log" 2>&1; then
      for i in 1 2 3; do up && { say "daemon ready (try $try)"; return 0; }; sleep 2; done
    fi
    # A start the time limit cut off can leave a daemon that comes up.
    up && { say "daemon ready (try $try, late)"; return 0; }
    sleep 5
  done
  return 1
}
start_daemon || fail "daemon NOT ready"

# Memory: automatic, user memory read too (what the memory settings page saves). A set can answer with an
# error and still be saved, so the setting is read back.
mem_on() {
  timeout 120 agh settings memory get --cwd /app --json $A > "$L/memory-settings.json" 2>&1
  grep -q '"mode":"auto"' "$L/memory-settings.json" && grep -q '"userEnabled":true' "$L/memory-settings.json"
}
for try in 1 2 3; do
  printf '{"settings":{"mode":"auto","userEnabled":true}}' |
    timeout 120 agh settings memory set --file - --cwd /app $A > "$L/memory-set.log" 2>&1 && say "memory set" ||
    say "memory set answered an error (try $try): $(head -c 300 "$L/memory-set.log")"
  mem_on && break
  sleep 5
done
mem_on || fail "memory NOT on"

if [ "${TBRSI_ARM:-off}" = on ]; then
  rsi_on() {
    timeout 120 agh api refinement.get --json $A > "$L/rsi-settings.json" 2>&1
    grep -q '"enabled":true' "$L/rsi-settings.json" && grep -q '"mode":"auto"' "$L/rsi-settings.json"
  }
  if rsi_on; then
    say "rsi already on"
  else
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
    for try in 1 2 3; do
      rev=$(sed -E 's/.*"revision":"([0-9a-f]+)".*/\1/' "$L/rsi-settings.json")
      printf '{"settings":{"enabled":true,"mode":"auto","credentialRef":"secret://generic/%s","model":"%s","baseUrl":"https://api.llm.sg/v1"},"expectedRevision":"%s"}' \
        "$u" "${TBRSI_REVIEW_MODEL:-deepseek-v4.1-flash-1017}" "$rev" |
        timeout 120 agh api refinement.save --params - $A > "$L/rsi-save.log" 2>&1 && say "rsi on" ||
        say "rsi save answered an error (try $try): $(head -c 300 "$L/rsi-save.log")"
      rsi_on && break
      sleep 5
    done
    rsi_on || fail "rsi NOT on"
  fi
fi
exit 0
