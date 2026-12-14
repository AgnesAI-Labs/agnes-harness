/**
 * Compares two run outputs of run.ts (arm A and arm B) and prints every acceptance row with its verdict.
 *
 *   node --import tsx tools/retrieval-eval/compare.ts --a <A out> --b <B out> [--baseline <dir>] [--out <file>]
 *
 * SciFact: paired by arm name and query, 10,000-sample bootstrap with a fixed seed, 95% interval.
 * Chinese set and lifecycle cases: case by case. `full/`: byte for byte. Calibration: arm A's SciFact
 * top 20 per query and Chinese ranks against the baseline (default reports/raw-A).
 * Writes `<B out>/compare.json` unless --out is given.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { type Check, round, TOOL_ROOT, writeJson } from './lib/common.js'

export const RESAMPLES = 10_000
export const SEED = 20261205

/** mulberry32: a small seeded generator, so every run draws the same resamples. */
function generator(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Paired bootstrap of mean(b − a): the mean difference and its 95% interval. */
export function bootstrap(b: readonly number[], a: readonly number[], resamples = RESAMPLES, seed = SEED) {
  if (a.length !== b.length || a.length === 0) throw new Error('bootstrap needs two equal, non-empty samples')
  const diffs = b.map((x, i) => x - (a[i] ?? 0))
  const n = diffs.length
  const next = generator(seed)
  const means: number[] = []
  for (let r = 0; r < resamples; r++) {
    let sum = 0
    for (let i = 0; i < n; i++) sum += diffs[Math.floor(next() * n)] ?? 0
    means.push(sum / n)
  }
  means.sort((x, y) => x - y)
  return {
    n,
    meanDiff: round(diffs.reduce((s, d) => s + d, 0) / n),
    ci95: [
      round(means[Math.floor(0.025 * resamples)] ?? 0),
      round(means[Math.ceil(0.975 * resamples) - 1] ?? 0),
    ] as [number, number],
    wins: diffs.filter((d) => d > 0).length,
    losses: diffs.filter((d) => d < 0).length,
  }
}

type Scored = {
  arms: Record<
    string,
    {
      status: string
      ndcg10?: number
      recall10?: number
      recall100?: number
      mrr10?: number
      depth?: number
      perQuery?: Record<string, { ndcg10: number; recall10: number }>
    }
  >
}
type Rankings = {
  arms: Record<
    string,
    {
      status: string
      rankings: Record<string, string[]>
      p50LatencyMs?: number
      p95LatencyMs?: number
      buildMs?: number
      diskBytes?: number
      returned?: { k: number; charsMean: number; charsP95: number; tokensEstMean: number }
      update?: { docs: number; totalMs: number; perDocMs: number }
      unstable?: string[]
      extra?: { singleChar?: Record<string, { p95LatencyMs: number }> }
    }
  >
}
type ZhRow = {
  id: string
  set: string
  source: string
  boundary?: boolean
  rank: number | null
  top10?: unknown[]
}
export type Run = {
  dir: string
  rankings?: Rankings
  scored?: Scored
  zh?: { rows: ZhRow[] }
  checks: Map<string, Check>
  full: Map<string, Buffer>
}

const json = <T>(path: string): T | undefined =>
  existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : undefined

export function loadRun(dir: string): Run {
  const checks = new Map<string, Check>()
  const add = (list: readonly Check[] | undefined) => {
    for (const c of list ?? []) checks.set(c.id, c)
  }
  add(json<Check[]>(join(dir, 'lifecycle.json')))
  add(json<Check[]>(join(dir, 'kernel.json')))
  add(json<{ checks: Check[] }>(join(dir, 'sources.json'))?.checks)
  add(json<{ checks: Check[] }>(join(dir, 'cross.json'))?.checks)
  const fullDir = join(dir, 'full')
  const full = new Map<string, Buffer>()
  if (existsSync(fullDir))
    for (const name of readdirSync(fullDir).sort()) full.set(name, readFileSync(join(fullDir, name)))
  const rankings = json<Rankings>(join(dir, 'scifact-rankings.json'))
  const scored = json<Scored>(join(dir, 'scifact-scored.json'))
  const zh = json<{ rows: ZhRow[] }>(join(dir, 'zh-results.json'))
  return {
    dir,
    checks,
    full,
    ...(rankings ? { rankings } : {}),
    ...(scored ? { scored } : {}),
    ...(zh ? { zh } : {}),
  }
}

export type Verdict = 'PASS' | 'FAIL' | 'INFO' | 'UNTESTED'
export type Row = { row: string; kind: 'hard' | 'soft' | 'info'; verdict: Verdict; observed: string }

/** Pairs every SciFact arm scored in both runs: means and the bootstrap of B − A on nDCG@10 and Recall@10. */
export function pairArms(a: Run, b: Run) {
  const out: Record<string, unknown> = {}
  for (const [name, arm] of Object.entries(b.scored?.arms ?? {})) {
    const base = a.scored?.arms[name]
    if (arm.status !== 'ok' || base?.status !== 'ok' || !arm.perQuery || !base.perQuery) continue
    const ids = Object.keys(base.perQuery).sort((x, y) => Number(x) - Number(y))
    if (
      ids.join() !==
      Object.keys(arm.perQuery)
        .sort((x, y) => Number(x) - Number(y))
        .join()
    ) {
      out[name] = { error: 'different query sets' }
      continue
    }
    const metric = (key: 'ndcg10' | 'recall10') =>
      bootstrap(
        ids.map((id) => arm.perQuery?.[id]?.[key] ?? 0),
        ids.map((id) => base.perQuery?.[id]?.[key] ?? 0),
      )
    out[name] = { a: base.ndcg10, b: arm.ndcg10, ndcg10: metric('ndcg10'), recall10: metric('recall10') }
  }
  return out as Record<string, { a: number; b: number; ndcg10: ReturnType<typeof bootstrap>; error?: string }>
}

/** Arm A's SciFact top 20 per query and Chinese ranks against the baseline run, for the arms both have. */
export function calibration(a: Run, baseline: Run) {
  const problems: string[] = []
  for (const [name, arm] of Object.entries(baseline.rankings?.arms ?? {})) {
    const mine = a.rankings?.arms[name]
    if (!mine) {
      problems.push(`${name}: missing`)
      continue
    }
    for (const [q, docs] of Object.entries(arm.rankings))
      if (JSON.stringify(mine.rankings[q]) !== JSON.stringify(docs)) problems.push(`${name} q${q}`)
  }
  const ranks = new Map((a.zh?.rows ?? []).map((r) => [r.id, r.rank]))
  for (const r of baseline.zh?.rows ?? []) if (ranks.get(r.id) !== r.rank) problems.push(`zh ${r.id}`)
  return problems
}

const status = (run: Run, id: string): Verdict => {
  const c = run.checks.get(id)
  if (!c) return 'UNTESTED'
  if (c.untested) return 'UNTESTED'
  return c.pass === null ? 'INFO' : c.pass ? 'PASS' : 'FAIL'
}

/** All listed checks of a run: FAIL if any fails, UNTESTED if any is missing or untested, else PASS. */
function allOf(run: Run, ids: readonly string[], kind: Row['kind'], row: string): Row {
  const verdicts = ids.map((id) => [id, status(run, id)] as const)
  const failed = verdicts.filter(([, v]) => v === 'FAIL').map(([id]) => id)
  const missing = verdicts.filter(([, v]) => v === 'UNTESTED').map(([id]) => id)
  const verdict: Verdict = failed.length ? 'FAIL' : missing.length ? 'UNTESTED' : 'PASS'
  const observed = ids.map((id) => `${id}: ${run.checks.get(id)?.observed ?? 'not run'}`).join(' | ')
  return { row, kind, verdict, observed }
}

const rowOf = (row: string, kind: Row['kind'], ok: boolean | undefined, observed: string): Row => ({
  row,
  kind,
  verdict: ok === undefined ? 'UNTESTED' : ok ? 'PASS' : 'FAIL',
  observed,
})

/** Every acceptance row, in the order of the acceptance table. */
export function judge(a: Run, b: Run, baseline?: Run): Row[] {
  const rows: Row[] = []
  const zhA = new Map((a.zh?.rows ?? []).map((r) => [r.id, r]))
  const zhB = b.zh?.rows ?? []
  const rankA = (id: string) => zhA.get(id)?.rank ?? null
  const noWorse = (r: ZhRow) => {
    const before = rankA(r.id)
    return before === null || (r.rank !== null && r.rank <= before)
  }
  const top5 = (rank: number | null) => rank !== null && rank <= 5

  if (baseline) {
    const problems = calibration(a, baseline)
    rows.push(
      rowOf(
        'Calibration: arm A SciFact top 20 and Chinese ranks equal the baseline',
        'hard',
        problems.length === 0,
        problems.length ? `${problems.length} differ: ${problems.slice(0, 10).join(', ')}` : 'identical',
      ),
    )
  }
  if (zhB.length) {
    const regular = zhB.filter((r) => r.set === 'main' && !r.boundary)
    const hit5 = regular.filter((r) => top5(r.rank)).length
    const lost = regular.filter((r) => top5(rankA(r.id)) && !top5(r.rank)).map((r) => r.id)
    rows.push(
      rowOf(
        `Chinese regular ${regular.length} Hit@5`,
        'hard',
        hit5 >= regular.length - 1 && lost.length === 0,
        `${hit5}/${regular.length}; A's top-5 items lost: ${lost.join(', ') || 'none'}`,
      ),
    )
    const byId = new Map(zhB.map((r) => [r.id, r]))
    const ranks = (ids: string[]) => ids.map((id) => `${id} ${byId.get(id)?.rank ?? '-'}`).join(', ')
    rows.push(
      rowOf(
        'Single-character items zh-m07, zh-h09 in the top 5',
        'hard',
        ['zh-m07', 'zh-h09'].every((id) => top5(byId.get(id)?.rank ?? null)),
        ranks(['zh-m07', 'zh-h09']),
      ),
    )
    rows.push(
      rowOf(
        'English variant zh-h12 (history) in the top 5',
        'hard',
        top5(byId.get('zh-h12')?.rank ?? null),
        ranks(['zh-h12']),
      ),
    )
    const g7h = zhB.filter((r) => r.set === 'g7' && r.source === 'history')
    const g7m = zhB.filter((r) => r.set === 'g7' && r.source === 'memory')
    const found = (list: ZhRow[]) => list.filter((r) => r.rank !== null).length
    rows.push(
      rowOf(
        `G7 history probes (${g7h.length})`,
        'hard',
        found(g7h) >= 8,
        `${found(g7h)}/${g7h.length} found`,
      ),
    )
    const worse = g7m.filter((r) => !noWorse(r)).map((r) => `${r.id} ${rankA(r.id)}→${r.rank ?? '-'}`)
    rows.push(
      rowOf(
        `G7 memory probes (${g7m.length})`,
        'hard',
        found(g7m) >= 8 && worse.length === 0,
        `${found(g7m)}/${g7m.length} found; ranked lower than A: ${worse.join(', ') || 'none'}`,
      ),
    )
  } else rows.push(rowOf('Chinese set', 'hard', undefined, 'zh-results.json missing'))

  const fullSame = (name: string) => {
    const x = a.full.get(name)
    const y = b.full.get(name)
    return x && y ? x.equals(y) : undefined
  }
  const kernelSame = [fullSame('kernel-scifact.jsonl'), fullSame('kernel-isolated-han.jsonl')]
  rows.push(
    rowOf(
      'Kernel full output unchanged (SciFact A hits, isolated-Han queries)',
      'hard',
      kernelSame.includes(undefined) ? undefined : kernelSame.every(Boolean),
      `kernel-scifact ${String(kernelSame[0] ?? 'missing')}, kernel-isolated-han ${String(kernelSame[1] ?? 'missing')}`,
    ),
  )

  const pairs = pairArms(a, b)
  const sb = b.scored?.arms ?? {}
  const mem50 = sb['A-mem']?.ndcg10
  rows.push(
    rowOf(
      'SciFact A-mem nDCG@10, 50 queries',
      'hard',
      mem50 === undefined ? undefined : mem50 >= 0.78,
      `A ${a.scored?.arms['A-mem']?.ndcg10 ?? '-'}, B ${mem50 ?? '-'} (target >= 0.78)`,
    ),
  )
  const mem300 = pairs['A-mem-300']
  rows.push(
    rowOf(
      'SciFact A-mem all 300 test queries, B − A',
      'hard',
      mem300 ? mem300.ndcg10.ci95[0] > 0 : undefined,
      mem300
        ? `A ${mem300.a}, B ${mem300.b}; diff ${mem300.ndcg10.meanDiff} [${mem300.ndcg10.ci95.join(', ')}]`
        : 'not scored on both arms',
    ),
  )
  if (zhB.length) {
    const memory = zhB.filter((r) => r.set === 'main' && r.source === 'memory')
    const bad = memory
      .filter((r) => top5(rankA(r.id)) && !(top5(r.rank) && noWorse(r)))
      .map((r) => `${r.id} ${rankA(r.id)}→${r.rank ?? '-'}`)
    rows.push(
      rowOf(
        'Chinese memory questions through the memory provider',
        'hard',
        bad.length === 0,
        `A's top-5 items now lower or out: ${bad.join(', ') || 'none'}`,
      ),
    )
  }
  rows.push(
    allOf(
      b,
      ['cross-memory-upgrade'],
      'hard',
      'Memory index built by A, opened by B (B run with --peer <A out>)',
    ),
  )
  // session_search may add hits (for example, compacted summaries); every hit A returned must still
  // appear in B, in the same relative order. Exact equality is reported for information.
  const historyKept = (() => {
    const x = a.full.get('history-search.jsonl')
    const y = b.full.get('history-search.jsonl')
    if (!x || !y) return undefined
    const parse = (buf: Buffer) =>
      new Map(
        buf
          .toString('utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { id: string; items: Record<string, unknown>[] })
          .map((page) => [page.id, page.items.map((item) => JSON.stringify(item))] as const),
      )
    const pa = parse(x)
    const pb = parse(y)
    const lost: string[] = []
    let added = 0
    for (const [id, itemsA] of pa) {
      const itemsB = pb.get(id) ?? []
      let at = 0
      for (const item of itemsA) {
        const found = itemsB.indexOf(item, at)
        if (found < 0) {
          lost.push(id)
          break
        }
        at = found + 1
      }
      added += Math.max(0, itemsB.length - itemsA.length)
    }
    return { ok: lost.length === 0, lost, added, same: x.equals(y) }
  })()
  rows.push(
    rowOf(
      'History session_search: every A hit kept, same relative order',
      'hard',
      historyKept?.ok,
      historyKept
        ? `pages losing or reordering A hits: ${historyKept.lost.join(', ') || 'none'}; hits added in B: ${historyKept.added}; byte-identical: ${historyKept.same}`
        : 'history-search missing',
    ),
  )
  const kernelA = pairs.A
  rows.push(
    rowOf(
      'SciFact A (kernel) nDCG@10 unchanged',
      'hard',
      kernelA ? kernelA.a === kernelA.b && kernelSame[0] === true : undefined,
      kernelA ? `A ${kernelA.a}, B ${kernelA.b}` : 'not scored on both arms',
    ),
  )
  const hist = pairs['A-hist']
  rows.push(
    rowOf(
      'SciFact A-hist nDCG@10, B − A interval lower bound >= −0.01',
      'hard',
      hist ? hist.ndcg10.ci95[0] >= -0.01 : undefined,
      hist
        ? `A ${hist.a}, B ${hist.b}; diff ${hist.ndcg10.meanDiff} [${hist.ndcg10.ci95.join(', ')}]`
        : 'not scored on both arms',
    ),
  )
  rows.push(
    rowOf(
      'SciFact A-hist nDCG@10, point estimate >= +0.01',
      'soft',
      hist ? hist.ndcg10.meanDiff >= 0.01 : undefined,
      hist ? `diff ${hist.ndcg10.meanDiff}` : '-',
    ),
  )
  const ra = a.rankings?.arms['A-hist']
  const rb = b.rankings?.arms['A-hist']
  if (ra?.p95LatencyMs !== undefined && rb?.p95LatencyMs !== undefined) {
    const limit = Math.max(1.2 * ra.p95LatencyMs, ra.p95LatencyMs + 1)
    rows.push(
      rowOf(
        'SciFact A-hist p95 per query (repeated)',
        'hard',
        rb.p95LatencyMs <= limit,
        `A ${ra.p95LatencyMs} ms, B ${rb.p95LatencyMs} ms, limit ${round(limit, 3)} ms`,
      ),
    )
    const build = rb.buildMs !== undefined && ra.buildMs !== undefined && rb.buildMs <= 1.5 * ra.buildMs
    const disk =
      rb.diskBytes !== undefined && ra.diskBytes !== undefined && rb.diskBytes <= 1.5 * ra.diskBytes
    rows.push(
      rowOf(
        'SciFact A-hist build time and size <= 1.5x',
        'soft',
        build && disk,
        `build A ${ra.buildMs} ms, B ${rb.buildMs} ms; size A ${ra.diskBytes}, B ${rb.diskBytes}`,
      ),
    )
    const single = rb.extra?.singleChar
    rows.push(
      rowOf(
        'Single-character p95 on the A-hist index (rare; eight common)',
        'soft',
        single ? Object.values(single).every((g) => g.p95LatencyMs <= 50) : undefined,
        single
          ? Object.entries(single)
              .map(([k, g]) => `${k} ${g.p95LatencyMs} ms`)
              .join(', ')
          : '-',
      ),
    )
  } else rows.push(rowOf('SciFact A-hist timings', 'hard', undefined, 'not run on both arms'))
  rows.push(
    allOf(
      b,
      ['05-hist-schema', 'cross-history-upgrade'],
      'hard',
      'History v4 → v5 upgrade: top 10 equal to a fresh index (cross case: B run with --peer <A out>)',
    ),
  )
  rows.push({
    row: 'History upgrade with two connections',
    kind: 'info',
    verdict: 'INFO',
    observed: 'unit test in packages/history-index/test (not part of this tool)',
  })
  rows.push(
    allOf(
      a,
      ['cross-history-newer-index'],
      'hard',
      'Arm A code opens the v5 index built by B: INDEX, nothing dropped (A run with --peer <B out>)',
    ),
  )
  rows.push(
    allOf(
      b,
      ['04-hist-rapid-delete-DELETE-coarse-mtime'],
      'hard',
      'G12 coarse mtimes (rollback journal): returned after deletion',
    ),
  )
  rows.push(
    allOf(
      b,
      ['g12-wal-reuse-coarse-mtime'],
      'hard',
      'G12 WAL reuse + coarse mtimes: returned after deletion',
    ),
  )
  rows.push(
    allOf(
      b,
      ['g12-side-table-in-place'],
      'hard',
      'G12 owner changed in place in the side table + coarse mtimes: leaks',
    ),
  )
  rows.push(
    allOf(
      b,
      ['04-hist-rapid-delete-WAL', '04-hist-rapid-delete-DELETE'],
      'hard',
      'G12 real timing (WAL / rollback journal)',
    ),
  )
  rows.push({
    row: 'G12 interleaved sync and side-table read failures',
    kind: 'info',
    verdict: 'INFO',
    observed: 'unit tests in packages/history-index/test (not part of this tool)',
  })
  rows.push({
    row: 'G11 memory_recall 4,213 characters',
    kind: 'info',
    verdict: 'INFO',
    observed: `judged by the host test; this tool records: ${b.checks.get('g11-memory-long-query')?.observed ?? '-'}`,
  })
  rows.push(
    allOf(b, ['g10-memory-rebuild-record', 'g10-history-rebuild-record'], 'hard', 'G10 rebuild records'),
  )
  rows.push(allOf(b, ['05-mem-g6-readonly'], 'hard', 'G6 commits during 60 recalls with the index current'))
  const ninth = (run: Run) => run.full.get('kernel-isolated-han.jsonl')?.toString('utf8').split('\n')[0]
  const capSame = ninth(a) !== undefined && ninth(a) === ninth(b)
  const capRow = allOf(
    b,
    ['kernel-single-char-long-query'],
    'hard',
    'Single-character cap: 9 isolated characters unchanged; 4,096-character query no error',
  )
  rows.push(
    capRow.verdict === 'PASS' && !capSame
      ? { ...capRow, verdict: 'FAIL', observed: `9-character query output differs; ${capRow.observed}` }
      : capRow,
  )
  rows.push(
    allOf(
      b,
      ['kernel-where-crowding-english', 'kernel-where-crowding-cjk', 'kernel-where-crowding-single'],
      'hard',
      'Kernel where crowding (three channels)',
    ),
  )
  const existing = (prefix: string) =>
    [...(a.checks.keys() ?? [])].filter((id) => id.startsWith(prefix) && !id.endsWith('-crashed'))
  rows.push(
    allOf(
      b,
      [...existing('03-'), ...existing('04-')],
      'hard',
      'Incremental, deletion and access: every existing case, 0 leaks',
    ),
  )
  rows.push(allOf(b, existing('05-'), 'hard', 'Rebuild: every existing case'))
  rows.push(
    allOf(
      b,
      ['edge-operators-stopwords'],
      'hard',
      'Edges: stop words, punctuation, FTS operators, SQL fragments',
    ),
  )
  rows.push(
    allOf(
      b,
      ['src-file-hit5', 'src-web-hit5'],
      'hard',
      'Sources: file 5 and web 5 questions, Hit@5 >= 3/5 each',
    ),
  )
  rows.push(allOf(b, ['src-first-query'], 'hard', 'Sources: first query after import'))
  rows.push(
    allOf(
      b,
      [
        'src-deleted',
        'src-other-principal',
        'src-crowding-file',
        'src-crowding-web',
        'src-crowding-single-char',
      ],
      'hard',
      'Sources: deletion, other principal, crowding',
    ),
  )
  rows.push(
    allOf(
      b,
      ['src-rebuild-tokenizer', 'src-rebuild-schema', 'src-rebuild-interrupted'],
      'hard',
      'Sources: derived index rebuild',
    ),
  )
  const crashed = [...b.checks.values()].filter((c) => c.id.endsWith('crashed')).map((c) => c.id)
  const unstable = Object.entries(b.rankings?.arms ?? {})
    .filter(([, arm]) => arm.unstable?.length)
    .map(([name]) => name)
  rows.push(
    rowOf(
      'No crash or uncaught error; deterministic rankings',
      'hard',
      crashed.length === 0 && unstable.length === 0,
      `crashed: ${crashed.join(', ') || 'none'}; unstable arms: ${unstable.join(', ') || 'none'}`,
    ),
  )
  rows.push(...weekly(a, b))
  return rows
}

/** Report rows with no pass mark: the weekly 100-query set, returned text size, build/update/query cost. */
export function weekly(a: Run, b: Run): Row[] {
  const info = (row: string, observed: string): Row => ({ row, kind: 'info', verdict: 'INFO', observed })
  const rows: Row[] = []
  const deep = Object.keys(b.scored?.arms ?? {}).filter((name) => name.endsWith('-100q'))
  const scores = (run: Run, name: string) => {
    const s = run.scored?.arms[name]
    if (s?.status !== 'ok') return s ? s.status : '-'
    const r100 = s.depth !== undefined && s.depth < 100 ? `R@100 (top ${s.depth}) ` : 'R@100 '
    return `nDCG@10 ${s.ndcg10} R@10 ${s.recall10} ${r100}${s.recall100} MRR@10 ${s.mrr10}`
  }
  for (const name of deep)
    rows.push(info(`SciFact ${name} (weekly 100 queries)`, `A ${scores(a, name)}; B ${scores(b, name)}`))
  const sized = Object.keys(b.rankings?.arms ?? {}).filter((name) => b.rankings?.arms[name]?.returned)
  const returned = (run: Run, name: string) => {
    const r = run.rankings?.arms[name]?.returned
    return r ? `${r.charsMean} chars (p95 ${r.charsP95}), ~${r.tokensEstMean} tokens` : '-'
  }
  for (const name of sized) {
    const k = b.rankings?.arms[name]?.returned?.k
    rows.push(
      info(
        `Returned text per query, ${name} top ${k} (tokens = chars / 4)`,
        `A ${returned(a, name)}; B ${returned(b, name)}`,
      ),
    )
  }
  const cost = (run: Run, name: string) => {
    const arm = run.rankings?.arms[name]
    if (arm?.status !== 'ok') return '-'
    const update = arm.update ? `update ${arm.update.docs} docs ${arm.update.totalMs} ms` : 'update -'
    return `build ${arm.buildMs ?? '-'} ms, ${update}, query p50 ${arm.p50LatencyMs ?? '-'} / p95 ${arm.p95LatencyMs ?? '-'} ms`
  }
  for (const name of Object.keys(b.rankings?.arms ?? {}).filter((n) => b.rankings?.arms[n]?.update))
    rows.push(
      info(`Cost ${name}: build, incremental update, query`, `A ${cost(a, name)}; B ${cost(b, name)}`),
    )
  const zh = (b.zh?.rows ?? []).filter((r) => r.set === 'main' && r.top10).length
  rows.push(
    info(
      'Chinese main set: top 10 per query for manual relevance',
      zh ? `${zh} queries in each run's zh-top10.json` : 'not recorded',
    ),
  )
  return rows
}

/** Case by case: every check id of either run with both verdicts, and every Chinese item with both ranks. */
export function caseByCase(a: Run, b: Run) {
  const ids = [...new Set([...a.checks.keys(), ...b.checks.keys()])]
  const zhA = new Map((a.zh?.rows ?? []).map((r) => [r.id, r.rank]))
  return {
    checks: ids.map((id) => ({
      id,
      a: status(a, id),
      b: status(b, id),
      observedB: b.checks.get(id)?.observed ?? null,
    })),
    chinese: (b.zh?.rows ?? []).map((r) => ({
      id: r.id,
      set: r.set,
      source: r.source,
      a: zhA.get(r.id) ?? null,
      b: r.rank,
    })),
    full: [...new Set([...a.full.keys(), ...b.full.keys()])].map((name) => ({
      name,
      identical: Boolean(a.full.get(name) && b.full.get(name)?.equals(a.full.get(name) as Buffer)),
    })),
  }
}

function main() {
  const { values } = parseArgs({
    options: {
      a: { type: 'string' },
      b: { type: 'string' },
      baseline: { type: 'string' },
      out: { type: 'string' },
    },
  })
  if (!values.a || !values.b) throw new Error('--a <A out> and --b <B out> are required')
  const a = loadRun(resolve(values.a))
  const b = loadRun(resolve(values.b))
  const baselineDir = resolve(values.baseline ?? join(TOOL_ROOT, 'reports', 'raw-A'))
  const baseline = existsSync(baselineDir) ? loadRun(baselineDir) : undefined
  const rows = judge(a, b, baseline)
  const out = resolve(values.out ?? join(b.dir, 'compare.json'))
  writeJson(out, {
    a: a.dir,
    b: b.dir,
    baseline: baseline?.dir ?? null,
    rows,
    pairs: pairArms(a, b),
    cases: caseByCase(a, b),
  })
  for (const r of rows) console.log(`${r.verdict.padEnd(8)} ${r.kind.padEnd(4)} ${r.row}: ${r.observed}`)
  const hardFail = rows.filter((r) => r.kind === 'hard' && r.verdict === 'FAIL').length
  console.log(
    `\n${rows.filter((r) => r.verdict === 'PASS').length} pass, ${hardFail} hard fail, ${rows.filter((r) => r.verdict === 'UNTESTED').length} untested; ${out}`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()
