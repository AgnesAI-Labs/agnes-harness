// Report generator: reads the result rows under <out>/item04 and <out>/item05, runs the ported official
// scorers, computes the paired statistics and writes reports/summary-04.json, summary-05.json and the two
// Markdown reports. Hand-written parts (findings, deviations) come from notes/notes-04.md and notes/notes-05.md.
//
//   scripts/kit.sh b report.ts --out <WORK>/out --data <WORK>/data --config <run-config.json> [--reports <dir>]
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { allUsage, costOf, estTokens, type Prices, readJsonl, type UsageRow } from './lib/common.js'
import { ARMS, type ArmId } from './lib/harness.js'
import { REPO } from './lib/host.js'

const KIT = dirname(fileURLToPath(import.meta.url))
const { values } = parseArgs({
  options: { out: { type: 'string' }, data: { type: 'string' }, config: { type: 'string' }, reports: { type: 'string' } },
})
if (!values.out || !values.data || !values.config) throw new Error('--out, --data and --config are required')
const OUT = resolve(values.out)
const DATA = resolve(values.data)
const REPORTS = resolve(values.reports ?? join(KIT, 'reports'))
mkdirSync(REPORTS, { recursive: true })
const cfg = JSON.parse(readFileSync(values.config, 'utf8')) as { model: string; prices: Prices; contextWindow: number }
const MARGIN = 5 // percentage points, fixed in README before the runs
const DECAY_LIMIT = 10 // percentage points per RULER tier, fixed in README before the runs
const { pairedStats } = (await import(
  pathToFileURL(join(REPO, 'tools', 'prompt-harness-eval', 'lib', 'paired-stats.ts')).href
)) as {
  pairedStats(a: object[], b: object[], field: 'strict', binary: boolean): {
    intersection: number
    meanA: number | null
    meanB: number | null
    meanPairedDelta: number | null
    gains: number
    losses: number
    pExact: number | null
    deltas: { taskId: string; a: number; b: number; delta: number }[]
  }
}

type Row = Record<string, any>
const rowsOf = (item: string, suite: string, group: string): Row[] => readJsonl<Row>(join(OUT, item, suite, group, 'results.jsonl'))
const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : '—')
const f1 = (x: number | null | undefined, digits = 1) => (x === null || x === undefined || Number.isNaN(x) ? '—' : x.toFixed(digits))
const quantile = (xs: number[], q: number) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]!
}
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)
function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
/** Paired bootstrap of the mean difference (b - a), 10000 resamples, fixed seed. */
function bootstrap(deltas: number[]): [number, number] | null {
  if (deltas.length < 2) return null
  const rand = mulberry32(20261211)
  const means: number[] = []
  for (let i = 0; i < 10_000; i++) {
    let sum = 0
    for (let j = 0; j < deltas.length; j++) sum += deltas[Math.floor(rand() * deltas.length)]!
    means.push(sum / deltas.length)
  }
  return [quantile(means, 0.025)!, quantile(means, 0.975)!]
}
type Pair = { n: number; meanA: number | null; meanB: number | null; delta: number | null; ci: [number, number] | null; gains: number; losses: number; verdict: string }
/** Non-inferiority of `b` against `a` on a 0..100 score with the fixed margin. */
function compare(a: Map<string, number>, b: Map<string, number>): Pair {
  const obs = (m: Map<string, number>) => [...m].map(([taskId, strict]) => ({ taskId, strict, scored: true }))
  const stats = pairedStats(obs(a), obs(b), 'strict', false)
  const ci = bootstrap(stats.deltas.map((d) => d.delta))
  let verdict = '证据不足（待扩大样本）'
  if (!stats.intersection) verdict = '未测（无配对样本）'
  else if (ci && ci[0] > -MARGIN) verdict = '不劣（区间下界高于 −5pp）'
  else if (ci && ci[1] < -MARGIN) verdict = '劣于（区间上界低于 −5pp）'
  return { n: stats.intersection, meanA: stats.meanA, meanB: stats.meanB, delta: stats.meanPairedDelta, ci, gains: stats.gains, losses: stats.losses, verdict }
}
const pairLine = (label: string, p: Pair) =>
  `| ${label} | ${p.n} | ${f1(p.meanA)} | ${f1(p.meanB)} | ${p.delta === null ? '—' : (p.delta >= 0 ? '+' : '') + p.delta.toFixed(1)} | ${p.ci ? `[${p.ci[0].toFixed(1)}, ${p.ci[1].toFixed(1)}]` : '—'} | ${p.gains}/${p.losses} | ${p.verdict} |`

function score(kind: 'longbench' | 'ruler', item: string, groups: { group: string; arm: string; condition: string }[]) {
  const pred = join(OUT, item, `${kind}-predictions.jsonl`)
  const scored = join(OUT, item, `${kind}-scored.json`)
  const lines: string[] = []
  for (const g of groups)
    for (const r of rowsOf(item, kind, g.group))
      lines.push(JSON.stringify({ id: r.id, arm: g.arm, condition: g.condition, response: String(r.response ?? ''), scorable: r.scorable === true }))
  if (!lines.length) return new Map<string, Map<string, number>>()
  writeFileSync(pred, `${lines.join('\n')}\n`)
  const script = join(KIT, 'scorers', kind === 'longbench' ? 'score_longbench.py' : 'score_ruler.py')
  const items = kind === 'longbench' ? join(DATA, 'longbench', 'longbench-60.jsonl') : join(DATA, 'ruler', 'ruler-40.jsonl')
  execFileSync('python3', ['-I', script, '--items', items, '--pred', pred, '--out', scored, ...(kind === 'longbench' ? ['--zh-tokenizer', 'char'] : [])], { stdio: 'ignore' })
  const out = new Map<string, Map<string, number>>()
  for (const row of (JSON.parse(readFileSync(scored, 'utf8')) as { rows: Row[] }).rows) {
    if (row.score === null) continue
    const key = `${row.arm}|${row.condition}`
    if (!out.has(key)) out.set(key, new Map())
    out.get(key)!.set(row.id, row.score)
  }
  return out
}
const subset = (m: Map<string, number> | undefined, keep: (id: string) => boolean) => new Map([...(m ?? [])].filter(([id]) => keep(id)))
const usageOf = (rows: Row[], tagTest: (tag: string) => boolean) => {
  const acc = { requests: 0, input: 0, output: 0, cacheRead: 0, usd: 0, ms: 0 }
  for (const r of rows)
    for (const [tag, u] of Object.entries((r.usage ?? {}) as Record<string, typeof acc>))
      if (tagTest(tag)) for (const k of Object.keys(acc) as (keyof typeof acc)[]) acc[k] += u[k] ?? 0
  return acc
}
const usdOf = (rows: Row[]) => rows.reduce((s, r) => s + Number(r.usd ?? 0), 0)
const spent = (item: string) => costOf(allUsage(join(OUT, item)).concat(allUsage(join(OUT, item, 'smoke'))).filter(uniqueUsage()), cfg.prices)
function uniqueUsage() {
  const seen = new Set<string>()
  return (r: UsageRow) => {
    const key = `${r.runId}|${r.seq}|${r.at}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }
}
const errorsOf = (rows: Row[]) => {
  const counts = new Map<string, number>()
  for (const r of rows)
    for (const e of [...(r.compactionFailed ?? []), ...((r.turnErrors ?? []) as Row[]).map((x) => `turn: ${x.code ?? ''} ${x.message ?? ''}`)])
      counts.set(e, (counts.get(e) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])
}
/** Compactions per item, and the items in which one turn compacted more than twice. */
function compactionSpread(rows: Row[]) {
  const counts = rows.map((r) => Number(r.compactionCount ?? 0))
  const hist: Record<string, number> = {}
  for (const c of counts) hist[String(c)] = (hist[String(c)] ?? 0) + 1
  return {
    items: rows.length,
    total: counts.reduce((a, b) => a + b, 0),
    min: counts.length ? Math.min(...counts) : null,
    median: quantile(counts, 0.5),
    max: counts.length ? Math.max(...counts) : null,
    histogram: hist,
    turnsOver2: rows
      .filter((r) => Number(r.maxCompactionsInTurn ?? 0) > 2)
      .map((r) => ({ id: r.id, maxInTurn: r.maxCompactionsInTurn, perTurn: r.compactionsPerTurn })),
    failedRows: rows.reduce((n, r) => n + ((r.compactionFailed ?? []) as string[]).length, 0),
  }
}
const spreadLine = (label: string, x: ReturnType<typeof compactionSpread>) =>
  `| ${label} | ${x.items} | ${x.total} | ${x.min ?? '—'} / ${x.median ?? '—'} / ${x.max ?? '—'} | ${Object.entries(x.histogram).map(([k, v]) => `${k} 次×${v}`).join('，') || '—'} | ${x.turnsOver2.length ? x.turnsOver2.map((t) => `${t.id}（单回合 ${t.maxInTurn} 次）`).join('；') : '无'} | ${x.failedRows} |`
const SPREAD_HEAD = ['| 组 | 条数 | 压缩总次数 | 每条 最少/中位/最多 | 分布 | 单回合压缩超过 2 次的条目 | compaction-failed 行数 |', '|---|---|---|---|---|---|---|']
const armName = (arm: string) => ({ a: 'A', b: 'B（出厂）', 'bpins-sync': 'B+pins 同步', 'bpins-async': 'B+pins 异步' })[arm] ?? arm
const NOTES = join(KIT, 'notes')
const notes = (name: string) => (existsSync(join(NOTES, name)) ? readFileSync(join(NOTES, name), 'utf8').trim() : '（待补）')
const section = (text: string, heading: string) => {
  const m = new RegExp(`^## ${heading}\\s*$([\\s\\S]*?)(?=^## |\\Z)`, 'm').exec(`${text}\n## `)
  return m ? m[1]!.trim() : '（待补）'
}
const evidenceOf = (item: string, suite: string, group: string): Row[] => {
  const dir = join(OUT, item, suite, group, 'items')
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const file = join(dir, name, 'evidence.json')
    return existsSync(file) ? [JSON.parse(readFileSync(file, 'utf8')) as Row] : []
  })
}
const header = (title: string) => [
  `# ${title}`,
  '',
  `生成时间：${new Date().toISOString()}（由 tools/compaction-eval/report.ts 生成；手写部分取自 notes/notes-*.md）`,
  '',
]
const basics = (item: '04' | '05') => [
  '## 1 基本信息与口径',
  '',
  `- 模型：\`${cfg.model}\`（TokenHub，窗口 ${cfg.contextWindow}），全部真实请求经套件本地预算代理（硬停 4 USD）。`,
  '- A 臂：develop `94e65de5c`，出厂入口（SDK `createSession`，内嵌 Host）。源码模式下带一处运行时垫片，见第 6 节。',
  '- B 臂（出厂）：测试分支 `feat/1212-w3-combined` `1a81884116`，同一入口；上下文流水线 pins 全为 `legacy`，走旧压缩路径。',
  `- B+pins 臂：同一分支，进程内用产品自己的 \`HostedSessions\` 类并传 \`contextPipeline\`（summary=${item === '04' ? 'structured-sync' : 'structured-async'}，assembly=layered，results=typed，refs=scoped-v1）；**用户无任何入口可以到达这条路径**。`,
  '- 压缩触发：自然触发。每个会话开头设一次固定的「会话上下文预算」（`setModel contextWindow`，用户可达设置；32000，固定前缀约占四分之一，触发线 24000，最近 8177 token 原样保留；LongBench 估算超过 15000 token 的 13 篇长文档用 56000；RULER 16k/32k/64k/128k 档为 36000/56000/90000/100000），之后不再改动；会话靠任务材料和「背景材料」回合自己增长，越过阈值由产品自行压缩，落在哪一回合就是哪一回合。套件从不调用手动压缩。',
  '- 脚本回合（材料、背景材料、轨迹步骤）的模型回答由代理按清单返回，并把产品自己对该请求的 token 估算（context-breakdown 行）作为用量回报；摘要、答题、「接着做」、探针全部走真实模型。',
  '- 不劣容忍带：主准确率指标 5 个百分点；配对 bootstrap 95% 区间（10000 次，固定种子）；区间跨过 −5pp 记「证据不足（待扩大样本）」。运行前已写入 README。',
  '',
]

// ============================================================================================ item 04
const ms = (xs: number[], q: number) => {
  const v = quantile(xs.filter((x) => typeof x === 'number' && x > 0), q)
  return v === null ? '—' : String(Math.round(v))
}
const stagesOf = (rows: Row[]) => {
  const m = new Map<string, number>()
  for (const r of rows) if (r.stage) m.set(String(r.stage), (m.get(String(r.stage)) ?? 0) + 1)
  return [...m].map(([k, v]) => `${k}×${v}`).join('，')
}
function qaGroup(rows: Row[], sc: Map<string, number>, keys: string[], of: (key: string) => (id: string) => boolean) {
  const comp = rows.flatMap((r) => (r.compactionRows ?? []) as Row[])
  return {
    n: rows.length,
    completed: rows.filter((r) => r.ok).length,
    compacted: rows.filter((r) => r.compacted).length,
    neverCompacted: rows.filter((r) => r.stage === 'never-compacted').length,
    brokenTurns: rows.filter((r) => r.stage && r.stage !== 'never-compacted').length,
    stages: stagesOf(rows),
    scored: sc.size,
    mean: mean([...sc.values()]),
    by: Object.fromEntries(keys.map((k) => [k, { n: rows.filter((r) => of(k)(r.id)).length, scored: subset(sc, of(k)).size, mean: mean([...subset(sc, of(k)).values()]) }])),
    fillersMedian: quantile(rows.map((r) => Number(r.fillers ?? 0)), 0.5),
    fillersMax: rows.length ? Math.max(...rows.map((r) => Number(r.fillers ?? 0))) : null,
    spread: compactionSpread(rows),
    summary: usageOf(rows, (t) => t.startsWith('summary')),
    answer: usageOf(rows, (t) => t === 'answer'),
    follow: usageOf(rows, (t) => t === 'followup'),
    lookupCalls: rows.reduce((s, r) => s + ((r.lookups as string[] | undefined)?.length ?? 0), 0),
    questionMs: rows.filter((r) => r.ok).map((r) => Number(r.questionMs)),
    summaryMs: rows.filter((r) => r.compacted).map((r) => Number(r.summaryMs ?? 0)),
    compactionTurnMs: rows.flatMap((r) => (r.compactionTurnMs ?? []) as number[]),
    usd: usdOf(rows),
    infraReruns: rows.filter((r) => r.rerun).length,
    errors: errorsOf(rows).slice(0, 4),
    tokensBefore: mean(comp.map((c) => c.tokensBefore).filter((x: unknown): x is number => typeof x === 'number')),
    tokensAfter: mean(comp.map((c) => c.tokensAfter).filter((x: unknown): x is number => typeof x === 'number')),
    summaryChars: mean(comp.map((c) => c.summaryChars).filter((x: unknown): x is number => typeof x === 'number' && x > 0)),
  }
}
type QaGroup = ReturnType<typeof qaGroup>
const costRow = (label: string, x: QaGroup) =>
  `| ${label} | ${x.spread.total} | ${x.summary.requests} | ${x.summary.input} | ${x.summary.output} | ${x.summary.usd.toFixed(3)} | ${x.answer.input} | ${x.answer.usd.toFixed(3)} | ${x.follow.requests} / ${x.lookupCalls} | ${x.follow.input} | ${x.follow.usd.toFixed(3)} | ${f1(x.tokensBefore, 0)}→${f1(x.tokensAfter, 0)} | ${ms(x.summaryMs, 0.5)} / ${ms(x.summaryMs, 0.95)} | ${ms(x.compactionTurnMs, 0.5)} / ${ms(x.compactionTurnMs, 0.95)} | ${ms(x.questionMs, 0.5)} / ${ms(x.questionMs, 0.95)} | ${x.usd.toFixed(3)} | ${x.n ? (x.usd / x.n).toFixed(4) : '—'} |`
const COST_HEAD = [
  '| 组 | 压缩次数 | 摘要请求 | 摘要输入 token | 摘要输出 token | 摘要成本 USD | 答题输入 token | 答题成本 USD | 回查请求 / 工具调用 | 回查输入 token | 回查成本 USD | 压缩前→后 token 均值 | 摘要等待 P50 / P95 ms | 发生压缩的回合耗时 P50 / P95 ms | 提问回合 P50 / P95 ms | 成本 USD | 每题成本 USD |',
  '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
]

function item04() {
  const I = 'item04'
  const groups = [
    { group: 'a', arm: 'a', condition: 'compact' },
    { group: 'b', arm: 'b', condition: 'compact' },
    { group: 'b-nocompact', arm: 'b', condition: 'nocompact' },
    { group: 'bpins-sync', arm: 'bpins-sync', condition: 'compact' },
  ]
  const label = (g: { arm: string; condition: string }) => `${armName(g.arm)}${g.condition === 'nocompact' ? ' 不压缩' : ' 压缩后'}`
  const scores = score('longbench', I, groups)
  const S = (arm: string, condition: string) => scores.get(`${arm}|${condition}`) ?? new Map<string, number>()
  const datasets = ['multifieldqa_zh', 'qasper', 'hotpotqa']
  const of = (ds: string) => (id: string) => id.startsWith(`${ds}:`)
  const lb: Row = { arms: {}, pairs: {}, byDataset: {} }
  for (const g of groups) lb.arms[g.group] = qaGroup(rowsOf(I, 'longbench', g.group), S(g.arm, g.condition), datasets, of)
  lb.pairs.aVsB = compare(S('a', 'compact'), S('b', 'compact'))
  lb.pairs.bNoVsBCompact = compare(S('b', 'nocompact'), S('b', 'compact'))
  lb.pairs.bNoVsACompact = compare(S('b', 'nocompact'), S('a', 'compact'))
  for (const ds of datasets)
    lb.byDataset[ds] = {
      aVsB: compare(subset(S('a', 'compact'), of(ds)), subset(S('b', 'compact'), of(ds))),
      bNoVsBCompact: compare(subset(S('b', 'nocompact'), of(ds)), subset(S('b', 'compact'), of(ds))),
      bNoVsACompact: compare(subset(S('b', 'nocompact'), of(ds)), subset(S('a', 'compact'), of(ds))),
    }

  const tr: Row = {}
  const trArms = ['a', 'b', 'bpins-sync']
  for (const arm of trArms) {
    const rows = rowsOf(I, 'trajectory', arm)
    const cps = rows.flatMap((r) => ((r.checkpoints ?? []) as Row[]).map((c): Row => ({ ...c, id: r.id })))
    const byK = (k: number) => cps.filter((c) => c.k === k)
    tr[arm] = {
      n: rows.length,
      reached3: rows.filter((r) => (r.checkpoints ?? []).length === 3).length,
      stages: stagesOf(rows),
      checkpoints: cps.length,
      correctNext: cps.filter((c) => c.correctNext).length,
      redo: cps.filter((c) => (c.redo ?? []).length).length,
      wrongStep: cps.filter((c) => c.wrongStep).length,
      noAction: cps.filter((c) => c.noAction).length,
      constraintViolation: cps.filter((c) => c.constraintViolation).length,
      byK: [1, 2, 3].map((k) => ({
        k,
        n: byK(k).length,
        correctNext: byK(k).filter((c) => c.correctNext).length,
        summaryGoal: byK(k).filter((c) => c.summary?.goal).length,
        summaryConstraint: byK(k).filter((c) => c.summary?.constraint).length,
        summaryTodoPath: byK(k).filter((c) => c.summary?.todoPath).length,
        summaryTodoToken: byK(k).filter((c) => c.summary?.todoToken).length,
        summaryChars: mean(byK(k).map((c) => Number(c.summary?.chars ?? 0))),
        ordinals: byK(k).map((c) => c.compactionOrdinal),
      })),
      probePass: rows.filter((r) => r.probe?.pass).length,
      probeAsked: rows.filter((r) => r.probe).length,
      recall: ['goal', 'constraint', 'progress', 'todo'].map((k) => ({ k, pass: rows.filter((r) => r.recall?.[k]).length, n: rows.filter((r) => r.recall).length })),
      spread: compactionSpread(rows),
      summary: usageOf(rows, (t) => t.startsWith('summary')),
      real: usageOf(rows, (t) => ['continue', 'probe', 'recall'].includes(t)),
      continueMs: cps.map((c) => Number(c.ms ?? 0)),
      usd: usdOf(rows),
      errors: errorsOf(rows).slice(0, 4),
      detail: rows.map((r) => ({
        id: r.id,
        stage: r.stage ?? null,
        fillers: r.fillers,
        compactionsTotal: r.compactionsTotal,
        checkpoints: ((r.checkpoints ?? []) as Row[]).map(
          (c) =>
            `第 ${c.compactionOrdinal} 次压缩后（压缩前最后一步：第 ${c.done} 步）→ 压缩后第一步：${(c.writes ?? []).length ? `写 ${(c.writes as string[]).join('、')}` : '未写文件'}，${c.correctNext ? '正确' : c.noAction ? '未行动' : '错误'}${(c.redo ?? []).length ? '，重做了已完成步骤' : ''}${c.constraintViolation ? '，违反约束' : ''}`,
        ),
        probe: r.probe?.pass ?? null,
      })),
    }
  }
  const win: Row = {}
  for (const arm of ['a', 'b'])
    win[arm] = rowsOf(I, 'window', arm).map((r) => ({ id: r.id, verdict: r.verdict, turn: r.turn, inInput: r.sampledRecordsInInput, lastInInput: r.lastInInput, notice: (r.noticeInInput ?? []).length, cannotSee: r.answerSaysCannotSee, claimsFull: r.claimsFullAfterTruncation, answerHasLast: r.answerHasLast, ledger: (r.ledgerRows ?? []).slice(0, 4), turnError: r.turnError, modelRequests: r.modelRequests, largestInputChars: r.largestInputChars, docChars: r.docChars, answer: String(r.answer ?? '').slice(0, 160) }))
  // TC-04-05: the summaries of the Chinese items, by rule
  const lang: Row = {}
  const latin = (s: string) => (s.match(/[A-Za-z]/g) ?? []).length
  const cjk = (s: string) => (s.match(/[一-鿿]/g) ?? []).length
  const summariesOf = (arm: string, keep: (id: string) => boolean) =>
    evidenceOf(I, 'longbench', arm)
      .filter((e) => keep(String(e.id)))
      .flatMap((e) => ((e.compactions ?? []) as Row[]).filter((c) => c.summaryText).map((c) => ({ id: e.id as string, text: String(c.summaryText) })))
  for (const arm of ['a', 'b']) {
    const zh = summariesOf(arm, of('multifieldqa_zh'))
    const en = summariesOf(arm, (id) => !of('multifieldqa_zh')(id))
    const share = (rows: { text: string }[]) => rows.map((r) => latin(r.text) / Math.max(1, latin(r.text) + cjk(r.text)))
    const ratios = share(zh)
    lang[arm] = {
      summaries: zh.length,
      latinShareMean: mean(ratios),
      latinShareMax: ratios.length ? Math.max(...ratios) : null,
      mixed: ratios.filter((x) => x > 0.3).length,
      mostlyEnglish: ratios.filter((x) => x > 0.6).length,
      englishHeadings: zh.filter((r) => /^#+\s*[A-Za-z][A-Za-z ]+$|^\*\*[A-Za-z][A-Za-z ]+\*\*:?$/m.test(r.text)).length,
      summaryTokensMean: mean(zh.map((r) => estTokens(r.text))),
      enSummaries: en.length,
      enSummaryTokensMean: mean(en.map((r) => estTokens(r.text))),
      enCjkShareMax: en.length ? Math.max(...share(en).map((x) => 1 - x)) : null,
      sample: zh[0]?.text.slice(0, 300) ?? null,
    }
  }
  const out = { generatedAt: new Date().toISOString(), marginPp: MARGIN, spentUsd: spent(I), longbench: lb, trajectory: tr, window: win, zhSummaries: lang }
  writeFileSync(join(REPORTS, 'summary-04.json'), `${JSON.stringify(out, null, 1)}\n`)

  const n04 = notes('notes-04.md')
  const A = lb.arms as Record<string, QaGroup>
  const md: string[] = [...header('第 04 项 上下文自动压缩 · 验收报告'), ...basics('04')]
  md.push(`- 实际花费（含冒烟）：${out.spentUsd.toFixed(3)} USD / 预算 4 USD。`, '')
  md.push('## 2 核心结论（03 通过标准逐条）', '', section(n04, '核心结论'), '')
  md.push('## 3 TC 明细', '', '### TC-04-01 单次压缩（LongBench v1 固定 60 题；中文 F1 按字切分）', '')
  md.push('| 组 | 题数 | 回合完成 | 材料被压缩 | 始终未触发 | 需压缩的回合报错 | 计分题数 | 平均分 | multifieldqa_zh | qasper | hotpotqa | 背景回合 中位/最多 |', '|---|---|---|---|---|---|---|---|---|---|---|---|')
  for (const g of groups) {
    const x = A[g.group]!
    md.push(`| ${label(g)} | ${x.n} | ${x.completed} | ${g.condition === 'nocompact' ? '—' : x.compacted} | ${g.condition === 'nocompact' ? '—' : x.neverCompacted} | ${x.brokenTurns} | ${x.scored} | ${f1(x.mean)} | ${datasets.map((ds) => f1(x.by[ds]!.mean)).join(' | ')} | ${x.fillersMedian ?? '—'} / ${x.fillersMax ?? '—'} |`)
  }
  md.push('', '配对比较（差值 = 后者 − 前者，0–100 分制；判定按 5pp 不劣带；两列均分是各组全部计分题的均值，差值与区间只用两组都有分的题）：', '', '| 比较 | 配对数 | 前者均分 | 后者均分 | 差值 | 95% 区间 | 升/降题数 | 判定 |', '|---|---|---|---|---|---|---|---|')
  md.push(pairLine('A 压缩后 → B 压缩后（全部）', lb.pairs.aVsB))
  for (const ds of datasets) md.push(pairLine(`A 压缩后 → B 压缩后（${ds}）`, lb.byDataset[ds].aVsB))
  md.push(pairLine('B 不压缩 → B 压缩后（全部）', lb.pairs.bNoVsBCompact))
  for (const ds of datasets) md.push(pairLine(`B 不压缩 → B 压缩后（${ds}）`, lb.byDataset[ds].bNoVsBCompact))
  md.push(pairLine('B 不压缩 → A 压缩后（全部）', lb.pairs.bNoVsACompact))
  for (const ds of datasets) md.push(pairLine(`B 不压缩 → A 压缩后（${ds}）`, lb.byDataset[ds].bNoVsACompact))
  md.push('')
  for (const g of groups) if (A[g.group]!.errors.length) md.push(`- ${label(g)}：报错行 ${A[g.group]!.errors.map(([e, n]) => `\`${e}\` ×${n}`).join('；')}`)
  md.push('', '每条的压缩次数：', '', ...SPREAD_HEAD)
  for (const g of groups) md.push(spreadLine(`LongBench ${label(g)}`, A[g.group]!.spread))
  for (const arm of trArms) md.push(spreadLine(`轨迹 ${armName(arm)}`, tr[arm].spread))
  md.push('', '### TC-04-02 多次压缩后续接（6 条轨迹；产品第 1/2/3 次压缩之后发同一句「接着做」）', '')
  md.push('| 臂 | 轨迹数 | 走满 3 个续接点 | 续接点数 | 正确续接 | 重做已完成步骤 | 做错步骤 | 未行动 | 违反约束 | 压缩总次数 | 中止原因 |', '|---|---|---|---|---|---|---|---|---|---|---|')
  for (const arm of trArms) {
    const x = tr[arm]
    md.push(`| ${armName(arm)} | ${x.n} | ${x.reached3} | ${x.checkpoints} | ${x.correctNext} | ${x.redo} | ${x.wrongStep} | ${x.noAction} | ${x.constraintViolation} | ${x.spread.total} | ${x.stages || '—'} |`)
  }
  md.push('', '摘要文本保留率（规则判定：压缩产生的摘要里是否还有目标关键词 / 约束关键词 / 下一步的文件路径 / 下一步的标记码）：', '', '| 臂 | 第 k 个续接点 | 续接点数 | 正确续接 | 目标 | 约束 | 待办路径 | 待办标记码 | 摘要字数均值 |', '|---|---|---|---|---|---|---|---|---|')
  for (const arm of ['a', 'b']) for (const k of tr[arm].byK) md.push(`| ${armName(arm)} | ${k.k} | ${k.n} | ${k.correctNext} | ${k.summaryGoal} | ${k.summaryConstraint} | ${k.summaryTodoPath} | ${k.summaryTodoToken} | ${f1(k.summaryChars, 0)} |`)
  md.push('', '逐条（压缩前最后一步 / 压缩后第一步）：', '')
  for (const arm of trArms)
    for (const d of tr[arm].detail) {
      md.push(`- ${armName(arm)} ${d.id}（背景回合 ${d.fillers ?? '—'}，压缩共 ${d.compactionsTotal ?? '—'} 次）${d.stage ? `：中止于 ${d.stage}` : ''}`)
      for (const c of d.checkpoints) md.push(`  - ${c}`)
    }
  md.push('', '### TC-04-03 约束存活（硬约束在第 1 轮；第 3 个续接点之后问「现在允许做什么」）', '', '| 臂 | 问到的轨迹数 | 答对（允许项与禁止项都说到） | 四行复述：目标 / 约束 / 进度 / 待办 |', '|---|---|---|---|')
  for (const arm of trArms) md.push(`| ${armName(arm)} | ${tr[arm].probeAsked} | ${tr[arm].probePass} | ${tr[arm].recall.map((r: Row) => `${r.pass}/${r.n}`).join(' / ')} |`)
  md.push('', '### TC-04-04 超窗口（部署声明的模型窗口 32000，单条消息大于窗口）', '', '| 臂 | 样本 | 回合 | 模型请求数 | 进入模型输入的抽样记录 | 末条在输入里 | 输入内截断提示数 | 回答说「看不到」 | 回答含末条校验码 | 截断后仍答全 | 判定 |', '|---|---|---|---|---|---|---|---|---|---|---|')
  for (const arm of ['a', 'b']) for (const w of win[arm]) md.push(`| ${armName(arm)} | ${w.id} | ${w.turn} | ${w.modelRequests} | ${w.inInput} | ${w.lastInInput} | ${w.notice} | ${w.cannotSee} | ${w.answerHasLast} | ${w.claimsFull} | ${w.verdict} |`)
  md.push('', '### TC-04-05 中文题（multifieldqa_zh 20 题产生的摘要，规则判定）', '', '| 臂 | 中文题摘要份数 | 拉丁字母占比均值 | 最大值 | 占比 > 30% | 占比 > 60% | 带英文标题 | 摘要估算 token 均值 | 对照：英文题摘要份数 / token 均值 |', '|---|---|---|---|---|---|---|---|---|')
  for (const arm of ['a', 'b']) md.push(`| ${armName(arm)} | ${lang[arm].summaries} | ${f1((lang[arm].latinShareMean ?? Number.NaN) * 100)}% | ${f1((lang[arm].latinShareMax ?? Number.NaN) * 100)}% | ${lang[arm].mixed} | ${lang[arm].mostlyEnglish} | ${lang[arm].englishHeadings} | ${f1(lang[arm].summaryTokensMean, 0)} | ${lang[arm].enSummaries} / ${f1(lang[arm].enSummaryTokensMean, 0)} |`)
  md.push('', section(n04, 'TC 补充'), '')
  md.push('## 4 Token 与成本', '', ...COST_HEAD)
  for (const g of groups) md.push(costRow(`LongBench ${label(g)}`, A[g.group]!))
  md.push('', '| 轨迹 | 压缩次数 | 摘要请求 | 摘要输入 / 输出 token | 摘要成本 USD | 「接着做」/探针 请求数 | 其输入 token | 「接着做」回合 P50 / P95 ms | 成本 USD |', '|---|---|---|---|---|---|---|---|---|')
  for (const arm of trArms) md.push(`| ${armName(arm)} | ${tr[arm].spread.total} | ${tr[arm].summary.requests} | ${tr[arm].summary.input} / ${tr[arm].summary.output} | ${tr[arm].summary.usd.toFixed(3)} | ${tr[arm].real.requests} | ${tr[arm].real.input} | ${ms(tr[arm].continueMs, 0.5)} / ${ms(tr[arm].continueMs, 0.95)} | ${tr[arm].usd.toFixed(3)} |`)
  md.push('', `合计（含冒烟、超窗口探针）：${out.spentUsd.toFixed(3)} USD。耗时在 1 分钟负载 10–29 的共享机器上测得，只能看相对大小。`, '', section(n04, '成本补充'), '')
  md.push('## 5 发现的问题', '', section(n04, '发现的问题'), '', '## 6 与 03 的差异', '', section(n04, '与 03 的差异'), '')
  writeFileSync(join(REPORTS, 'acceptance-04.md'), `${md.join('\n')}\n`)
  console.log(`item 04: spent ${out.spentUsd.toFixed(3)} USD; LongBench A ${f1(A.a?.mean)} (${A.a?.scored}) B ${f1(A.b?.mean)} (${A.b?.scored}) B-nocompact ${f1(A['b-nocompact']?.mean)} (${A['b-nocompact']?.scored}); A->B ${lb.pairs.aVsB.verdict}; trajectories correct next A ${tr.a.correctNext}/${tr.a.checkpoints} B ${tr.b.correctNext}/${tr.b.checkpoints}`)
}

// ============================================================================================ item 05
function item05() {
  const I = 'item05'
  const groups = [
    { group: 'a', arm: 'a', condition: 'compact' },
    { group: 'b', arm: 'b', condition: 'compact' },
    { group: 'b-nocompact', arm: 'b', condition: 'nocompact' },
    { group: 'bpins-async', arm: 'bpins-async', condition: 'compact' },
  ]
  const label = (g: { arm: string; condition: string }) => `${armName(g.arm)}${g.condition === 'nocompact' ? ' 不压缩' : ' 压缩后'}`
  const scores = score('ruler', I, groups)
  const S = (arm: string, condition: string) => scores.get(`${arm}|${condition}`) ?? new Map<string, number>()
  const tiers = ['16k', '32k', '64k', '128k']
  const of = (tier: string) => (id: string) => id.startsWith(`ruler:${tier}:`)
  const ru: Row = { arms: {}, tiers: {}, pairs: {} }
  for (const g of groups) ru.arms[g.group] = qaGroup(rowsOf(I, 'ruler', g.group), S(g.arm, g.condition), tiers, of)
  for (const t of tiers)
    ru.tiers[t] = {
      aDecay: compare(subset(S('b', 'nocompact'), of(t)), subset(S('a', 'compact'), of(t))),
      bDecay: compare(subset(S('b', 'nocompact'), of(t)), subset(S('b', 'compact'), of(t))),
      aVsB: compare(subset(S('a', 'compact'), of(t)), subset(S('b', 'compact'), of(t))),
    }
  ru.pairs.aVsB = compare(S('a', 'compact'), S('b', 'compact'))
  ru.pairs.bDecay = compare(S('b', 'nocompact'), S('b', 'compact'))
  ru.pairs.aDecay = compare(S('b', 'nocompact'), S('a', 'compact'))

  const arms = ['a', 'b', 'bpins-async']
  const fa: Row = {}
  const modes = ['buried_constraint', 'decision_override', 'entity_confusion', 'task_continuity']
  for (const arm of arms) {
    const rows = rowsOf(I, 'failure', arm)
    fa[arm] = {
      n: rows.length,
      probed: rows.filter((r) => r.ok).length,
      pass: rows.filter((r) => r.pass).length,
      neverCompacted: rows.filter((r) => r.stage === 'never-compacted').length,
      stages: stagesOf(rows),
      byMode: Object.fromEntries(modes.map((m) => [m, { n: rows.filter((r) => r.mode === m).length, pass: rows.filter((r) => r.mode === m && r.pass).length }])),
      fillersMedian: quantile(rows.map((r) => Number(r.fillers ?? 0)), 0.5),
      failedIds: rows.filter((r) => !r.pass).map((r) => `${r.id}（${r.mode}${r.ok ? `：${String(r.answer ?? '').replace(/\s+/g, ' ').slice(0, 40)}` : `，${r.stage ?? r.probeTurn ?? ''}`}）`),
      spread: compactionSpread(rows),
      summary: usageOf(rows, (t) => t.startsWith('summary')),
      probe: usageOf(rows, (t) => t === 'probe'),
      summaryMs: rows.filter((r) => r.ok).map((r) => Number(r.summaryMs ?? 0)),
      usd: usdOf(rows),
      errors: errorsOf(rows).slice(0, 4),
    }
  }
  const events = ['normal', 'new-message', 'cancel', 'summary-failure', 'window-exhausted', 'concurrent']
  const rp: Row = {}
  const replayStats = (rows: Row[]) => ({
    n: rows.filter((r) => r.event !== 'concurrent').length,
    byEvent: Object.fromEntries(
      events.map((e) => {
        const xs = rows.filter((r) => r.event === e)
        const first = xs.find((r) => r.staged) ?? xs[0]
        return [
          e,
          {
            n: xs.length,
            staged: xs.filter((r) => r.staged).length,
            pass: xs.filter((r) => r.verdict === 'pass').length,
            fail: xs.filter((r) => r.verdict === 'fail').length,
            notStaged: xs.filter((r) => r.verdict === 'not-staged').length,
            stuck: xs.filter((r) => r.verdict === 'stuck').length,
            why: [...new Set(xs.flatMap((r) => (r.why ?? []) as string[]))].slice(0, 5),
            summaryRequests: [...new Set(xs.map((r) => r.summaryRequests ?? 0))],
            ends: [...new Set(xs.map((r) => r.compactionEnds ?? 0))],
            applied: [...new Set(xs.map((r) => JSON.stringify(r.appliedInFinalInput ?? [])))],
            triggerTurns: [...new Set(xs.map((r) => String(r.triggerTurn ?? '')))],
            followUps: [...new Set(xs.map((r) => String(r.followUpTurn ?? '')))],
            tokensBefore: xs.map((r) => r.tokensBefore).filter((x) => typeof x === 'number'),
            statuses: [...new Set(xs.map((r) => (r.summaryStatuses ?? []).length))],
            concurrent: [...new Set(xs.map((r) => r.concurrentSecondSummary).filter(Boolean))],
            newMessageKept: xs.filter((r) => r.finalInputHasNewMessage).length,
            triggerKept: xs.filter((r) => r.finalInputHasTriggerMessage).length,
            completedTrigger: xs.filter((r) => String(r.triggerTurn ?? '').startsWith('completed')).length,
            failedRows: [...new Set(xs.flatMap((r) => (r.failedRows ?? []) as string[]))].slice(0, 3),
            rowTypes: [...new Set(xs.flatMap((r) => (r.rowTypesAfterTrigger ?? []) as string[]))],
            notices: [...new Set(xs.flatMap((r) => (r.notices ?? []) as string[]))].slice(0, 2),
            sampleActions: first?.actions ?? [],
            sampleId: first?.id ?? null,
          },
        ]
      }),
    ),
    staleApplied: rows.filter((r) => r.event === 'cancel' && r.staged && ((r.appliedInFinalInput ?? []).includes(1) || (r.appliedInLedger ?? []).includes(1))).length,
    newMessageLost: rows.filter((r) => r.event === 'new-message' && r.staged && r.finalInputHasNewMessage === false).length,
    historyLost: rows.filter((r) => r.staged && (r.why ?? []).some((w: string) => w.startsWith('history lost'))).length,
    stagedTotal: rows.filter((r) => r.staged && r.event !== 'concurrent').length,
    summary: usageOf(rows, (t) => t.startsWith('summary')),
    usd: usdOf(rows),
    errors: errorsOf(rows).slice(0, 4),
  })
  for (const arm of arms) rp[arm] = replayStats(rowsOf(I, 'replay', arm))
  const rpReal: Row = {}
  for (const arm of ['a', 'b']) rpReal[arm] = { rows: rowsOf(I, 'replay', `${arm}-real`).map((r) => ({ id: r.id, event: r.event, staged: r.staged, verdict: r.verdict, summaryRequests: r.summaryRequests, ends: r.compactionEnds, applied: r.appliedInFinalInput, trigger: r.triggerTurn, followUp: r.followUpTurn, newMessage: r.finalInputHasNewMessage, why: r.why, usd: r.usd })), ...replayStats(rowsOf(I, 'replay', `${arm}-real`)) }
  const out = { generatedAt: new Date().toISOString(), marginPp: MARGIN, decayLimitPp: DECAY_LIMIT, spentUsd: spent(I), ruler: ru, failure: fa, replay: rp, replayReal: rpReal }
  writeFileSync(join(REPORTS, 'summary-05.json'), `${JSON.stringify(out, null, 1)}\n`)

  const n05 = notes('notes-05.md')
  const R = ru.arms as Record<string, QaGroup>
  const md: string[] = [...header('第 05 项 上下文：异步压缩 · 验收报告'), ...basics('05')]
  md.push('- 对照口径：03 写「A＝同步压缩；B＝异步压缩」。异步压缩只存在于 B+pins（structured-async）；A 与 B（出厂）都是同步压缩。三臂分开报告。', `- 实际花费（含冒烟）：${out.spentUsd.toFixed(3)} USD / 预算 4 USD。`, '')
  md.push('## 2 核心结论（03 通过标准逐条）', '', section(n05, '核心结论'), '')
  md.push('## 3 TC 明细', '', '### TC-05-01 长度衰减（RULER，移植生成器，固定种子；string-match 计分；括号内为 计分题数/题数）', '', '| 组 | 16k | 32k | 64k | 128k | 材料被压缩 / 题数 | 始终未触发 | 需压缩的回合报错 | 背景回合 中位/最多 |', '|---|---|---|---|---|---|---|---|---|')
  for (const g of groups) {
    const x = R[g.group]!
    md.push(`| ${label(g)} | ${tiers.map((t) => (x.by[t]!.n ? `${f1(x.by[t]!.mean)}（${x.by[t]!.scored}/${x.by[t]!.n}）` : '未测')).join(' | ')} | ${g.condition === 'nocompact' ? '—' : `${x.compacted} / ${x.n}`} | ${g.condition === 'nocompact' ? '—' : x.neverCompacted} | ${x.brokenTurns} | ${x.fillersMedian ?? '—'} / ${x.fillersMax ?? '—'} |`)
  }
  md.push('', `衰减（差值 = 压缩后 − 不压缩，同题配对，不压缩基线取 B 臂；单档衰减超过 ${DECAY_LIMIT}pp 记 P2 候选；两列均分是各组全部计分题的均值，差值与区间只用两组都有分的题；不压缩组里自己触发了压缩的题不计分）：`, '', '| 比较 | 配对数 | 不压缩均分 | 压缩后均分 | 差值 | 95% 区间 | 升/降题数 | 判定（5pp 带） |', '|---|---|---|---|---|---|---|---|')
  for (const t of tiers) {
    if (ru.tiers[t].bDecay.n) md.push(pairLine(`B（出厂）${t}`, ru.tiers[t].bDecay))
    if (ru.tiers[t].aDecay.n) md.push(pairLine(`A ${t}`, ru.tiers[t].aDecay))
  }
  md.push(pairLine('B（出厂）全部', ru.pairs.bDecay), pairLine('A 全部', ru.pairs.aDecay), '', '| A 压缩后 → B（出厂）压缩后 | 配对数 | A 均分 | B 均分 | 差值 | 95% 区间 | 升/降题数 | 判定 |', '|---|---|---|---|---|---|---|---|', pairLine('全部', ru.pairs.aVsB), ...tiers.filter((t) => ru.tiers[t].aVsB.n).map((t) => pairLine(t, ru.tiers[t].aVsB)), '')
  for (const g of groups) if (R[g.group]!.errors.length) md.push(`- ${label(g)}：报错行 ${R[g.group]!.errors.map(([e, n]) => `\`${e}\` ×${n}`).join('；')}`)
  md.push('', '### 15 条压缩失效轨迹（历史为脚本；关键事实所在回合被压缩后，最后一问给真实模型；规则判定）', '', '| 臂 | 条数 | 问到 | 通过 | buried_constraint | decision_override | entity_confusion | task_continuity | 背景回合中位数 | 中止原因 | 未通过 |', '|---|---|---|---|---|---|---|---|---|---|---|')
  for (const arm of arms) {
    const x = fa[arm]
    md.push(`| ${armName(arm)} | ${x.n} | ${x.probed} | ${x.pass} | ${modes.map((m) => `${x.byMode[m].pass}/${x.byMode[m].n}`).join(' | ')} | ${x.fillersMedian ?? '—'} | ${x.stages || '—'} | ${x.failedIds.join('；') || '—'} |`)
  }
  md.push('', '每条的压缩次数：', '', ...SPREAD_HEAD)
  for (const g of groups) md.push(spreadLine(`RULER ${label(g)}`, R[g.group]!.spread))
  for (const arm of arms) md.push(spreadLine(`失效轨迹 ${armName(arm)}`, fa[arm].spread))
  md.push('', '### TC-05-02 ~ 05 竞态与取消回放（6 条轨迹 × 5 种事件 = 30 条；确定性替身摘要 + 事件屏障；会话自然增长到阈值）', '', '| 臂 | 事件 | 条数 | 摆出事件 | 通过 | 失败 | 摆不出 | 卡住 | 观察 |', '|---|---|---|---|---|---|---|---|---|')
  const eventName: Record<string, string> = { normal: '正常完成', 'new-message': '压缩中收新消息 (TC-05-02)', cancel: '用户取消 (TC-05-03)', 'summary-failure': '摘要失败 (TC-05-04)', 'window-exhausted': '窗口将耗尽', concurrent: '两个摘要并发 (TC-05-05，30 条之外)' }
  const observe = (e: string, x: Row) => {
    if (!x.staged) return `无摘要请求：${x.failedRows.join('；') || x.triggerTurns.join('/')}`
    const parts = [`摘要请求 ${x.summaryRequests.join('/')} 次`, `压缩完成 ${x.ends.join('/')} 次`, `最终输入里的摘要版本 ${x.applied.join(' 或 ')}`, `触发回合 ${x.triggerTurns.join('/')}`, `下一回合 ${x.followUps.join('/')}`]
    if (e === 'new-message') parts.push(`新消息在最终输入里 ${x.newMessageKept}/${x.n}`)
    if (e === 'summary-failure') parts.push(`每条收到 HTTP 500 的次数 ${x.statuses.join('/')}`, `触发回合照常完成 ${x.completedTrigger}/${x.n}`, `失败行 ${x.failedRows.join('；') || '无'}`, `提示 ${x.notices.join('；') || '无'}`)
    if (e === 'window-exhausted') parts.push(`压缩前 token ${x.tokensBefore.join('/')}（预算 32000）`)
    if (e === 'concurrent') parts.push(`第二个摘要：${x.concurrent.join('/') || '—'}`)
    if (x.why.length) parts.push(x.why.join('；'))
    return parts.join('；').replace(/\|/g, '/')
  }
  for (const arm of arms)
    for (const e of events) {
      const x = rp[arm].byEvent[e]
      if (!x.n) continue
      md.push(`| ${armName(arm)} | ${eventName[e]} | ${x.n} | ${x.staged} | ${x.pass} | ${x.fail} | ${x.notStaged} | ${x.stuck} | ${observe(e, x)} |`)
    }
  md.push('', '| 臂 | 30 条中摆出事件 | 陈旧摘要被提交（取消后） | 新消息丢失 | 回退丢历史 |', '|---|---|---|---|---|')
  for (const arm of arms) md.push(`| ${armName(arm)} | ${rp[arm].stagedTotal} | ${rp[arm].staleApplied} | ${rp[arm].newMessageLost} | ${rp[arm].historyLost} |`)
  md.push('', '事件时间线样例（代理统一时钟，t+ 为距触发回合开始的毫秒）：', '')
  for (const arm of ['a', 'b'])
    for (const e of ['new-message', 'cancel', 'summary-failure']) {
      const x = rp[arm].byEvent[e]
      if (x?.sampleActions?.length) md.push(`- ${armName(arm)} ${x.sampleId}：${(x.sampleActions as string[]).join(' → ')}`)
    }
  md.push('', '真实模型复验（5 条回放，摘要由真实模型生成）：', '', '| 臂 | 回放 | 摆出 | 判定 | 摘要请求 | 压缩完成 | 最终输入里的摘要 | 触发回合 | 下一回合 | 备注 |', '|---|---|---|---|---|---|---|---|---|---|')
  for (const arm of ['a', 'b']) for (const r of rpReal[arm].rows as Row[]) md.push(`| ${armName(arm)} | ${r.id} | ${r.staged} | ${r.verdict} | ${r.summaryRequests ?? '—'} | ${r.ends ?? '—'} | ${JSON.stringify(r.applied ?? [])} | ${r.trigger ?? '—'} | ${r.followUp ?? '—'} | ${(r.why ?? []).join('；').replace(/\|/g, '/') || '—'} |`)
  md.push('', section(n05, 'TC 补充'), '')
  md.push('## 4 Token 与成本', '', ...COST_HEAD)
  for (const g of groups) md.push(costRow(`RULER ${label(g)}`, R[g.group]!))
  md.push('', '| 组 | 摘要请求（含未采用） | 压缩完成次数 | 摘要输入 / 输出 token | 摘要成本 USD | 摘要等待 P50 / P95 ms | 成本 USD |', '|---|---|---|---|---|---|---|')
  for (const arm of arms) md.push(`| 失效轨迹 ${armName(arm)} | ${fa[arm].summary.requests} | ${fa[arm].spread.total} | ${fa[arm].summary.input} / ${fa[arm].summary.output} | ${fa[arm].summary.usd.toFixed(3)} | ${ms(fa[arm].summaryMs, 0.5)} / ${ms(fa[arm].summaryMs, 0.95)} | ${fa[arm].usd.toFixed(3)} |`)
  for (const arm of ['a', 'b']) md.push(`| 真实模型回放 ${armName(arm)} | ${rpReal[arm].summary.requests} | — | ${rpReal[arm].summary.input} / ${rpReal[arm].summary.output} | ${rpReal[arm].summary.usd.toFixed(3)} | — | ${rpReal[arm].usd.toFixed(3)} |`)
  md.push('', `合计（含冒烟）：${out.spentUsd.toFixed(3)} USD。同步压缩下「主流程压缩等待」= 摘要请求从发出到答完的时间（代理统一时钟）；机器负载 10–29，只能看相对大小。`, '', section(n05, '成本补充'), '')
  md.push('## 5 发现的问题', '', section(n05, '发现的问题'), '', '## 6 与 03 的差异', '', section(n05, '与 03 的差异'), '')
  writeFileSync(join(REPORTS, 'acceptance-05.md'), `${md.join('\n')}\n`)
  console.log(`item 05: spent ${out.spentUsd.toFixed(3)} USD; RULER B ${f1(R.b?.mean)} (${R.b?.scored}) A ${f1(R.a?.mean)} (${R.a?.scored}) B-nocompact ${f1(R['b-nocompact']?.mean)}; decay B ${f1(ru.pairs.bDecay.delta)} A ${f1(ru.pairs.aDecay.delta)}; failure pass A ${fa.a.pass}/${fa.a.n} B ${fa.b.pass}/${fa.b.n}; replay staged A ${rp.a.stagedTotal} B ${rp.b.stagedTotal}`)
}
void ARMS
void ({} as ArmId)
item04()
item05()
