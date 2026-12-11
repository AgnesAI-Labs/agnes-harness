#!/bin/zsh
# τ²-bench through the channel, one arm. Usage: run-tau.sh <a|b> <base port> [driver options...]
#   CHAN_ENV    env file with the model key (sourced into this process; never printed)
#   CHAN_CONFIG run config (provider, upstream, model, keyEnv, prices)
#   CHAN_OUT    output directory          CHAN_BUDGET  budget of this arm in USD (default 1.9)
#   CHAN_TAU_URL (optional) an upstream environment container that is already running
# Starts the upstream container (no host mounts), runs the driver, stops the container it started.
set -eu
arm=$1; base=$2; shift 2
case "$arm" in a|b) ;; *) echo "arm must be a or b" >&2; exit 2 ;; esac
: ${CHAN_ENV:?} ${CHAN_CONFIG:?} ${CHAN_OUT:?}
export PATH=$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH
image=${CHAN_TAU_IMAGE:-channel-eval-tau2:d922290}
name=chan30-tau-$arm
set -a; . "$CHAN_ENV"; set +a
mkdir -p "$CHAN_OUT"
# The upstream environment: either one already running (CHAN_TAU_URL, e.g. started once for both arms because
# its start-up takes minutes on a loaded machine), or a container started and stopped by this script.
if [ -n "${CHAN_TAU_URL:-}" ]; then
  url=$CHAN_TAU_URL
else
  url="http://127.0.0.1:$((base + 3))"
  # --rm: the container is removed by Docker when it stops; only this script's own container is stopped.
  docker run -d --rm --name "$name" --add-host host.docker.internal:host-gateway \
    -p 127.0.0.1:$((base + 3)):8000 "$image" >/dev/null
  trap 'docker stop -t 2 "chan30-tau-'"$arm"'" >/dev/null 2>&1 || true' EXIT
fi
# Wait for the bridge server in the container (up to 30 minutes on a loaded machine); stop if it never answers.
healthy=0
for i in $(seq 1 360); do
  if health=$(curl -fsS -m 3 "$url/health" 2>/dev/null); then
    print -r -- "$health" > "$CHAN_OUT/tau-image-$arm.json"; healthy=1; break
  fi
  /bin/sleep 2
done
if [ $healthy -ne 1 ]; then echo "INFRA: the tau2 container did not answer at $url" >&2; exit 3; fi
cd "$HOME/rsi-eval-runs/acc-1211/arm-$arm"
mise exec -- node --import tsx tools/channel-eval/run-tau.ts --arm "$arm" --port "$base" \
  --env "$url" --config "$CHAN_CONFIG" \
  --dir "$HOME/rsi-eval-runs/acc-1211/channel-eval/t$arm" --out "$CHAN_OUT" \
  --budget-usd "${CHAN_BUDGET:-1.9}" "$@"
