#!/usr/bin/env bash
# #26 frozen acceptance on the evaluation machine (TC-26-02, TC-26-03), after freeze_b.py wrote frozen/B.
#   accept.sh proxy            the budget proxy on the acceptance log (CAP_USD, default 8)
#   accept.sh lists            frozen/lists-26-B.json: the acceptance tasks per role, and the A rerun (one per role)
#   accept.sh b                arm B: each role's 2 acceptance tasks with that role's frozen harness (base if B = A)
#   accept.sh a                arm A rerun: one acceptance task per role on the base harness, the same session
#   accept.sh brep ROLE...     TC-26-01: the named roles' B tasks once more (arm Brep-<role>), for reproducibility
#   accept.sh evalplus ROLE    EvalPlus frozen arm: the 30 held-out problems with ROLE's frozen harness
#   accept.sh homecheck        every B and A trial's AGH home against its frozen tree (home_check.py)
#   accept.sh ledger           TC-26-05: AGH's ledger against the proxy log, arm B and the A rerun (ledger_check.py)
#   accept.sh spend            tokens and dollars per run id of the acceptance log
set -euo pipefail
E26="${E26:-$HOME/eval-26-harness2}"
T=$E26/agh-src/tools/harness2-eval
OUT="$E26/runs/accept"
FROZEN="$E26/frozen"
# Trials land in Harness²'s rollouts dir as wb-code-ag-<arm>__<task>__r1 (the arm is B-<role> or A-rerun).
ROLLOUTS="$E26/runs/wb/code/rollouts"
CAP_USD=${CAP_USD:-8}
ROLES="algo developer ops pm qa"
export PATH=$HOME/.local/share/mise/installs/node/24.20.0/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH
mkdir -p "$OUT"
PORT=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["proxyPort"])' "$T/run-config.deepseek.json")

gateway_up() {
  local up; up=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["upstream"])' "$T/run-config.deepseek.json")
  [ "$(curl -s -m 15 -o /dev/null -w '%{http_code}' "$up/models")" != "000" ] || { echo "gateway unreachable; not starting" >&2; exit 3; }
}

# accept_run RUNID ARM LIST [HARNESS]: one acceptance batch through the proxy under run id RUNID.
accept_run() {
  local run=$1 arm=$2 list=$3 harness=${4:-}
  gateway_up
  set -a; . "$HOME/.config/rsi-eval/env"; set +a
  cd "$E26/harness2"
  set -a; . ./.env; set +a
  export HARNESS2_WB_BACKEND_URL="http://127.0.0.1:$PORT/run/$run/chat/completions"
  export HARNESS2_WB_BACKEND_KEY="$RSI_EVAL_API_KEY"
  .venv/bin/python -m harness2.cli.accept --bench wb --subset code --substrate ag \
    --lists "$FROZEN/lists-26-B.json" --list "$list" --arm "$arm" --out "$OUT/$arm" --workers 2 \
    ${harness:+--harness "$harness"} < /dev/null
}

case "${1:-}" in
  proxy)
    if [ -f "$OUT/proxy.pid" ] && kill "$(cat "$OUT/proxy.pid")" 2>/dev/null; then sleep 2; fi
    for f in "$E26"/runs/dev/proxy.pid; do [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null && sleep 2 || true; done
    cd "$E26/agh-src"
    nohup node_modules/.bin/tsx tools/harness2-eval/budget-proxy.ts --config "$T/run-config.deepseek.json" \
      --log "$OUT/usage.jsonl" --port "$PORT" --cap-usd "$CAP_USD" --host 127.0.0.1 > "$OUT/proxy.log" 2>&1 < /dev/null &
    echo $! > "$OUT/proxy.pid"; sleep 4; sed 's#https://[^ ]*#<upstream>#' "$OUT/proxy.log" ;;
  lists)
    [ ! -e "$FROZEN/lists-26-B.json" ] || { echo "$FROZEN/lists-26-B.json exists" >&2; exit 2; }
    python3 -I - "$FROZEN/lists-26.json" "$FROZEN/lists-26-B.json" <<'PY'
import hashlib, json, sys
src, dst = sys.argv[1], sys.argv[2]
raw = open(src, "rb").read()
want = open(src + ".sha256").read().split()[0]
assert hashlib.sha256(raw).hexdigest() == want, "lists-26.json changed since it was frozen"
L = json.loads(raw)
out = {"derived_from": "lists-26.json", "derived_from_sha256": want, "acceptance_roles": L["acceptance_roles"]}
for role in ("algo", "developer", "ops", "pm", "qa"):
    out[f"acceptance-{role}"] = [t for t in L["acceptance"] if L["acceptance_roles"][t] == role]
# The A rerun: the first acceptance task of each role, in the acceptance order.
out["a-rerun"] = [out[f"acceptance-{r}"][0] for r in ("algo", "developer", "ops", "pm", "qa")]
open(dst, "w").write(json.dumps(out, indent=2) + "\n")
PY
    shasum -a 256 "$FROZEN/lists-26-B.json" | awk '{print $1}' > "$FROZEN/lists-26-B.json.sha256"
    chmod a-w "$FROZEN/lists-26-B.json" "$FROZEN/lists-26-B.json.sha256"
    cat "$FROZEN/lists-26-B.json.sha256" ;;
  b)
    for role in $ROLES; do
      h="$FROZEN/B/$role"; [ -d "$h" ] || h=""
      echo "== B $role ${h:-(B = A: base)}"
      # exit 2 = some task unscored: record it and go on to the next role (unscored is reported, never 0).
      accept_run acc-B "B-$role" "acceptance-$role" "$h" || echo "!! B $role: accept exit $?"
    done ;;
  a) accept_run acc-A "A-rerun" a-rerun ;;
  brep)
    shift
    for role in "$@"; do
      accept_run acc-Brep "Brep-$role" "acceptance-$role" "$FROZEN/B/$role" || echo "!! Brep $role: accept exit $?"
    done ;;
  evalplus)
    # accept.sh evalplus ROLE [N] [ONLY [OUT-SUFFIX]]: ONLY = comma task ids (infra rerun / regression recheck).
    role=${2:?role}; h="$FROZEN/B/$role"
    [ -d "$h" ] || { echo "$role has B = A: the frozen arm is not run for it" >&2; exit 2; }
    gateway_up
    set -a; . "$HOME/.config/rsi-eval/env"; set +a
    "$E26/harness2/.venv/bin/python" -I "$T/evalplus_off.py" --config "$T/run-config.deepseek.json" \
      --data "$HOME/rsi-eval-data/evalplus/HumanEvalPlus-v0.1.10.jsonl.gz" --split "$T/evalplus/split.json" \
      --agh-dist "$E26/harness2/dependencies/agh/dist" --harness "$h" \
      --proxy "http://host.docker.internal:$PORT/run/acc-ep-$role" --out "$OUT/evalplus-$role${5:+-$5}" \
      --workers 2 ${3:+--first $3} ${4:+--only $4} < /dev/null ;;
  homecheck)
    cd "$E26/harness2"; set --
    for role in $ROLES; do h="$FROZEN/B/$role"; [ -d "$h" ] || h=base
      for d in "$ROLLOUTS"/wb-code-ag-B-"$role"__* "$ROLLOUTS"/wb-code-ag-Brep-"$role"__*; do
        [ -d "$d" ] && set -- "$@" --trials "$d" --harness "$h"; done; done
    for d in "$ROLLOUTS"/wb-code-ag-A-rerun__*; do set -- "$@" --trials "$d" --harness base; done
    .venv/bin/python -I "$T/home_check.py" "$@" --out "$OUT/home-check.json" ;;
  ledger)
    set --; for d in "$ROLLOUTS"/wb-code-ag-B-*; do set -- "$@" --trials "$d"; done
    python3 -I "$T/ledger_check.py" --usage "$OUT/usage.jsonl" --run-id acc-B "$@" --out "$OUT/ledger-B.json"
    set --; for d in "$ROLLOUTS"/wb-code-ag-A-rerun__*; do set -- "$@" --trials "$d"; done
    python3 -I "$T/ledger_check.py" --usage "$OUT/usage.jsonl" --run-id acc-A "$@" --out "$OUT/ledger-A.json"
    set --; for d in "$ROLLOUTS"/wb-code-ag-Brep-*; do [ -d "$d" ] && set -- "$@" --trials "$d"; done
    python3 -I "$T/ledger_check.py" --usage "$OUT/usage.jsonl" --run-id acc-Brep "$@" --out "$OUT/ledger-Brep.json" ;;
  spend)
    cd "$E26/agh-src" && node_modules/.bin/tsx -e "
      import { readFileSync } from 'node:fs'
      import { summarizeUsage } from './tools/rsi-eval/usage-proxy.ts'
      const cfg = JSON.parse(readFileSync('$T/run-config.deepseek.json', 'utf8'))
      const rows = readFileSync('$OUT/usage.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      let total = 0
      for (const [id, u] of summarizeUsage(rows, cfg.prices)) { total += u.costUsd; console.log(id, JSON.stringify(u)) }
      console.log('total', total.toFixed(4))" ;;
  *) echo "usage: accept.sh proxy|lists|b|a|brep ROLE...|evalplus ROLE [N]|homecheck|ledger|spend" >&2; exit 2 ;;
esac
