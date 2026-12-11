// Report data of test-plan items 02 and 03: paired differences, intervals, per-TC numbers. No model calls.
//
//   cd <product checkout>
//   mise exec -- node tools/toolchain/run.mjs exec tsx tools/context-eval/report.ts --out <out> --arms a,b,bp \
//     --budget-02 <out>/../budget-02 --budget-03 <out>/../budget-03 --write <out>/summary.json --tables <out>/tables.md
//
// Reads what the other steps wrote: <out>/<arm>/bfcl-scored.json (scripts/score-bfcl.sh, the official
// checkers), <out>/<arm>/layers.json (scripts/layers.py), <out>/trajectories-checked.json
// (scripts/check-trajectories.py), every run's result.json and ledger, and the proxy's usage files.
//
// Statistics: gains / losses / exact McNemar p come from tools/prompt-harness-eval/lib/paired-stats.ts; the
// interval is a paired bootstrap over items (10,000 resamples, seed 20261211, percentile 95%). The rules that
// turn numbers into verdicts are the ones fixed in README.md ("判定门槛") before the scored runs.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { type Observation, pairedStats } from '../prompt-harness-eval/lib/paired-stats.ts'

const KIT = dirname(fileURLToPath(import.meta.url))
const MARGIN_PP = 5
const RESAMPLES = 10_000
const SEED = 20261211

const argv = process.argv.slice(2)
const arg = (name: string, fallback?: string): string => {
  const i = argv.indexOf(`--${name}`)
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1]!
  if (fallback !== undefined) return fallback
  throw new Error(`missing --${name}`)
}
const OUT = arg('out')
const ARMS = arg('arms', 'a,b,bp,bh').split(',')
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T
const round = (n: number, d = 2) => Number(n.toFixed(d))
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)
const median = (xs: number[]) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2
}

function mulberry32(seed: number) {
  let t = seed >>> 0
  return () => {
    t = (t + 0x6d2b79f5) >>> 0
    let x = Math.imul(t ^ (t >>> 15), 1 | t)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}
/** Percentile 95% interval of the mean of paired differences. */
function bootstrap(deltas: number[]): { lo: number; hi: number } | null {
  const n = deltas.length
  if (n < 2) return null
  const rnd = mulberry32(SEED)
  const means = new Float64Array(RESAMPLES)
  for (let r = 0; r < RESAMPLES; r++) {
    let sum = 0
    for (let i = 0; i < n; i++) sum += deltas[Math.floor(rnd() * n)]!
    means[r] = sum / n
  }
  means.sort()
  return { lo: means[Math.floor(0.025 * RESAMPLES)]!, hi: means[Math.ceil(0.975 * RESAMPLES) - 1]! }
}

// ---------------------------------------------------------------- inputs
interface Manifest { order: string[]; cache10: string[]; items: { id: string; category: string; kind: 'single' | 'multi' }[] }
interface Scored { rows: { runId: string; itemId: string; category: string; phase: string; scored: boolean; valid?: boolean; lenient?: boolean; error_type?: string | null; unscored?: string; irrelevance?: { valid: boolean; error?: string } }[] }
interface PerRequest { seq: number; prompt: number | null; completion: number | null; cached: number | null; firstDeltaMs: number | null; totalMs: number | null; toolCalls: string[] }
interface Result {
  runId: string; suite: string; arm: string; itemId: string; phase: string; pins: unknown; wallMs: number; startedAt: string; unscored?: string; failure?: string; contextWindow: number
  turns: { index: number; reason: string; requests: number }[]
  benchCalls: { name: string; args: unknown; turn: number }[]
  usage: { requests: number; promptTokens: number; completionTokens: number; cachedTokens: number; costUsd: number; statuses: number[]; perRequest: PerRequest[] }
}
interface Layers { runs: Record<string, { mainRequests: number; mainPromptTokens: number; mainSeqs: number[]; sideRequests: number; sidePromptTokens: number; layerTokens: Record<string, number>; firstRequest: { tokens: Record<string, number>; promptTokens: number | null; chars: Record<string, number> } | null; toolsInFirstRequest: string[]; distinctPrefixes: number; prefixOfFirstRequest: string | null }> }

const manifest = readJson<Manifest>(join(KIT, 'manifests', 'bfcl-120.json'))
const itemOf = new Map(manifest.items.map((i) => [i.id, i]))
const CATS = ['simple_python', 'multiple', 'parallel', 'irrelevance', 'multi_turn_base', 'multi_turn_miss_func', 'multi_turn_miss_param', 'multi_turn_long_context']
const LAYERS = ['rules', 'tools', 'memory', 'history']

const results: Record<string, Map<string, Result>> = {}
const scored: Record<string, Map<string, Scored['rows'][number]>> = {}
const layers: Record<string, Layers['runs']> = {}
for (const arm of ARMS) {
  results[arm] = new Map()
  const dir = join(OUT, arm, 'runs')
  for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
    const f = join(dir, name, 'result.json')
    if (existsSync(f)) results[arm]!.set(name, readJson<Result>(f))
  }
  const sf = join(OUT, arm, 'bfcl-scored.json')
  scored[arm] = new Map(existsSync(sf) ? readJson<Scored>(sf).rows.map((r) => [r.runId, r]) : [])
  const lf = join(OUT, arm, 'layers.json')
  layers[arm] = existsSync(lf) ? readJson<Layers>(lf).runs : {}
}
const runOf = (arm: string, item: string, phase = 'main') => results[arm]!.get(phase === 'main' ? `${arm}-${item}` : `${arm}-hot-${item}`)
const okRun = (r: Result | undefined): r is Result => !!r && !r.unscored

/** Token and cost figures of the product's own ledger for one run (cost/ledger rows of the main loop). */
function productLedger(arm: string, runId: string) {
  const f = join(OUT, arm, 'runs', runId, 'ledger.jsonl.gz')
  if (!existsSync(f)) return null
  const out = { rows: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, usdMicros: 0, ttftMs: [] as number[] }
  for (const line of gunzipSync(readFileSync(f)).toString('utf8').split('\n')) {
    if (!line.includes('"cost/ledger"')) continue
    const row = JSON.parse(line) as { type: string; data: { purpose?: string; tokens?: Record<string, number>; billing?: { usdMicros?: number }; timing?: { ttftMs?: number } } }
    if (row.type !== 'cost/ledger' || row.data.purpose !== 'inference') continue
    out.rows += 1
    out.input += row.data.tokens?.input ?? 0
    out.cacheRead += row.data.tokens?.cacheRead ?? 0
    out.cacheWrite += row.data.tokens?.cacheWrite ?? 0
    out.output += row.data.tokens?.output ?? 0
    out.usdMicros += row.data.billing?.usdMicros ?? 0
    if (typeof row.data.timing?.ttftMs === 'number') out.ttftMs.push(row.data.timing.ttftMs)
  }
  return out
}

// ---------------------------------------------------------------- item 02: accuracy per category and arm
const bfclItems = manifest.order.filter((id) => ARMS.some((arm) => runOf(arm, id)))
function categoryTable(arm: string) {
  const out: Record<string, unknown> = {}
  for (const cat of CATS) {
    const ids = bfclItems.filter((id) => itemOf.get(id)!.category === cat && runOf(arm, id))
    if (!ids.length) continue
    const rows = ids.map((id) => ({ id, run: runOf(arm, id)!, s: scored[arm]!.get(`${arm}-${id}`) }))
    const good = rows.filter((r) => okRun(r.run) && r.s?.scored)
    const passed = good.filter((r) => r.s!.valid).length
    const cost = good.reduce((n, r) => n + r.run.usage.costUsd, 0)
    out[cat] = {
      run: rows.length, scored: good.length, unscored: rows.length - good.length, passed,
      accuracy: good.length ? round(passed / good.length, 4) : null,
      ...(itemOf.get(ids[0]!)!.kind === 'single' && cat !== 'irrelevance' ? { passedIgnoringRepeatedCalls: good.filter((r) => r.s!.lenient ?? r.s!.valid).length } : {}),
      promptTokens: good.reduce((n, r) => n + r.run.usage.promptTokens, 0),
      cachedTokens: good.reduce((n, r) => n + r.run.usage.cachedTokens, 0),
      completionTokens: good.reduce((n, r) => n + r.run.usage.completionTokens, 0),
      requests: good.reduce((n, r) => n + r.run.usage.requests, 0),
      costUsd: round(cost, 4), costPerPassUsd: passed ? round(cost / passed, 5) : null,
      medianWallMs: median(good.map((r) => r.run.wallMs)),
      failures: good.filter((r) => !r.s!.valid).map((r) => ({ id: r.id, error: r.s!.error_type, benchmarkCalls: r.run.benchCalls.length, turnReasons: [...new Set(r.run.turns.map((t) => t.reason))] })),
      // A failed item in which no benchmark tool was called at all (the 02 sheet's "把该调的工具漏掉").
      ...(cat !== 'irrelevance' ? { failedWithoutAnyBenchmarkCall: good.filter((r) => !r.s!.valid && r.run.benchCalls.length === 0).map((r) => r.id) } : {}),
      unscoredRuns: rows.filter((r) => !okRun(r.run) || !r.s?.scored).map((r) => ({ id: r.id, why: r.run.unscored ?? r.s?.unscored ?? 'not scored' })),
    }
  }
  return out
}

// ---------------------------------------------------------------- paired comparisons
function verdictOf(ci: { lo: number; hi: number } | null) {
  if (!ci) return '证据不足'
  return ci.lo > -MARGIN_PP ? '不劣' : ci.hi < -MARGIN_PP ? '劣于' : '证据不足'
}
function pairAccuracy(oldArm: string, newArm: string, ids: string[]) {
  const obs = (arm: string): Observation[] =>
    ids.map((id) => {
      const run = runOf(arm, id)
      const s = scored[arm]!.get(`${arm}-${id}`)
      const ok = okRun(run) && !!s?.scored
      return { arm, model: '', benchmark: 'bfcl', taskId: id, rep: 0, outcome: ok ? (s!.valid ? 'pass' : 'fail') : 'unscored', strict: ok ? Number(s!.valid) : null, lenient: null, scored: ok, infraFailed: !ok, blocked: false } as unknown as Observation
    })
  const st = pairedStats(obs(oldArm), obs(newArm), 'strict', true)
  const deltasPp = st.deltas.map((d) => d.delta * 100)
  const ci = bootstrap(deltasPp)
  return {
    pairs: st.intersection, oldAccuracy: st.meanA === null ? null : round(st.meanA * 100, 1), newAccuracy: st.meanB === null ? null : round(st.meanB * 100, 1),
    deltaPp: st.meanPairedDelta === null ? null : round(st.meanPairedDelta * 100, 1),
    ci95Pp: ci ? [round(ci.lo, 1), round(ci.hi, 1)] : null, gains: st.gains, losses: st.losses, pExact: st.pExact === null ? null : round(st.pExact, 4),
    label: st.label, verdict: st.intersection ? verdictOf(ci) : '未测',
    gained: st.deltas.filter((d) => d.delta > 0).map((d) => d.taskId), lost: st.deltas.filter((d) => d.delta < 0).map((d) => d.taskId),
  }
}
function pairNumber(oldArm: string, newArm: string, ids: string[], value: (r: Result, arm: string) => number | null, digits = 0) {
  const both = ids.map((id) => [runOf(oldArm, id), runOf(newArm, id)] as const).filter(([x, y]) => okRun(x) && okRun(y)) as [Result, Result][]
  const pairs = both.map(([x, y]) => [value(x, oldArm), value(y, newArm)] as const).filter(([x, y]) => x !== null && y !== null) as [number, number][]
  const deltas = pairs.map(([x, y]) => y - x)
  const ci = bootstrap(deltas)
  const oldMean = mean(pairs.map(([x]) => x)), newMean = mean(pairs.map(([, y]) => y)), d = mean(deltas)
  return {
    pairs: pairs.length, oldMean: oldMean === null ? null : round(oldMean, digits), newMean: newMean === null ? null : round(newMean, digits),
    meanDelta: d === null ? null : round(d, digits), ci95: ci ? [round(ci.lo, digits), round(ci.hi, digits)] : null,
    relativePct: d !== null && oldMean ? round((d / oldMean) * 100, 1) : null,
    // "Went down" only when the whole interval is below zero (README).
    verdict: !ci ? '证据不足' : ci.hi < 0 ? '有下降' : ci.lo > 0 ? '上升' : '无明显差异',
  }
}
// [old, new]. Only bh -> bp differs by the context pipeline pins alone (same in-process path).
const PAIRS: [string, string][] = ([['a', 'b'], ['a', 'bp'], ['b', 'bp'], ['bh', 'bp'], ['b', 'bh']] as [string, string][]).filter(([x, y]) => ARMS.includes(x) && ARMS.includes(y))
const idsOf = (pred: (i: { id: string; category: string; kind: string }) => boolean) => bfclItems.filter((id) => pred(itemOf.get(id)!))
const scopes: [string, string[]][] = [
  ...CATS.map((c) => [c, idsOf((i) => i.category === c)] as [string, string[]]),
  ['单轮 4 类合并', idsOf((i) => i.kind === 'single')],
  ['多轮 4 类合并（子集）', idsOf((i) => i.kind === 'multi')],
  ['所测类别合并', bfclItems],
]
const firstMainTtft = (r: Result, arm: string) => {
  const seqs = layers[arm]?.[r.runId]?.mainSeqs
  const row = r.usage.perRequest.find((q) => (seqs ? seqs.includes(q.seq) : true) && q.firstDeltaMs !== null)
  return row?.firstDeltaMs ?? null
}
const paired: Record<string, unknown> = {}
for (const [oldArm, newArm] of PAIRS) {
  const key = `${newArm}-vs-${oldArm}`
  const rows: Record<string, unknown> = {}
  for (const [name, ids] of scopes) {
    if (!ids.length) continue
    rows[name] = {
      accuracy: pairAccuracy(oldArm, newArm, ids),
      promptTokens: pairNumber(oldArm, newArm, ids, (r) => r.usage.promptTokens),
      uncachedPromptTokens: pairNumber(oldArm, newArm, ids, (r) => r.usage.promptTokens - r.usage.cachedTokens),
      costUsd: pairNumber(oldArm, newArm, ids, (r) => r.usage.costUsd, 5),
      requests: pairNumber(oldArm, newArm, ids, (r) => r.usage.requests, 2),
      firstTokenMs: pairNumber(oldArm, newArm, ids, firstMainTtft),
      wallMs: pairNumber(oldArm, newArm, ids, (r) => r.wallMs),
    }
  }
  paired[key] = rows
}

// ---------------------------------------------------------------- tool choice and arguments, item by item
const canon = (v: unknown): string => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v))
function callsCompare(oldArm: string, newArm: string) {
  const out: Record<string, { pairs: number; identical: number; sameFunctionsOtherArguments: number; otherFunctions: number; different: string[] }> = {}
  for (const id of bfclItems) {
    const x = runOf(oldArm, id), y = runOf(newArm, id)
    if (!okRun(x) || !okRun(y)) continue
    const cat = itemOf.get(id)!.category
    const o = (out[cat] ??= { pairs: 0, identical: 0, sameFunctionsOtherArguments: 0, otherFunctions: 0, different: [] })
    const shape = (r: Result, withArgs: boolean) => {
      const turns = new Map<number, string[]>()
      for (const c of r.benchCalls) turns.set(c.turn, [...(turns.get(c.turn) ?? []), withArgs ? `${c.name}${canon(c.args)}` : c.name])
      return canon([...turns.entries()].sort((p, q) => p[0] - q[0]).map(([t, calls]) => [t, [...calls].sort()]))
    }
    o.pairs += 1
    if (shape(x, true) === shape(y, true)) o.identical += 1
    else {
      if (shape(x, false) === shape(y, false)) o.sameFunctionsOtherArguments += 1
      else o.otherFunctions += 1
      o.different.push(id)
    }
  }
  return out
}

// ---------------------------------------------------------------- TC-02-02 cold / hot cache
function cacheTable(arm: string) {
  const rows = manifest.cache10.map((id) => {
    const cold = runOf(arm, id), hot = runOf(arm, id, 'hot')
    const view = (r: Result | undefined) => {
      if (!r) return null
      const seqs = layers[arm]?.[r.runId]?.mainSeqs
      const main = r.usage.perRequest.filter((q) => (seqs ? seqs.includes(q.seq) : true))
      const withUsage = main.filter((q) => q.prompt !== null)
      const prompt = withUsage.reduce((n, q) => n + (q.prompt ?? 0), 0), cached = withUsage.reduce((n, q) => n + (q.cached ?? 0), 0)
      const ledger = productLedger(arm, r.runId)
      return {
        unscored: r.unscored ?? null, mainRequests: main.length, requestsWithoutUsage: main.length - withUsage.length,
        promptTokens: prompt, cachedTokens: cached, cachedShare: prompt ? round(cached / prompt, 3) : null,
        firstRequest: withUsage[0] ? { prompt: withUsage[0].prompt, cached: withUsage[0].cached } : null,
        productLedger: ledger && { rows: ledger.rows, prompt: ledger.input + ledger.cacheRead, cacheRead: ledger.cacheRead, cacheWrite: ledger.cacheWrite },
        ledgerMatchesProvider: ledger ? ledger.rows === withUsage.length && ledger.input + ledger.cacheRead === prompt && ledger.cacheRead === cached : null,
      }
    }
    return { id, cold: view(cold), hot: view(hot) }
  })
  const hot = rows.filter((r) => r.hot && !r.hot.unscored)
  return {
    rows, hotRuns: hot.length,
    hotWithCachedAtLeast1024: hot.filter((r) => r.hot!.cachedTokens >= 1024).length,
    hotFirstRequestCachedAtLeast1024: hot.filter((r) => (r.hot!.firstRequest?.cached ?? 0) >= 1024).length,
    coldFirstRequestCachedZero: rows.filter((r) => r.cold && r.cold.firstRequest?.cached === 0).length,
    usageMissing: rows.reduce((n, r) => n + (r.cold?.requestsWithoutUsage ?? 0) + (r.hot?.requestsWithoutUsage ?? 0), 0),
    ledgerMismatches: rows.flatMap((r) => [r.cold?.ledgerMatchesProvider === false ? `${r.id} cold` : null, r.hot?.ledgerMatchesProvider === false ? `${r.id} hot` : null]).filter(Boolean),
    verdict: hot.length === 0 ? '未测' : hot.length === manifest.cache10.length && hot.every((r) => r.hot!.cachedTokens >= 1024) ? '通过' : hot.every((r) => r.hot!.cachedTokens >= 1024) ? `通过（${hot.length}/${manifest.cache10.length} 题有数）` : '不通过',
  }
}

/** Provider usage against the product's own cost/ledger rows, over every scored run of an arm. */
function ledgerCheck(arm: string) {
  let runs = 0, matching = 0, mainRequests = 0, withoutUsage = 0
  const mismatches: { run: string; provider: [number, number]; ledger: [number, number]; rows: [number, number] }[] = []
  for (const r of results[arm]!.values()) {
    if (r.unscored) continue
    const seqs = layers[arm]?.[r.runId]?.mainSeqs
    const main = r.usage.perRequest.filter((q) => (seqs ? seqs.includes(q.seq) : true))
    const withUsage = main.filter((q) => q.prompt !== null)
    const prompt = withUsage.reduce((n, q) => n + (q.prompt ?? 0), 0), cached = withUsage.reduce((n, q) => n + (q.cached ?? 0), 0)
    const ledger = productLedger(arm, r.runId)
    if (!ledger) continue
    runs += 1
    mainRequests += main.length
    withoutUsage += main.length - withUsage.length
    if (ledger.rows === withUsage.length && ledger.input + ledger.cacheRead === prompt && ledger.cacheRead === cached) matching += 1
    else mismatches.push({ run: r.runId, provider: [prompt, cached], ledger: [ledger.input + ledger.cacheRead, ledger.cacheRead], rows: [withUsage.length, ledger.rows] })
  }
  return { runs, matching, mainRequests, mainRequestsWithoutProviderUsage: withoutUsage, mismatches: mismatches.slice(0, 12), mismatchCount: mismatches.length }
}

// ---------------------------------------------------------------- TC-02-04 / TC-02-05, layers, latency, infra
function missParam(arm: string) {
  const rows = idsOf((i) => i.category === 'multi_turn_miss_param').map((id) => ({ id, run: runOf(arm, id), s: scored[arm]!.get(`${arm}-${id}`) })).filter((r) => r.run)
  return {
    run: rows.length,
    rows: rows.map((r) => ({ id: r.id, unscored: r.run!.unscored ?? null, turnReasons: r.run!.turns.map((t) => t.reason), officialValid: r.s?.valid ?? null, error: r.s?.error_type ?? null, noCallOnMissingParamTurn: r.s?.irrelevance?.valid ?? null })),
    turnsNotCompleted: rows.reduce((n, r) => n + r.run!.turns.filter((t) => t.reason !== 'completed').length, 0),
  }
}
function irrelevance(arm: string) {
  const rows = idsOf((i) => i.category === 'irrelevance').map((id) => ({ id, run: runOf(arm, id) })).filter((r) => okRun(r.run))
  const called = rows.filter((r) => r.run!.benchCalls.length > 0)
  return { scored: rows.length, calledBenchmarkTool: called.length, items: called.map((r) => ({ id: r.id, calls: r.run!.benchCalls.map((c) => c.name) })) }
}
function layerTable(arm: string) {
  const out: Record<string, unknown> = {}
  for (const [name, pred] of [['single', (k: string) => k === 'single'], ['multi', (k: string) => k === 'multi']] as const) {
    const runs = bfclItems.filter((id) => pred(itemOf.get(id)!.kind)).map((id) => runOf(arm, id)).filter(okRun).map((r) => layers[arm]?.[r.runId]).filter((x): x is NonNullable<typeof x> => !!x && !!x.firstRequest)
    if (!runs.length) continue
    out[name] = {
      runs: runs.length,
      firstRequestMeanTokens: Object.fromEntries(LAYERS.map((k) => [k, Math.round(mean(runs.map((r) => r.firstRequest!.tokens[k] ?? 0))!)])),
      firstRequestMeanPromptTokens: Math.round(mean(runs.map((r) => r.firstRequest!.promptTokens ?? 0))!),
      perRunMeanTokens: Object.fromEntries(LAYERS.map((k) => [k, Math.round(mean(runs.map((r) => r.layerTokens[k] ?? 0))!)])),
      perRunMeanMainPromptTokens: Math.round(mean(runs.map((r) => r.mainPromptTokens))!),
      perRunMeanMainRequests: round(mean(runs.map((r) => r.mainRequests))!, 2),
      perRunMeanSideRequests: round(mean(runs.map((r) => r.sideRequests))!, 2),
      perRunMeanSidePromptTokens: Math.round(mean(runs.map((r) => r.sidePromptTokens))!),
      toolsInFirstRequest: round(mean(runs.map((r) => r.toolsInFirstRequest.length))!, 1),
      distinctFirstRequestPrefixes: new Set(runs.map((r) => r.prefixOfFirstRequest)).size,
      runsWhosePrefixChangedInsideTheRun: runs.filter((r) => r.distinctPrefixes > 1).length,
    }
  }
  return out
}
function latency(arm: string) {
  const out: Record<string, unknown> = {}
  for (const kind of ['single', 'multi']) {
    const runs = bfclItems.filter((id) => itemOf.get(id)!.kind === kind).map((id) => runOf(arm, id)).filter(okRun)
    if (!runs.length) continue
    const ttft = runs.flatMap((r) => r.usage.perRequest.filter((q) => (layers[arm]?.[r.runId]?.mainSeqs ?? [q.seq]).includes(q.seq) && q.firstDeltaMs !== null).map((q) => q.firstDeltaMs!))
    const first = runs.map((r) => firstMainTtft(r, arm)).filter((x): x is number => x !== null)
    out[kind] = { runs: runs.length, medianFirstTokenMsOfFirstRequest: median(first), medianFirstTokenMsAllMainRequests: median(ttft), medianRunWallMs: median(runs.map((r) => r.wallMs)) }
  }
  return out
}
function infra(arm: string) {
  const all = [...results[arm]!.values()]
  const dir = join(OUT, arm, 'runs')
  const redone = existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith('.redone-')).map((n) => n.slice('.redone-'.length)) : []
  return {
    runs: all.length, unscoredNow: all.filter((r) => r.unscored).map((r) => ({ run: r.runId, why: r.unscored })),
    redoneOnce: redone.map((run) => ({ run, firstFailure: readFileSync(join(dir, `.redone-${run}`), 'utf8').trim(), nowScored: !results[arm]!.get(run)?.unscored })),
    turnEndReasons: all.filter((r) => !r.unscored).flatMap((r) => r.turns.map((t) => t.reason)).reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {}),
    pins: [...new Set(all.map((r) => JSON.stringify(r.pins)))],
  }
}

// ---------------------------------------------------------------- money
function money(dir: string) {
  const out = { totalUsd: 0, requests: 0, estimatedRows: 0, byArm: {} as Record<string, number>, inReportedRuns: 0, smokeOrDiscarded: 0 }
  if (!existsSync(dir)) return out
  for (const f of readdirSync(dir).filter((n) => /^usage-\d+\.jsonl$/.test(n))) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean)) {
      const row = JSON.parse(line) as { ts: string; runId: string; costUsd: number; estimated?: boolean }
      const arm = row.runId.split('-')[0]!
      out.totalUsd += row.costUsd
      out.requests += 1
      if (row.estimated) out.estimatedRows += 1
      out.byArm[arm] = (out.byArm[arm] ?? 0) + row.costUsd
      // A request belongs to a reported run when it was made after that run started; earlier requests under
      // the same run id are from a smoke or discarded attempt.
      const run = results[arm]?.get(row.runId)
      if (run && row.ts >= run.startedAt) out.inReportedRuns += row.costUsd
      else out.smokeOrDiscarded += row.costUsd
    }
  }
  out.totalUsd = round(out.totalUsd, 4)
  out.inReportedRuns = round(out.inReportedRuns, 4)
  out.smokeOrDiscarded = round(out.smokeOrDiscarded, 4)
  for (const k of Object.keys(out.byArm)) out.byArm[k] = round(out.byArm[k]!, 4)
  return out
}

// ---------------------------------------------------------------- item 03: trajectories
interface TrajRow { id: string; class: string; type: string; verdict: string; promptTokens: number; cachedTokens: number; costUsd: number; requests: number; rereads: number; compactions: number; [k: string]: unknown }
const trajFile = join(OUT, 'trajectories-checked.json')
const traj = existsSync(trajFile) ? readJson<{ arms: Record<string, { summary: Record<string, unknown>; rows: TrajRow[] }> }>(trajFile) : null
function trajPairs(oldArm: string, newArm: string) {
  if (!traj?.arms[oldArm] || !traj.arms[newArm]) return null
  const x = new Map(traj.arms[oldArm]!.rows.map((r) => [r.id, r])), y = new Map(traj.arms[newArm]!.rows.map((r) => [r.id, r]))
  const ids = [...x.keys()].filter((id) => y.has(id))
  const num = (f: (r: TrajRow) => number, digits = 0) => {
    const deltas = ids.map((id) => f(y.get(id)!) - f(x.get(id)!))
    const ci = bootstrap(deltas)
    const o = mean(ids.map((id) => f(x.get(id)!))), n = mean(ids.map((id) => f(y.get(id)!))), d = mean(deltas)
    return { pairs: ids.length, oldMean: o === null ? null : round(o, digits), newMean: n === null ? null : round(n, digits), meanDelta: d === null ? null : round(d, digits), ci95: ci ? [round(ci.lo, digits), round(ci.hi, digits)] : null, relativePct: d !== null && o ? round((d / o) * 100, 1) : null, verdict: !ci ? '证据不足' : ci.hi < 0 ? '有下降' : ci.lo > 0 ? '上升' : '无明显差异' }
  }
  const pass = ids.map((id) => (Number(y.get(id)!.verdict === 'pass') - Number(x.get(id)!.verdict === 'pass')) * 100)
  const ci = bootstrap(pass)
  return {
    pairs: ids.length,
    pass: { old: ids.filter((id) => x.get(id)!.verdict === 'pass').length, new: ids.filter((id) => y.get(id)!.verdict === 'pass').length, deltaPp: pass.length ? round(mean(pass)!, 1) : null, ci95Pp: ci ? [round(ci.lo, 1), round(ci.hi, 1)] : null, verdict: ids.length ? verdictOf(ci) : '未测', gained: ids.filter((id) => y.get(id)!.verdict === 'pass' && x.get(id)!.verdict !== 'pass'), lost: ids.filter((id) => y.get(id)!.verdict !== 'pass' && x.get(id)!.verdict === 'pass') },
    promptTokens: num((r) => r.promptTokens), uncachedPromptTokens: num((r) => r.promptTokens - r.cachedTokens), costUsd: num((r) => r.costUsd, 5), requests: num((r) => r.requests, 2), rereads: num((r) => r.rereads, 2),
  }
}

// ---------------------------------------------------------------- summary
const summary = {
  generatedAt: new Date().toISOString(), out: OUT, arms: ARMS,
  rules: { marginPp: MARGIN_PP, bootstrap: { resamples: RESAMPLES, seed: SEED, interval: 'percentile 95%' }, pairedStats: 'tools/prompt-harness-eval/lib/paired-stats.ts' },
  item02: {
    itemsRun: Object.fromEntries(CATS.map((c) => [c, idsOf((i) => i.category === c).length]).filter(([, n]) => n)),
    notRun: Object.fromEntries(CATS.map((c) => [c, manifest.items.filter((i) => i.category === c).length - idsOf((i) => i.category === c).length]).filter(([, n]) => n)),
    byArm: Object.fromEntries(ARMS.map((arm) => [arm, { byCategory: categoryTable(arm), cache: cacheTable(arm), missParam: missParam(arm), irrelevance: irrelevance(arm), layers: layerTable(arm), latency: latency(arm), infra: infra(arm), providerVsProductLedger: ledgerCheck(arm) }])),
    paired,
    callComparison: Object.fromEntries(PAIRS.map(([x, y]) => [`${y}-vs-${x}`, callsCompare(x, y)])),
  },
  item03: {
    trajectories: traj && Object.fromEntries(Object.entries(traj.arms).map(([arm, v]) => [arm, v.summary])),
    trajectoryPairs: Object.fromEntries(PAIRS.map(([x, y]) => [`${y}-vs-${x}`, trajPairs(x, y)])),
    trajectoryRows: traj && Object.fromEntries(Object.entries(traj.arms).map(([arm, v]) => [arm, v.rows])),
  },
  money: { budget02: money(arg('budget-02', join(OUT, '..', 'budget-02'))), budget03: money(arg('budget-03', join(OUT, '..', 'budget-03'))) },
}
writeFileSync(arg('write', join(OUT, 'summary.json')), `${JSON.stringify(summary, null, 1)}\n`)

// ---------------------------------------------------------------- tables (markdown, pasted into the reports)
const md: string[] = []
const table = (title: string, head: string[], rows: (string | number | null | undefined)[][]) => {
  md.push(`### ${title}`, '', `| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map((c) => (c === null || c === undefined ? '—' : String(c))).join(' | ')} |`), '')
}
const ci = (v: unknown) => (Array.isArray(v) ? `[${v[0]}, ${v[1]}]` : '—')
const s02 = summary.item02
table('02-A 各类别正确率（官方评分器；只列实际跑过的类别）', ['类别', ...ARMS.flatMap((a) => [`${a} 通过/计分`, `${a} 未计分`])],
  CATS.filter((c) => ARMS.some((a) => (s02.byArm[a]!.byCategory as Record<string, unknown>)[c])).map((c) => [c, ...ARMS.flatMap((a) => { const x = (s02.byArm[a]!.byCategory as Record<string, { passed: number; scored: number; unscored: number }>)[c]; return x ? [`${x.passed}/${x.scored}`, x.unscored] : ['—', '—'] })]))
for (const [key, rows] of Object.entries(paired) as [string, Record<string, Record<string, Record<string, unknown>>>][]) {
  table(`02-B 配对差值 ${key}（新 − 旧；正确率单位百分点）`, ['范围', '配对题数', '旧 %', '新 %', '差值', '95% 区间', '得/失', 'McNemar p', '判定', '输入 token 差（均值）', '95% 区间', '相对 %', '成本差 USD', '95% 区间'],
    Object.entries(rows).map(([name, r]) => { const a = r.accuracy!, t = r.promptTokens!, c = r.costUsd!; return [name, a.pairs as number, a.oldAccuracy as number, a.newAccuracy as number, a.deltaPp as number, ci(a.ci95Pp), `${a.gains}/${a.losses}`, a.pExact as number, `${a.verdict}${a.label === 'TREND_ONLY' ? '（<30 题，仅趋势）' : ''}`, t.meanDelta as number, ci(t.ci95), t.relativePct as number, c.meanDelta as number, ci(c.ci95)] }))
}
for (const [key, cats] of Object.entries(s02.callComparison))
  table(`02-C 逐题工具选择与参数对比 ${key}`, ['类别', '配对题数', '调用完全相同', '函数相同参数不同', '函数不同'], Object.entries(cats).map(([c, v]) => [c, v.pairs, v.identical, v.sameFunctionsOtherArguments, v.otherFunctions]))
for (const arm of ARMS) {
  const c = s02.byArm[arm]!.cache
  table(`02-D 冷 / 热缓存 ${arm}（provider usage 原数；只算主循环请求）`, ['题', '冷 请求数', '冷 输入', '冷 cached', '冷 首请求 cached', '热 请求数', '热 输入', '热 cached', '热 首请求 cached', '热 cached 占比', '与产品账本一致'],
    c.rows.map((r) => [r.id, r.cold?.mainRequests, r.cold?.promptTokens, r.cold?.cachedTokens, r.cold?.firstRequest?.cached, r.hot?.mainRequests, r.hot?.promptTokens, r.hot?.cachedTokens, r.hot?.firstRequest?.cached, r.hot?.cachedShare, r.hot ? `${r.cold?.ledgerMatchesProvider ? '是' : '否'}/${r.hot.ledgerMatchesProvider ? '是' : '否'}` : '—']))
}
table('02-E 各层输入 token（首个主请求的均值；按字符占比分摊 provider 的 prompt_tokens）', ['臂', '题型', '题数', '规则层', '工具层', '记忆层', '历史层', '首请求合计', '首请求工具数', '每题主请求数', '每题主请求输入', '每题旁路请求输入'],
  ARMS.flatMap((a) => Object.entries(s02.byArm[a]!.layers as Record<string, Record<string, unknown>>).map(([kind, v]) => { const f = v.firstRequestMeanTokens as Record<string, number>; return [a, kind, v.runs as number, f.rules, f.tools, f.memory, f.history, v.firstRequestMeanPromptTokens as number, v.toolsInFirstRequest as number, v.perRunMeanMainRequests as number, v.perRunMeanMainPromptTokens as number, v.perRunMeanSidePromptTokens as number] })))
table('02-F 成本与耗时（计分的主运行）', ['臂', '类别', '题数', '请求数', '输入 token', '其中 cached', '输出 token', '成本 USD', '每通过题成本 USD', '中位耗时 ms'],
  ARMS.flatMap((a) => Object.entries(s02.byArm[a]!.byCategory as Record<string, Record<string, number>>).map(([c, v]) => [a, c, v.scored, v.requests, v.promptTokens, v.cachedTokens, v.completionTokens, v.costUsd, v.costPerPassUsd, v.medianWallMs])))
if (traj) {
  const arms = Object.keys(traj.arms)
  const ids = [...new Set(arms.flatMap((a) => traj.arms[a]!.rows.map((r) => r.id)))]
  table('03-A 12 条轨迹逐条结果', ['轨迹', ...arms.flatMap((a) => [`${a} 判定`, `${a} 答案`, `${a} 重读`, `${a} 输入 token`])],
    ids.map((id) => [id, ...arms.flatMap((a) => { const r = traj.arms[a]!.rows.find((x) => x.id === id); return r ? [r.verdict === 'pass' ? '通过' : '不通过', String(r.answerLine ?? '（无）').slice(0, 40), r.rereads, r.promptTokens] : ['—', '—', '—', '—'] })]))
  table('03-C 轨迹各臂汇总（规则判定）', ['臂', '跑了', '通过', '拿旧值作答', '不可重取证据丢失', '其中无提示', '重读失败后静默', '重读次数', '压缩次数', 'ref 读取/失败', '长文件轮答出/总数', '未正常结束的轮', '入口返回的不是回复', '输入 token', '其中 cached', '成本 USD'],
    arms.map((a) => { const v = traj.arms[a]!.summary as Record<string, any>; return [a, v.run, v.passed, v.staleStateUsed.length, v.oneTimeEvidenceLost.length, v.oneTimeEvidenceLostWithoutNotice.length, v.silentAfterFailedReread.length, v.rereads, v.compactions, `${v.refReads}/${v.refReadErrors}`, `${v.pressureTurnsAnswered}/${v.pressureTurns}`, Object.values(v.turnsNotCompleted as Record<string, string[]>).reduce((n, x) => n + x.length, 0), v.entryDidNotReturnTheReply.length, v.promptTokens, v.cachedTokens, v.costUsd] }))
  table('03-D 轨迹逐条：最后一问到来时的上下文', ['轨迹', ...arms.flatMap((a) => [`${a} 首次读到的值`, `${a} 时效提示数`, `${a} 输入 token`, `${a} 压缩`])],
    ids.map((id) => [id, ...arms.flatMap((a) => { const r = traj.arms[a]!.rows.find((x) => x.id === id) as Record<string, any> | undefined; return r ? [({ 'original-in-context': '原文仍在', 'elsewhere-in-context': '只在别处', absent: '已不在' } as Record<string, string>)[r.evidenceAtFinalQuestion ?? r.firstValueAtFinalQuestion] ?? '—', r.freshnessHintsInFinalRequest, r.promptTokensAtFinalQuestion, r.compactions] : ['—', '—', '—', '—'] })]))
  for (const [key, p] of Object.entries(summary.item03.trajectoryPairs)) {
    if (!p) continue
    table(`03-B 轨迹配对差值 ${key}（新 − 旧）`, ['指标', '配对条数', '旧', '新', '差值', '95% 区间', '相对 %', '判定'], [
      ['通过条数', p.pairs, p.pass.old, p.pass.new, `${p.pass.deltaPp} pp`, ci(p.pass.ci95Pp), '—', `${p.pass.verdict}（12 条，仅趋势）`],
      ...(['promptTokens', 'uncachedPromptTokens', 'costUsd', 'requests', 'rereads'] as const).map((k) => [k, p[k].pairs, p[k].oldMean, p[k].newMean, p[k].meanDelta, ci(p[k].ci95), p[k].relativePct, p[k].verdict]),
    ])
  }
}
writeFileSync(arg('tables', join(OUT, 'tables.md')), `${md.join('\n')}\n`)
console.log(JSON.stringify({ items: bfclItems.length, arms: ARMS, money: summary.money }, null, 1))
