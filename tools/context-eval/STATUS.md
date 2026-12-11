# STATUS — context-eval (items 02 and 03), 2026-12-11 17:57 (handover to Codex)

Arms: a = develop 94e65de5c (CLI); b = tester 1a81884116 as shipped (CLI, pipeline = legacy); bp = 1a81884116 in-process
`HostedSessions` with pins layered/typed/structured-sync/scoped-v1 (NOT reachable by users at 1a81884116); bh = same
in-process path without pins (control for bp). Do not switch arms for this report; a rerun on the fixed build
`~/rsi-eval-runs/acc-1211/arm-bfix` (51d8a9dc6c, preset field `contextPipeline`) is pending and must be a separate run.

mbp data dir: `W=~/rsi-eval-runs/acc-1211/context-eval` (kit copy in `$W/kit`, also in `arm-a`/`arm-b` `tools/context-eval`;
all three identical to this worktree, md5-checked 17:40). BFCL backend container `ctxeval-bfcl-backend` (127.0.0.1:4818).

## 1. Running on mbp now (leave alone; it ends by itself)

| PID | Script | Output | State |
| --- | --- | --- | --- |
| 90622 | `kit/run-all.sh s1 s2 s3 s4 s5` (started by the previous agent) | `$W/out/main`, log `$W/out/run-all.log`, budget `$W/out/budget-02` (ports 4810–4813) | in stage s5 (single-turn items 30..79). At 17:55: arm b slice 50..59. Still to run inside it: bp 50..59; a/b/bp/bh 60..69; a/b/bp 70..79. Each slice passes the load (<22) and disk gates of `run-arm.sh`. Ends with `run-all finished` in the log. |

Stopped / finished:
- `kit/run-all.sh multi-nohot` with `CTX_MULTI_ARMS=bh` (PID 50312, output `$W/out/main-multi`): finished 17:48 after
  `main-multi/STOP` was created; it ran bh items 0..3 (multi_turn_base_0, miss_param_0, base_20, miss_param_20). Not
  yet merged into `out/main`.
- `$W/after-main.sh` (PID 56123, started by me) was stopped 17:56 before it launched anything (owner: no new batches).
  It would have run bh multi items 4..7 and the `redo` stage — those are now in section 3.

## 2. Finished, numbers so far (from `$W/out/main/summary.json` / `tables.md` of 17:28, before s5 parallel/irrelevance)

Item 03 — 12 trajectories, all 4 arms complete (final; `out/main/trajectories-checked.json`):
- pass: a 10/12, b 11/12, bp 11/12, bh 10/12. Stale value used: 0 on all arms. Silent after failed reread: 0.
- one-time evidence lost: a N1,N3; b N3; bp N4 (no reply: turn ended TOOL_RESULT_BUDGET, evidence still in request); bh N1,N2.
- bp: 0 compactions, 41/72 turns ended `budget`, pressure turns answered 8/48 (others 48/48).
- legacy compactions are almost all `mode: elided` fallback (a 20/21, b 26/26, bh 16/16).
- cost/trajectory: a 0.0629, b 0.0763, bp 0.0469, bh 0.0573 USD; bp vs a −25.4% [−0.0230,−0.0080]; bp vs bh −18.1%;
  prompt tokens bp vs bh +4.4% (n.s.) — do not credit as gain (bp did less work).
- Draft report with findings + file:line evidence: `reports/acceptance-03.DRAFT.md` (placeholders `{{...}}` for
  BFCL multi-turn table, generated tables and cost section).

Item 02 — BFCL (partial at 17:28): simple_python a 14/17, b 17/19, bp 17/20, bh 10/10; multiple a 12/19, b 8/20,
bp 5/11 (scoring ran before its slice finished), bh 4/10; multi-turn 8 items: a 4/8, b 4/8, bp 6/8 (bh 4 run, unscored).
Combined b vs a −6.8pp [−20.5, +6.8] 证据不足; bp vs a 0 [−14.3, +14.3] 证据不足. Input tokens b vs a +15.2% (up),
bp vs b −28.7%. Hot cache: all hot runs so far cached ≥1024 (a 3, b 4, bp 4, bh 2 of 10). bp keeps one stable
system+tools prefix across all runs (a/b: one per item, the deferred-tool catalog sits in system text).
parallel/irrelevance were running in s5 at handover.

## 3. Remaining, in order (on mbp; spends money only where marked)

```sh
W=~/rsi-eval-runs/acc-1211/context-eval; export CTX_ROOT=~/rsi-eval-runs/acc-1211 CTX_W=$W
# 0) wait for PID 90622 to end:  until ! ps -p 90622 >/dev/null; do sleep 120; done
# 1) bh multi-turn items 4..7 (SPENDS, budget-02, ~0.25 USD)
M=multi_turn_base_0,multi_turn_miss_param_0,multi_turn_base_20,multi_turn_miss_param_20,multi_turn_miss_func_0,multi_turn_miss_func_20,multi_turn_long_context_0,multi_turn_long_context_20
CTX_OUT=$W/out/main-multi2 CTX_ARMS=bh CTX_BUDGET_DIR=$W/out/budget-02 CTX_BUDGET=4 CTX_FROM=4 CTX_TOTAL=8 CTX_STEP=2 CTX_PORT_SHIFT=10 \
  $W/kit/run-interleaved.sh --suite bfcl --items $M --no-hot
# 2) merge bh multi-turn runs into main (no money)
for d in main-multi main-multi2; do mv $W/out/$d/bh/runs/bh-multi_turn_* $W/out/main/bh/runs/; mv $W/out/$d/bh/requests/bh-multi_turn_* $W/out/main/bh/requests/; done
# 3) infra reruns, once (SPENDS, small): a-simple_python_14, b-simple_python_14, a-multiple_0, a-hot-multiple_0 (stub offered 0 tools,
#    before the format fix), a-simple_python_3, a-simple_python_9 (http 599), plus any new UNSCORED in run-all.log
$W/kit/run-all.sh redo
# 4) scoring and report data (no money)
$W/kit/scripts/score-bfcl.sh $W/out/main a b bp bh
python3 -I $W/kit/scripts/layers.py --out $W/out/main --arms a,b,bp,bh
python3 -I $W/kit/scripts/check-trajectories.py --manifest $W/kit/manifests/trajectories-12.json --out $W/out/main --arms a,b,bp,bh --write $W/out/main/trajectories-checked.json
(cd $CTX_ROOT/arm-b && mise exec -- node tools/toolchain/run.mjs exec tsx tools/context-eval/report.ts --out $W/out/main --arms a,b,bp,bh \
  --budget-02 $W/out/budget-02 --budget-03 $W/out/budget-03 --write $W/out/main/summary.json --tables $W/out/main/tables.md)
python3 -I $W/kit/scripts/split-summary.py $W/out/main/summary.json $W/out/main/tables.md $W/out/main/trajectories-checked.json <dir>
#    -> summary-02.json, summary-03.json, tables-02.md, tables-03.md; copy the two summaries into reports/
# 5) write reports/acceptance-02.md (from scratch, same sections as the 03 draft) and finish reports/acceptance-03.md from the draft.
# 6) delete per-arm AGH homes/templates no longer needed: $W/out/main-multi*/<arm>/home.template (keep runs/requests).
```

## 4. Budget (proxy usage files, 17:56)

| Item | Spent | Left of 4 USD |
| --- | --- | --- |
| 02 (`out/budget-02`, all BFCL runs) | 2.55 | ~1.45 (remaining s5 slices + bh multi 4..7 + redo est. ~0.8) |
| 03 (`out/budget-03`, trajectories + 4 smoke multi runs) | 3.31 | 0.69 (nothing left to run on it) |

## 5. Known kit issues

- report.ts control-arm change (bh pairs `bp-vs-bh`, `bh-vs-b`): **done** — present in the synced report.ts and in the 17:28 tables.
- report.ts cache table: for 2 bp hot runs (simple_python_10, multiple_10) `result.json` usage misses the last request, so
  "与产品账本一致" shows 否; proxy usage and product ledger agree (3 requests, 27,968 / 23,808). Kit-side, not a product bug.
- `providerVsProductLedger` reports 1 mismatch (a-R2: provider 17 rows vs ledger 15); not investigated.
- Product findings already evidenced (see draft §5): pins unreachable; typed result budget ends turns before compaction
  (`packages/core/src/execution/turn/tool-result-records.ts:207`, `inference.ts:1282-1293`); legacy elided compaction loses
  one-time evidence (P0, A and B); `agh -p` prints compaction text instead of the reply (`packages/cli/src/modes/result-line.ts:110-112`,
  A `:42-44`; `compaction-commit.ts:169-176`); MCP schemas with `format` other than uri/date-time drop the whole tool
  (`packages/base/src/mcp-json-schema.ts:71-72`, A and B).
- `$W/poll.sh` uses `pgrep -f`; do not reuse it (pattern-based).
