// Summary of the τ²-bench part (TC-30-01): task success per arm, paired difference B−A with a paired
// bootstrap 95% interval, and the verdict by the rule fixed in README (non-inferiority margin 5 points).
//
//   node --import tsx tools/channel-eval/tau-summary.ts --a <tau-a.json[,more]> --b <tau-b.json[,more]> --out <tau-summary.json>
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { type Observation, pairedStats } from '../prompt-harness-eval/lib/paired-stats.ts'

const { values } = parseArgs({ options: { a: { type: 'string' }, b: { type: 'string' }, out: { type: 'string' } } })
if (!values.a || !values.b || !values.out) throw new Error('--a --b --out are required')
type Row = {
  index: number
  id: string
  reward?: number
  endReason?: string
  error?: string
  userTurns?: number
  toolCalls?: number
  costUsd?: number
  seconds?: number
}
type Run = {
  arm: string
  commit: string
  model: string
  stoppedForBudget: boolean
  usage: { costUsd: number; byRun: Record<string, { requests: number; tokens: Record<string, number>; costUsd: number }> }
  tasks: Row[]
}
// An arm run in several chunks (to alternate the arms) gives several files: --a first.json,second.json
function load(list: string): Run {
  const parts = list.split(',').map((file) => JSON.parse(readFileSync(file, 'utf8')) as Run)
  const merged = structuredClone(parts[0] as Run)
  for (const part of parts.slice(1)) {
    merged.tasks.push(...part.tasks)
    merged.stoppedForBudget ||= part.stoppedForBudget
    merged.usage.costUsd += part.usage.costUsd
    for (const [run, entry] of Object.entries(part.usage.byRun)) {
      const into = merged.usage.byRun[run]
      if (!into) merged.usage.byRun[run] = structuredClone(entry)
      else {
        into.requests += entry.requests
        into.costUsd += entry.costUsd
        for (const [kind, count] of Object.entries(entry.tokens)) into.tokens[kind] = (into.tokens[kind] ?? 0) + count
      }
    }
  }
  return merged
}
const runs = { A: load(values.a), B: load(values.b) }
const MARGIN = 0.05
const PLANNED = 10

// Scored: the conversation reached upstream's evaluator. Infrastructure failures and budget stops are not scored.
const scored = (row: Row) => row.error === undefined && row.endReason !== 'infrastructure' && row.endReason !== 'budget'
const observations = (run: Run): Observation[] =>
  run.tasks.map((row) => ({
    taskId: row.id,
    outcome: row.endReason ?? 'unknown',
    strict: scored(row) ? (row.reward === 1 ? 1 : 0) : null,
    lenient: scored(row) ? (row.reward === 1 ? 1 : 0) : null,
    scored: scored(row),
    infraFailed: !scored(row),
    blocked: false,
  })) as unknown as Observation[]
const stats = pairedStats(observations(runs.A), observations(runs.B), 'strict', true)

// Paired bootstrap over tasks, fixed seed (mulberry32), 10000 resamples.
function bootstrap(deltas: number[]): [number, number] | null {
  if (deltas.length === 0) return null
  let state = 0x30c0ffee
  const random = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const means: number[] = []
  for (let i = 0; i < 10000; i++) {
    let sum = 0
    for (let j = 0; j < deltas.length; j++) sum += deltas[Math.floor(random() * deltas.length)] as number
    means.push(sum / deltas.length)
  }
  means.sort((x, y) => x - y)
  return [means[Math.floor(0.025 * means.length)] as number, means[Math.floor(0.975 * means.length)] as number]
}
const interval = bootstrap(stats.deltas.map((row) => row.delta))
const side = (run: Run) => {
  const rows = run.tasks.filter(scored)
  const passed = rows.filter((row) => row.reward === 1).length
  return { scored: rows.length, passed, notScored: PLANNED - rows.length }
}
const a = side(runs.A)
const b = side(runs.B)
let verdict: string
if (stats.intersection === 0) verdict = '未测'
else if (interval && interval[0] >= -MARGIN) verdict = 'B 不劣于 A'
else if (interval && interval[1] < -MARGIN) verdict = 'B 劣于 A'
else verdict = '证据不足'
const pct = (x: { passed: number; scored: number }) =>
  x.scored ? `${((100 * x.passed) / x.scored).toFixed(0)}%（${x.passed}/${x.scored}）` : '—'
const detail = (x: ReturnType<typeof side>, run: Run) =>
  `任务成功率 ${pct(x)}${x.notScored > 0 ? `，计划 ${PLANNED} 题中 ${x.notScored} 题未计分` : ''}，花费 $${run.usage.costUsd.toFixed(3)}`
const byId = (run: Run) => new Map(run.tasks.map((row) => [row.id, row]))
const cell = (row: Row | undefined) =>
  !row
    ? '未测'
    : !scored(row)
      ? `未计分（${row.endReason}${row.error ? `：${row.error.slice(0, 60)}` : ''}）`
      : `${row.reward === 1 ? '成功' : '失败'}（${row.userTurns} 轮，${row.toolCalls} 次工具，${row.endReason}，$${row.costUsd}）`
const ids = [...new Set([...runs.A.tasks, ...runs.B.tasks].map((row) => row.id))]
const summary = {
  commit: runs.A.commit,
  model: runs.A.model,
  A: { ...a, verdict: a.scored ? `${a.passed}/${a.scored}` : '未测', detail: detail(a, runs.A) },
  B: { ...b, verdict: b.scored ? `${b.passed}/${b.scored}` : '未测', detail: detail(b, runs.B) },
  paired: {
    n: stats.intersection,
    meanDelta: stats.meanPairedDelta,
    gains: stats.gains,
    losses: stats.losses,
    pExact: stats.pExact,
    bootstrap95: interval,
    margin: MARGIN,
    verdict,
  },
  costUsd: runs.A.usage.costUsd + runs.B.usage.costUsd,
  usage: { A: runs.A.usage, B: runs.B.usage },
  tasks: ids.map((id) => ({ id, A: cell(byId(runs.A).get(id)), B: cell(byId(runs.B).get(id)) })),
  notes: [
    `配对 ${stats.intersection} 题：B−A 平均差 ${stats.meanPairedDelta === null ? '—' : (100 * stats.meanPairedDelta).toFixed(0)} 个百分点，配对 bootstrap 95% 区间 ${interval ? `[${(100 * interval[0]).toFixed(0)}, ${(100 * interval[1]).toFixed(0)}]` : '—'}，B 胜 ${stats.gains} / 负 ${stats.losses}；不劣边界 5 个百分点 → ${verdict}。`,
  ],
}
writeFileSync(values.out, `${JSON.stringify(summary, null, 1)}\n`)
console.log(JSON.stringify({ A: summary.A, B: summary.B, paired: summary.paired, costUsd: summary.costUsd }, null, 1))
