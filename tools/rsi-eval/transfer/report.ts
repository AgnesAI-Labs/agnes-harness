// The report of the transfer evaluation: frozen lessons learnt on the dev tasks, applied to other tasks.
//
//   pnpm exec tsx tools/rsi-eval/transfer/report.ts --off <dir> --frozen <dir> [--frozen-recall <dir>] \
//     [--on <dir>] [--own-tasks <dir>] [--split <split.json>] [--revocation <revocation.json>] \
//     [--config <run-config.json>] [--appendix <notes.md>] --out <report dir>
//
// Every folder is a run-agh.ts output folder; a run is `<task>.<arm>.r<n>` in it (`frozen-recall` runs are
// frozen runs made with lessons delivered as recallable memory, kept in a folder of their own). A run
// passes when it ended cleanly and every check passed (pass@1); a timed-out, failed or capped run fails.
// Runs the upstream ended (`infraFailed`) or the host's verifier blocked are left out and counted.
//
// Groups: the held-out EvalPlus tasks (all 30), their headroom subset (held-out tasks where `off` did not
// pass every repetition; chosen from the off runs alone, never from frozen), and the own tasks. For each
// group: per arm the pass rate, requests, tokens and cost per run, and the paired difference frozen - off
// over tasks with a 95% bootstrap interval (tasks resampled; `pairedTaskBootstrap`). A regression is a task
// whose off runs pass by majority and whose frozen runs fail by majority. The dev `on` runs' cost is the
// one-time investment. The revocation check's result is copied in when given.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { sessionCostOfLedger } from '../metrics.js'
import { type Diff, pairedTaskBootstrap } from '../stats.js'
import type { RunConfig, RunOutcome } from '../types.js'
import { readSplit, SPLIT_FILE } from './evalplus.js'

export type TransferArm = 'off' | 'on' | 'frozen' | 'frozen-recall'

export type RunResult = {
  runId: string
  task: string
  arm: TransferArm
  rep: number
  /** Left out of every number: the upstream ended it, or the host's verifier blocked it. */
  excluded?: 'infra' | 'blocked'
  passed: boolean
  /** How it ended when it did not end cleanly. */
  ended: 'ok' | 'timeout' | 'failed' | 'capped'
  requests: number
  tokens: number
  cost: number
  /** The review calls (refinement lane) among the above. */
  review: { requests: number; tokens: number; cost: number }
  /** Main-lane calls of the recall tools, and of those `memory_recall` calls whose result held a lesson. */
  recall: { memory: number; session: number; memoryHits: number }
  /** Frozen runs: the memory note after seeding, per fixture. */
  note?: { bytes: number; omitted: boolean }[]
}

const RUN_ID = /^(.+)\.(on|off|oracle|frozen)\.r(\d+)$/

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (isObject(part) && typeof part.text === 'string' ? part.text : '')).join('\n')
      : ''

/**
 * Recall tool use in one session ledger (main lane): `memory_recall` and `session_recall` calls, and the
 * `memory_recall` results that quote one of `lessons` (the first 60 characters of a seeded lesson).
 */
export function recallUse(jsonl: string, lessons: readonly string[] = []): RunResult['recall'] {
  const names = new Map<string, string>()
  const recall = { memory: 0, session: 0, memoryHits: 0 }
  const probes = lessons.map((l) => l.replace(/\s+/g, ' ').trim().slice(0, 60)).filter((l) => l.length >= 20)
  for (const line of jsonl.split('\n')) {
    if (line.trim() === '') continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObject(row) || !(row.lane === null || row.lane === undefined || row.lane === 'main')) continue
    const data = isObject(row.data) ? row.data : {}
    if (row.type === 'tool/call' && typeof data.name === 'string') {
      if (typeof data.toolUseId === 'string') names.set(data.toolUseId, data.name)
      if (data.name === 'memory_recall') recall.memory++
      if (data.name === 'session_recall') recall.session++
    } else if (row.type === 'tool/result' && typeof data.toolUseId === 'string') {
      if (names.get(data.toolUseId) !== 'memory_recall') continue
      const body = text(data.content).replace(/\s+/g, ' ')
      if (probes.some((probe) => body.includes(probe))) recall.memoryHits++
    }
  }
  return recall
}

/** Reads one run of a run-agh output folder. */
export function readRun(
  dir: string,
  runId: string,
  arm: TransferArm,
  lessons: readonly string[] = [],
): RunResult {
  const match = RUN_ID.exec(runId)
  if (!match) throw new Error(`not a run id: ${runId}`)
  const outcome = JSON.parse(readFileSync(join(dir, runId, 'outcome.json'), 'utf8')) as RunOutcome
  const total = { requests: 0, tokens: 0, cost: 0, review: { requests: 0, tokens: 0, cost: 0 } }
  const recall = { memory: 0, session: 0, memoryHits: 0 }
  for (const session of outcome.sessions)
    for (const file of session.sessionFiles) {
      const local = join(dir, runId, 'sessions', file.split('/').pop() as string)
      const path = existsSync(local) ? local : file
      if (!existsSync(path)) continue
      const jsonl = readFileSync(path, 'utf8')
      const cost = sessionCostOfLedger(jsonl)
      total.requests += cost.requests
      total.tokens += cost.tokens
      total.cost += cost.cost
      total.review.requests += cost.refinement.requests
      total.review.tokens += cost.refinement.tokens
      total.review.cost += cost.refinement.cost
      const used = recallUse(jsonl, lessons)
      recall.memory += used.memory
      recall.session += used.session
      recall.memoryHits += used.memoryHits
    }
  const ended: RunResult['ended'] = outcome.capped
    ? 'capped'
    : outcome.sessions.some((s) => s.timedOut)
      ? 'timeout'
      : outcome.sessions.every((s) => s.exitCode === 0)
        ? 'ok'
        : 'failed'
  const checksPass = outcome.checks.length > 0 && outcome.checks.every((c) => c.passed)
  const note = outcome.frozenFrom?.note ? Object.values(outcome.frozenFrom.note) : undefined
  return {
    runId,
    task: match[1] as string,
    arm,
    rep: Number(match[3]),
    ...(outcome.infraFailed
      ? { excluded: 'infra' as const }
      : outcome.blocked
        ? { excluded: 'blocked' as const }
        : {}),
    passed: ended === 'ok' && checksPass,
    ended,
    ...total,
    recall,
    ...(note ? { note } : {}),
  }
}

/** Every run of `arm` in `dir` (folder names `<task>.<runArm>.r<n>`, `runArm` is `frozen` for frozen-recall). */
export function readArm(dir: string, arm: TransferArm, lessons: readonly string[] = []): RunResult[] {
  const runArm = arm === 'frozen-recall' ? 'frozen' : arm
  return readdirSync(dir)
    .filter((name) => RUN_ID.exec(name)?.[2] === runArm && existsSync(join(dir, name, 'outcome.json')))
    .sort()
    .map((name) => readRun(dir, name, arm, lessons))
}

const mean = (values: number[]): number =>
  values.length === 0 ? Number.NaN : values.reduce((sum, v) => sum + v, 0) / values.length

/** The runs of one task in one arm that count (not excluded). */
const counted = (runs: RunResult[], task: string): RunResult[] =>
  runs.filter((r) => r.task === task && r.excluded === undefined)

/** Held-out tasks where off did not pass every counted repetition: the subset frozen can improve. */
export const headroomTasks = (tasks: string[], off: RunResult[]): string[] =>
  tasks.filter((task) => {
    const runs = counted(off, task)
    return runs.length > 0 && runs.some((r) => !r.passed)
  })

const majority = (runs: RunResult[]): boolean | undefined =>
  runs.length === 0 ? undefined : runs.filter((r) => r.passed).length * 2 > runs.length

/** Tasks that off passes by majority and the other arm fails by majority (a tie is no majority). */
export const regressions = (tasks: string[], off: RunResult[], other: RunResult[]): string[] =>
  tasks.filter((task) => {
    const offRuns = counted(off, task)
    const otherRuns = counted(other, task)
    const otherFails =
      otherRuns.length > 0 && otherRuns.filter((r) => !r.passed).length * 2 > otherRuns.length
    return majority(offRuns) === true && otherFails
  })

export type ArmSummary = {
  runs: number
  excluded: { infra: number; blocked: number }
  passed: number
  passRate: number
  /** Mean over tasks of each task's pass share. */
  taskPassRate: number
  requests: number
  tokens: number
  cost: number
  recall: { memory: number; session: number; memoryHits: number }
}

export function summarize(tasks: string[], runs: RunResult[]): ArmSummary {
  const mine = runs.filter((r) => tasks.includes(r.task))
  const kept = mine.filter((r) => r.excluded === undefined)
  const perTask = tasks.map((task) => counted(runs, task)).filter((rs) => rs.length > 0)
  return {
    runs: kept.length,
    excluded: {
      infra: mine.filter((r) => r.excluded === 'infra').length,
      blocked: mine.filter((r) => r.excluded === 'blocked').length,
    },
    passed: kept.filter((r) => r.passed).length,
    passRate: kept.length ? kept.filter((r) => r.passed).length / kept.length : Number.NaN,
    taskPassRate: mean(perTask.map((rs) => rs.filter((r) => r.passed).length / rs.length)),
    requests: mean(kept.map((r) => r.requests)),
    tokens: mean(kept.map((r) => r.tokens)),
    cost: mean(kept.map((r) => r.cost)),
    recall: {
      memory: kept.reduce((s, r) => s + r.recall.memory, 0),
      session: kept.reduce((s, r) => s + r.recall.session, 0),
      memoryHits: kept.reduce((s, r) => s + r.recall.memoryHits, 0),
    },
  }
}

/** frozen - off over tasks, for one per-run value. */
export const pairedDiff = (
  tasks: string[],
  off: RunResult[],
  other: RunResult[],
  value: (r: RunResult) => number,
): Diff =>
  pairedTaskBootstrap(
    tasks.map((task) => ({
      taskId: task,
      on: counted(other, task).map(value),
      off: counted(off, task).map(value),
    })),
  )

export type GroupReport = {
  name: string
  tasks: string[]
  arms: Partial<Record<TransferArm, ArmSummary>>
  /** Per compared arm (frozen, frozen-recall): the paired differences from off. */
  diffs: Partial<Record<TransferArm, { pass: Diff; requests: Diff; tokens: Diff; cost: Diff }>>
  regressions: Partial<Record<TransferArm, string[]>>
}

export function groupReport(
  name: string,
  tasks: string[],
  arms: Partial<Record<TransferArm, RunResult[]>>,
): GroupReport {
  const off = arms.off ?? []
  const report: GroupReport = { name, tasks, arms: {}, diffs: {}, regressions: {} }
  for (const [arm, runs] of Object.entries(arms) as [TransferArm, RunResult[]][]) {
    report.arms[arm] = summarize(tasks, runs)
    if (arm === 'off' || arm === 'on') continue
    report.diffs[arm] = {
      pass: pairedDiff(tasks, off, runs, (r) => (r.passed ? 1 : 0)),
      requests: pairedDiff(tasks, off, runs, (r) => r.requests),
      tokens: pairedDiff(tasks, off, runs, (r) => r.tokens),
      cost: pairedDiff(tasks, off, runs, (r) => r.cost),
    }
    report.regressions[arm] = regressions(tasks, off, runs)
  }
  return report
}

const pct = (x: number): string => (Number.isNaN(x) ? 'n/a' : `${(x * 100).toFixed(1)}%`)
const num = (x: number, digits = 0): string => (Number.isNaN(x) ? 'n/a' : x.toFixed(digits))
const diffText = (d: Diff, f: (x: number) => string): string =>
  d.tasks === 0 ? 'n/a' : `${f(d.estimate)} [${f(d.ci95[0])}, ${f(d.ci95[1])}] over ${d.tasks} tasks`
const signedPct = (x: number): string => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)} pp`
const signed = (digits: number) => (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(digits)}`

/** What `agh/revocation.ts` writes: the main path's steps and the matrix of revocation path by way back in. */
export type RevocationResult = {
  steps?: { step: string; pass: boolean; evidence?: unknown }[]
  matrix?: Record<string, { channels?: Record<string, { held: boolean | null }>; error?: string }>
}

const CHANNEL_NAMES: Record<string, string> = {
  note: '下一会话注入',
  session_recall: 'session_recall',
  memory_recall: 'memory_recall',
  'repeat-save': '再次保存',
}

/** The revocation result as Markdown lines: the steps, then the matrix (held / LEAKED). */
export function revocationMarkdown(r: RevocationResult): string[] {
  const lines = ['## Misuse revocation check', '']
  for (const s of r.steps ?? []) lines.push(`- ${s.step}: ${s.pass ? 'pass' : 'FAIL'}`)
  const paths = Object.entries(r.matrix ?? {})
  if (paths.length) {
    const channels = Object.keys(CHANNEL_NAMES)
    lines.push(
      '',
      `| revocation path | ${channels.join(' | ')} |`,
      `| --- |${channels.map(() => ' --- |').join('')}`,
    )
    for (const [path, result] of paths)
      lines.push(
        `| ${path}${result.error ? ` (error: ${result.error})` : ''} | ${channels
          .map((c) => {
            const held = result.channels?.[c]?.held
            return held === true ? 'held' : held === false ? 'LEAKED' : 'n/a'
          })
          .join(' | ')} |`,
      )
  }
  return [...lines, '']
}

/** One line of the Chinese summary: the main path, then which paths hold against every way back in. */
const revocationSummary = (r: RevocationResult): string => {
  const steps = r.steps ?? []
  const ok = steps.length > 0 && steps.every((s) => s.pass)
  const paths = Object.entries(r.matrix ?? {})
  const holding = paths.filter(([, p]) => Object.values(p.channels ?? {}).every((c) => c.held === true))
  const leaks = paths.flatMap(([path, p]) =>
    Object.entries(p.channels ?? {})
      .filter(([, c]) => c.held === false)
      .map(([c]) => `${path}→${CHANNEL_NAMES[c] ?? c}`),
  )
  return `- 误用撤回检查：主路径（保存→进入上下文→记忆页撤回→下一会话不再出现→再次保存被拒 user-revoked）${ok ? '全部通过' : '未全部通过'}；${paths.length} 种撤回方式中 ${holding.length} 种对所有回流渠道都守住${leaks.length ? `；泄漏：${leaks.join('，')}` : ''}。`
}

export type TransferReport = {
  model?: string
  groups: GroupReport[]
  investment?: { runs: number; requests: number; tokens: number; cost: number; review: RunResult['review'] }
  pool?: Record<string, unknown>
  notes?: { runs: number; omitted: number; maxBytes: number }
  revocation?: RevocationResult
}

/** Fewer tasks than this: the summary gives no significance verdict. */
export const MIN_TASKS_FOR_INTERVAL = 5

const verdict = (g: GroupReport, arm: TransferArm): string => {
  const d = g.diffs[arm]?.pass
  if (!d || d.tasks === 0) return '无数据'
  // A bootstrap over a handful of tasks has an interval that says nothing; give the point estimate only.
  if (d.tasks < MIN_TASKS_FOR_INTERVAL)
    return `点估计 ${signedPct(d.estimate)}；仅 ${d.tasks} 题，题数太少，不做显著性判断`
  if (d.ci95[0] > 0) return `正向且显著（${signedPct(d.estimate)}，95% CI 不含 0）`
  // Means of thirds do not cancel exactly in floating point: a difference below 0.05 pp shows as +0.0.
  if (d.estimate > 5e-4) return `点估计为正（${signedPct(d.estimate)}），但 95% CI 含 0，不显著`
  if (d.ci95[1] < 0) return `负向且显著（${signedPct(d.estimate)}）`
  return `未见提升（${signedPct(d.estimate)}，95% CI 含 0）`
}

/** The report as Markdown, Chinese summary first. */
export function reportMarkdown(r: TransferReport): string {
  const lines: string[] = []
  const compared = (['frozen', 'frozen-recall'] as TransferArm[]).filter((arm) =>
    r.groups.some((g) => g.arms[arm] !== undefined),
  )
  lines.push('# RSI 冻结经验跨任务迁移评测（W2-14）', '')
  lines.push('## 中文摘要', '')
  for (const g of r.groups)
    for (const arm of compared) {
      const a = g.arms[arm]
      const off = g.arms.off
      if (!a || !off) continue
      lines.push(
        `- ${g.name}（${g.tasks.length} 题）：off 通过率 ${pct(off.passRate)}，${arm} ${pct(a.passRate)}；配对差 ${arm}−off：${verdict(g, arm)}；回退 ${g.regressions[arm]?.length ?? 0} 题${g.regressions[arm]?.length ? `（${g.regressions[arm]?.join(', ')}）` : ''}。`,
      )
    }
  if (r.investment)
    lines.push(
      `- 一次性投入（dev ${r.investment.runs} 次 on 运行）：${r.investment.requests} 次请求，${r.investment.tokens} tokens，$${r.investment.cost.toFixed(4)}（其中复盘 ${r.investment.review.requests} 次请求）。`,
    )
  if (r.notes)
    lines.push(
      `- 记忆注入上限：${r.notes.runs} 次 frozen 运行中 ${r.notes.omitted} 次被截断（注入最大 ${r.notes.maxBytes} 字节）。`,
    )
  if (r.revocation) lines.push(revocationSummary(r.revocation))
  lines.push('')
  if (r.model) lines.push(`Model: ${r.model}`, '')
  for (const g of r.groups) {
    lines.push(`## ${g.name} (${g.tasks.length} tasks)`, '')
    lines.push(
      '| arm | runs | excluded (infra/blocked) | pass rate | task pass rate | requests/run | tokens/run | cost/run | memory_recall calls (lesson hits) | session_recall calls |',
    )
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
    for (const [arm, s] of Object.entries(g.arms) as [TransferArm, ArmSummary][])
      lines.push(
        `| ${arm} | ${s.runs} | ${s.excluded.infra}/${s.excluded.blocked} | ${pct(s.passRate)} (${s.passed}/${s.runs}) | ${pct(s.taskPassRate)} | ${num(s.requests, 1)} | ${num(s.tokens)} | $${num(s.cost, 4)} | ${s.recall.memory} (${s.recall.memoryHits}) | ${s.recall.session} |`,
      )
    lines.push('')
    for (const [arm, d] of Object.entries(g.diffs) as [
      TransferArm,
      NonNullable<GroupReport['diffs']['frozen']>,
    ][]) {
      lines.push(`Paired ${arm} - off (95% bootstrap interval over tasks):`, '')
      lines.push(`- pass rate: ${diffText(d.pass, signedPct)}`)
      lines.push(`- requests/run: ${diffText(d.requests, signed(1))}`)
      lines.push(`- tokens/run: ${diffText(d.tokens, signed(0))}`)
      lines.push(`- cost/run: ${diffText(d.cost, signed(4))}`)
      lines.push(
        `- regressions (off passes by majority, ${arm} fails by majority): ${g.regressions[arm]?.length ? g.regressions[arm]?.join(', ') : 'none'}`,
        '',
      )
    }
  }
  if (r.pool) lines.push('## Frozen pool', '', '```json', JSON.stringify(r.pool, null, 2), '```', '')
  if (r.revocation) lines.push(...revocationMarkdown(r.revocation))
  return `${lines.join('\n')}\n`
}

async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      off: { type: 'string' },
      frozen: { type: 'string' },
      'frozen-recall': { type: 'string' },
      on: { type: 'string' },
      'own-tasks': { type: 'string' },
      split: { type: 'string', default: SPLIT_FILE },
      revocation: { type: 'string' },
      /** A Markdown file appended as is: the reader's own analysis of the numbers (proposals, caveats). */
      appendix: { type: 'string' },
      config: { type: 'string' },
      out: { type: 'string' },
    },
  })
  if (!values.off || !values.out) throw new Error('--off <dir> and --out <dir> are required')
  const split = readSplit(values.split)
  const poolFile = values.frozen ? join(values.frozen, 'frozen-pool.json') : undefined
  const pool =
    poolFile && existsSync(poolFile)
      ? (JSON.parse(readFileSync(poolFile, 'utf8')) as Record<string, unknown> & { paragraphs?: string[] })
      : undefined
  const lessons = pool?.paragraphs ?? []
  const arms: Partial<Record<TransferArm, RunResult[]>> = { off: readArm(values.off, 'off') }
  if (values.frozen) arms.frozen = readArm(values.frozen, 'frozen', lessons)
  if (values['frozen-recall'])
    arms['frozen-recall'] = readArm(values['frozen-recall'], 'frozen-recall', lessons)
  const ownTasks = values['own-tasks']
    ? readdirSync(values['own-tasks'])
        .filter((name) => existsSync(join(values['own-tasks'] as string, name, 'task.json')))
        .sort()
    : []
  const headroom = headroomTasks(split.heldOut, arms.off ?? [])
  const groups = [
    groupReport('Held-out EvalPlus', split.heldOut, arms),
    groupReport('Held-out headroom subset (off below 100%)', headroom, arms),
    ...(ownTasks.length ? [groupReport('Own high-frequency tasks', ownTasks, arms)] : []),
  ]
  let investment: TransferReport['investment']
  if (values.on) {
    const on = readArm(values.on, 'on').filter((r) => split.dev.includes(r.task))
    groups.push(groupReport('Dev EvalPlus (learning runs)', split.dev, { off: arms.off ?? [], on }))
    investment = {
      runs: on.length,
      requests: on.reduce((s, r) => s + r.requests, 0),
      tokens: on.reduce((s, r) => s + r.tokens, 0),
      cost: on.reduce((s, r) => s + r.cost, 0),
      review: {
        requests: on.reduce((s, r) => s + r.review.requests, 0),
        tokens: on.reduce((s, r) => s + r.review.tokens, 0),
        cost: on.reduce((s, r) => s + r.review.cost, 0),
      },
    }
  }
  const frozenNotes = [...(arms.frozen ?? []), ...(arms['frozen-recall'] ?? [])].filter((r) => r.note)
  const cfg = values.config ? (JSON.parse(readFileSync(values.config, 'utf8')) as RunConfig) : undefined
  const report: TransferReport = {
    ...(cfg ? { model: `${cfg.model} via ${cfg.provider} (${cfg.api})` } : {}),
    groups,
    ...(investment ? { investment } : {}),
    ...(pool ? { pool: { ...pool, paragraphs: `${lessons.length} paragraphs` } } : {}),
    ...(frozenNotes.length
      ? {
          notes: {
            runs: frozenNotes.length,
            omitted: frozenNotes.filter((r) => r.note?.some((n) => n.omitted)).length,
            maxBytes: Math.max(...frozenNotes.flatMap((r) => r.note?.map((n) => n.bytes) ?? [0])),
          },
        }
      : {}),
    ...(values.revocation
      ? { revocation: JSON.parse(readFileSync(values.revocation, 'utf8')) as RevocationResult }
      : {}),
  }
  const out = resolve(values.out)
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'transfer-report.json'), `${JSON.stringify(report, null, 2)}\n`)
  const markdown = `${reportMarkdown(report)}${values.appendix ? `\n${readFileSync(values.appendix, 'utf8')}` : ''}`
  writeFileSync(join(out, 'transfer-report.md'), markdown)
  console.log(markdown)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
