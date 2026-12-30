#!/usr/bin/env bash
# One attempt at one task: registers the model, installs the interceptor, runs `agh -p` on
# $STATE/instruction.txt with the shipped preset, and leaves the evidence in $LOGS.
#
# Runs in the task's container, started by agh_agent.py, and on any machine by dry-run.mjs. What it needs
# comes from the environment, except the key: that is in $STATE/key, which is read and removed first, so no
# process list and no environment ever has it. AGH keeps it in its own store while the turn runs.
#
# Ends with 0 when the attempt is one to grade, 75 when the endpoint failed, 2 when the turn never started.
set -uo pipefail
umask 022

: "${STATE:?}" "${LOGS:?}" "${BENCH:?}" "${MODEL:?}"
PRESET="${PRESET:-minimal}"
PERMISSION="${PERMISSION:-full-access}"
NODE="${NODE:-/opt/agh/runtime/node}"
# Kept back from the task's limit for what follows the turn, so that the turn ends itself and Harbor
# does not have to kill it.
MARGIN_S="${MARGIN_S:-45}"
export AGH_HOME="$STATE/home"
mkdir -p "$LOGS"

stop() {
  echo "$1" >&2
  exit 2
}
key="$(cat "$STATE/key" 2>/dev/null)"
rm -f "$STATE/key"
[ -n "$key" ] || stop "attempt: no key in $STATE/key"
[ -n "${OPENAI_BASE_URL:-}" ] || stop "attempt: OPENAI_BASE_URL is not set"

# An OpenRouter request can name the one provider that may serve it. AGH has no setting for that, so a
# local forwarder adds the field.
if [ -n "${OPENROUTER_PROVIDER:-}" ]; then
  "$NODE" "$BENCH/arena/pin.mjs" "$OPENAI_BASE_URL" "$OPENROUTER_PROVIDER" >"$STATE/pin.url" 2>"$LOGS/pin.err" &
  pin=$!
  trap 'kill "$pin" 2>/dev/null' EXIT
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$STATE/pin.url" ] && break; sleep 0.5; done
  OPENAI_BASE_URL="$(cat "$STATE/pin.url")"
  [ -n "$OPENAI_BASE_URL" ] || stop "attempt: the provider pin did not start"
  export OPENAI_BASE_URL
fi

# A home sets itself up while its plugins folder does not exist yet.
[ -d "$AGH_HOME/profiles" ] || agh daemon start >/dev/null 2>"$LOGS/daemon.err"
mkdir -p "$AGH_HOME/plugins"
rm -rf "$AGH_HOME/plugins/independent-work"
cp -R "$BENCH/interceptor" "$AGH_HOME/plugins/independent-work" || stop "attempt: the interceptor is missing"

saved=
for _ in 1 2 3 4 5 6; do
  if AGH_BENCH_API_KEY="$key" "$NODE" "$BENCH/arena/account.mjs" |
    agh api config.save --params - --json >/dev/null 2>"$LOGS/config-save.err"; then
    saved=1
    break
  fi
  sleep 3
done
[ -n "$saved" ] || stop "attempt: the model could not be registered: $(tail -n 3 "$LOGS/config-save.err")"

agh package status 2>/dev/null | grep '^independent-work@' >"$LOGS/interceptor.txt"
grep -q 'desired=enabled .*trusted=true' "$LOGS/interceptor.txt" || stop "attempt: the interceptor is not active"
# The turn runs in a process of its own; services it starts outlive that process.
agh daemon stop >/dev/null 2>&1

limit=
if [ -n "${TIME_LIMIT_S:-}" ]; then
  limit=$((TIME_LIMIT_S - SECONDS - MARGIN_S))
  [ "$limit" -ge 60 ] || limit=60
fi
began=$(date +%s)
# The container is thrown away and nobody is there to ask, so a deletion runs like any other command.
agh -p --mode stream-json --standalone --keep-background-jobs --allow-bulk-delete \
  --preset "$PRESET" --permission "$PERMISSION" ${limit:+--timeout "$limit"} \
  --prompt-file "$STATE/instruction.txt" \
  </dev/null >"$LOGS/agh-stream.jsonl" 2>"$LOGS/stderr.log"
status=$?

removed="$(printf '%s' "$key" | "$NODE" "$BENCH/arena/redact.mjs" "$LOGS" "$AGH_HOME/data/model-requests")"
key=
rm -rf "$AGH_HOME/secrets"
"$NODE" "$BENCH/arena/outcome.mjs" "$LOGS/agh-stream.jsonl" "$status" "$limit" "$AGH_HOME/data/audit" "$began" \
  "$removed" >"$LOGS/exit.json"
ended=$?
# The kept requests may hold anything the model read. They prove the system prompt and stay private.
{
  tar -czf "$LOGS/model-requests.tar.gz" -C "$AGH_HOME/data" --exclude '*.sqlite*' model-requests
  "$NODE" "$BENCH/system-prompt.mjs" "$LOGS/agh-stream.jsonl" "$AGH_HOME/data/model-requests" "$LOGS"
  "$NODE" "$BENCH/trajectory.mjs" "$LOGS/agh-stream.jsonl" --create "$LOGS/trajectory.json"
} >"$LOGS/export.log" 2>&1

[ "$ended" = 0 ] || tail -n 5 "$LOGS/stderr.log" >&2
exit "$ended"
