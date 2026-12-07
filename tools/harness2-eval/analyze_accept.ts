import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { type Diff, pairedTaskBootstrap } from '../rsi-eval/stats.ts'

export type Row = {
  task: string
  role?: string
  arm?: string
  score: { raw_score?: number | null; all_pass?: boolean; n_passed?: number; n_criteria?: number } | null
  tokens?: { input: number; output: number; cacheRead: number; [key: string]: number } | null
  cost_usd?: number | null
  error?: string | null
  result?: { reason?: string | null; [key: string]: unknown } | null
  [key: string]: unknown
}

type Lists = { acceptance: string[]; acceptance_roles: Record<string, string> }
type Leak = {
  near_duplicates: string[]
  same_repo: { acceptance: string; test_only_repo: boolean; [key: string]: unknown }[]
}
type Input = { a: Row[]; b: Row[]; aRerun: Row[]; lists: Lists; leak?: Leak }
type Pair = { task: string; role: string; off: number; on: number; diff: number }
type Summary = { tasks: number; estimate: number | null; ci95: Diff['ci95'] | null; perTask: Pair[] }
type Verdict = 'pass' | 'positive-direction' | 'fail'

const arms = ['a', 'b', 'aRerun'] as const
const armNames = { a: '阶段 0 A', b: 'B', aRerun: 'A 重跑' }
const unscoredLimit = 0.1
const flipThreshold = 0.05
const costLimit = 1.3
// USD per 1M tokens (the Stage 0 report's assumed deepseek prices), for rows without cost_usd.
const prices = { input: 0.27, output: 1.1, cacheRead: 0.07 }
const costOf = (row: Row | undefined): number | null => {
  if (!row) return null
  if (finite(row.cost_usd)) return row.cost_usd
  const t = row.tokens
  if (!t) return null
  return (t.input * prices.input + t.output * prices.output + t.cacheRead * prices.cacheRead) / 1e6
}
const finite = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value)
const mean = (values: number[]): number | null =>
  values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length
const containsZero = (ci: Summary['ci95']): boolean => ci !== null && ci[0] <= 0 && ci[1] >= 0
const scoreOf = (row: Row | undefined): number | null => {
  const value = row?.score?.raw_score
  return finite(value) ? value : null
}

function summarize(perTask: Pair[], minTasksForCi = 1): Summary {
  if (perTask.length < minTasksForCi) {
    return { tasks: perTask.length, estimate: mean(perTask.map(({ diff }) => diff)), ci95: null, perTask }
  }
  const { tasks, estimate, ci95 } = pairedTaskBootstrap(
    perTask.map(({ task, on, off }) => ({ taskId: task, on: [on], off: [off] })),
    10_000,
    1,
  )
  return { tasks, estimate, ci95, perTask }
}

function armStats(rows: Row[], byTask: Map<string, Row>) {
  const tasks = rows.filter((row) => scoreOf(row) === null).map((row) => row.task)
  const share = rows.length ? tasks.length / rows.length : null
  // AGH killed (exit 137, e.g. the Docker VM out of memory) or no result at all is infra, even when the
  // verifier still scored the partial workspace.
  const infra = rows.flatMap(({ task, error, result, exit_code: exitCode }) => {
    const reason = result?.reason ?? null
    const exit = exitCode === undefined || exitCode === null ? null : String(exitCode)
    const killed = exit !== null && exit !== '0'
    if (!error && reason === 'completed' && !killed) return []
    if (!error && reason === null && exit === null) return []
    return [{ task, error: redactPaths(error ?? '') + (killed ? ` agent exit ${exit}` : ''),
      reason: reason === null ? null : redactPaths(reason) }]
  })
  const latest = [...byTask.values()]
  const meanToken = (key: 'input' | 'output' | 'cacheRead') => mean(latest.map((row) => row.tokens?.[key]).filter(finite))
  return {
    unscored: {
      rows: rows.length, count: tasks.length, share, tasks,
      gate: { value: share, threshold: unscoredLimit, pass: share !== null && share <= unscoredLimit },
    },
    infra,
    cost: {
      meanCostUsd: mean(latest.map((row) => costOf(row)).filter(finite)),
      meanTokens: { input: meanToken('input'), output: meanToken('output'), cacheRead: meanToken('cacheRead') },
    },
  }
}

const redactPaths = (message: string): string =>
  message.replace(/(?<![\w./\\])(?:file:\/\/|[a-z]:[\\/]|\\\\|\/)[^\s"'`<>|)\],;]*/gi, '[路径]')

export function analyze(input: Input): Result {
  const { acceptance, acceptance_roles: roles } = input.lists
  const accepted = new Set(acceptance)
  const index = (arm: (typeof arms)[number]) => {
    const rows = input[arm].filter(({ task }) => accepted.has(task))
    // The acceptance runner appends retries and uses the latest row for each task.
    const byTask = new Map(rows.map((row) => [row.task, row]))
    return { byTask, ...armStats(rows, byTask) }
  }
  const data = { a: index('a'), b: index('b'), aRerun: index('aRerun') }
  const pairWithA = (arm: 'b' | 'aRerun'): Pair[] => acceptance.flatMap((task) => {
    const off = scoreOf(data.a.byTask.get(task))
    const on = scoreOf(data[arm].byTask.get(task))
    if (off === null || on === null) return []
    return [{ task, role: roles[task] ?? '未知', off, on, diff: on - off }]
  })
  const main = summarize(pairWithA('b'))
  const paired = new Set(main.perTask.map(({ task }) => task))
  const excludedTasks = acceptance.filter((task) => !paired.has(task))
  const lower = main.ci95?.[0] ?? null
  const mainPass = lower !== null && lower > 0
  const verdict: Verdict | null = main.estimate === null ? null
    : mainPass ? 'pass' : main.estimate > 0 && containsZero(main.ci95) ? 'positive-direction' : 'fail'
  const byRole = Object.fromEntries([...new Set(acceptance.map((task) => roles[task] ?? '未知'))].map((role) =>
    [role, summarize(main.perTask.filter((pair) => pair.role === role), 3)]))

  const leak = input.leak
  const testOnly = new Set(leak?.same_repo.filter((row) => row.test_only_repo).map((row) => row.acceptance))
  const nearDuplicates = new Set(leak?.near_duplicates)
  const subsets = leak ? {
    testOnlyRepo: summarize(main.perTask.filter(({ task }) => testOnly.has(task)), 3),
    withoutNearDuplicates: summarize(main.perTask.filter(({ task }) => !nearDuplicates.has(task)), 3),
  } : null

  const regressions = main.perTask.filter(({ diff }) => diff < 0).map(({ task, role, off, on, diff }) =>
    ({ task, role, a: off, b: on, diff }))
  const aa = summarize(pairWithA('aRerun'))
  const flips = aa.perTask.flatMap(({ task, role, off, on, diff }) => {
    const stage0 = data.a.byTask.get(task)?.score?.all_pass
    const rerun = data.aRerun.byTask.get(task)?.score?.all_pass
    const allPassChanged = typeof stage0 === 'boolean' && typeof rerun === 'boolean' && stage0 !== rerun
    // Decimal score differences at the threshold can round down in binary.
    if (Math.abs(diff) + Number.EPSILON < flipThreshold && !allPassChanged) return []
    return [{ task, role, a: off, rerun: on, diff, allPassChanged }]
  })
  const regressionLimit = flips.length * 2 + 1
  const pairedMeanCost = (arm: 'a' | 'b') => {
    const values = main.perTask.map(({ task }) => costOf(data[arm].byTask.get(task))).filter(finite)
    return values.length === main.tasks ? mean(values) : null
  }
  const aCost = pairedMeanCost('a')
  const bCost = pairedMeanCost('b')
  const ratio = aCost !== null && aCost > 0 && bCost !== null ? bCost / aCost : null
  const voidReasons = arms.flatMap((arm) => {
    const { count, rows, share } = data[arm].unscored
    return share !== null && share > unscoredLimit ? [`${armNames[arm]} 未评分 ${count}/${rows}，超过 10%`] : []
  })
  return {
    void: voidReasons.length > 0, voidReasons, verdict, main, excludedTasks, byRole, subsets,
    regressions, aa, flips, flipThreshold,
    cost: { a: data.a.cost, b: data.b.cost, aRerun: data.aRerun.cost, paired: { aCost, bCost } },
    unscored: { a: data.a.unscored, b: data.b.unscored, aRerun: data.aRerun.unscored },
    infra: { a: data.a.infra, b: data.b.infra, aRerun: data.aRerun.infra },
    gates: {
      main: { value: lower, threshold: 0, pass: mainPass },
      regressions: { value: regressions.length, threshold: regressionLimit, pass: regressions.length <= regressionLimit },
      aa: { value: aa.ci95, threshold: 0, pass: containsZero(aa.ci95) },
      cost: { value: ratio, threshold: costLimit, pass: ratio !== null && ratio <= costLimit + 4 * Number.EPSILON },
    },
  }
}

type ArmStats = ReturnType<typeof armStats>
type Arm = (typeof arms)[number]
type Gate<T> = { value: T; threshold: number; pass: boolean }
export type Result = {
  void: boolean; voidReasons: string[]; verdict: Verdict | null; main: Summary; excludedTasks: string[]
  byRole: Record<string, Summary>; subsets: Record<'testOnlyRepo' | 'withoutNearDuplicates', Summary> | null
  regressions: { task: string; role: string; a: number; b: number; diff: number }[]
  aa: Summary; flips: { task: string; role: string; a: number; rerun: number; diff: number; allPassChanged: boolean }[]
  flipThreshold: number
  cost: Record<Arm, ArmStats['cost']> & { paired: { aCost: number | null; bCost: number | null } }
  unscored: Record<Arm, ArmStats['unscored']>; infra: Record<Arm, ArmStats['infra']>
  gates: { main: Gate<number | null>; regressions: Gate<number>; aa: Gate<Summary['ci95']>; cost: Gate<number | null> }
}

const fixed = (value: number | null, digits = 3): string => value === null ? '—' : value.toFixed(digits)
const interval = (ci: Summary['ci95']): string => ci ? `[${ci.map((value) => fixed(value)).join(', ')}]` : '—'
const gateStatus = (gate: Gate<unknown>): string => gate.value === null ? '无法判定' : gate.pass ? '通过' : '未通过'
const verdictLabels = { pass: '通过', 'positive-direction': '方向为正', fail: '未通过' }
const cell = (value: string | number): string => String(value).replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ')

function table(title: string, headings: string[], rows: (string | number)[][]): string {
  const line = (values: (string | number)[]) => `| ${values.map(cell).join(' | ')} |`
  const body = rows.length ? rows : [headings.map((_, index) => index === 0 ? '无' : '—')]
  return [`## ${title}`, '', line(headings), line(headings.map(() => '---')), ...body.map(line)].join('\n')
}

function markdown(result: Result): string {
  const { main, gates, aa, subsets, cost, unscored, infra } = result
  const diffCells = ({ tasks, estimate, ci95 }: Summary) => [tasks, fixed(estimate), interval(ci95)]
  const diffHeadings = ['配对数', '平均分差', '95% CI']
  return [
    '# #26 冻结验收分析',
    ...(result.void ? [`**本轮作废** · ${result.voidReasons.join('、')}`] : []),
    '门禁按原始精度判定。',
    table('主结论（B − A）', [...diffHeadings, '判定'], [
      [...diffCells(main), result.verdict === null ? '无法判定' : verdictLabels[result.verdict]],
    ]),
    table('按角色', ['角色', ...diffHeadings, '逐题分差'], Object.entries(result.byRole).map(([role, summary]) => [
      role, ...diffCells(summary), summary.perTask.map(({ task, diff }) => `${task} (${fixed(diff)})`).join('、') || '—',
    ])),
    table('子集', ['子集', ...diffHeadings], subsets ? [
      ['仅测试集仓库', ...diffCells(subsets.testOnlyRepo)],
      ['剔除近重复', ...diffCells(subsets.withoutNearDuplicates)],
    ] : [['未提供泄露检查', '—', '—', '—']]),
    table('回退样本', ['任务', '角色', 'A', 'B', '分差'], result.regressions.map(({ task, role, a, b, diff }) =>
      [task, role, fixed(a), fixed(b), fixed(diff)])),
    `回退门禁 ${gates.regressions.value} ≤ ${gates.regressions.threshold} · ${gateStatus(gates.regressions)}`,
    table('A/A 与翻转', [...diffHeadings, '含 0 门禁', '翻转数'], [
      [...diffCells(aa), gateStatus(gates.aa), result.flips.length],
    ]),
    table('翻转样本', ['任务', '角色', '阶段 0 A', 'A 重跑', '分差', '全对状态变化'], result.flips.map(
      ({ task, role, a, rerun, diff, allPassChanged }) =>
        [task, role, fixed(a), fixed(rerun), fixed(diff), allPassChanged ? '是' : '否'],
    )),
    table('成本（每题均值）', ['组别', '费用（美元）', '输入 token', '输出 token', '缓存读取 token'], arms.map((arm) => {
      const { meanCostUsd, meanTokens } = cost[arm]
      return [armNames[arm], fixed(meanCostUsd, 4), ...Object.values(meanTokens).map((value) => fixed(value, 1))]
    })),
    `配对成本 B/A 为 ${fixed(gates.cost.value)}，门槛 ≤ ${gates.cost.threshold} · ${gateStatus(gates.cost)}`,
    table('未评分', ['组别', '未评分数 / 行数', '占比', '任务'], arms.map((arm) => {
      const { count, rows, share, tasks } = unscored[arm]
      return [armNames[arm], `${count}/${rows}`, share === null ? '—' : `${fixed(share * 100, 1)}%`, tasks.join('、') || '—']
    })),
    ...(result.excludedTasks.length ? [`B/A 未配对任务 · ${result.excludedTasks.join('、')}`] : []),
    table('基础设施失败候选', ['组别', '任务', '结束原因', '错误'], arms.flatMap((arm) => infra[arm].map(
      ({ task, reason, error }) => [armNames[arm], task, reason ?? '—', error || '—'],
    ))),
  ].join('\n\n') + '\n'
}

const round = (value: number | null, digits = 3): number | null => value === null ? null : Number(value.toFixed(digits))

function jsonReport(result: Result): string {
  const { gates } = result
  const scores = new Set(['estimate', 'off', 'on', 'a', 'b', 'rerun', 'diff'])
  const dollars = new Set(['meanCostUsd', 'aCost', 'bCost'])
  return JSON.stringify({ ...result, gates: { ...gates, main: { ...gates.main, value: round(gates.main.value) } } },
    (key, value: unknown) => {
      if ((key === 'ci95' || key === 'value') && Array.isArray(value)) return value.map((score) => round(score))
      if (typeof value === 'number' && scores.has(key)) return round(value)
      if (typeof value === 'number' && dollars.has(key)) return round(value, 4)
      return value
    }, 2) + '\n'
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T
const readRows = (file: string): Row[] => readFileSync(file, 'utf8').split('\n')
  .filter((line) => line.trim()).map((line) => JSON.parse(line) as Row)

function cli(): void {
  const { values } = parseArgs({ options: {
    b: { type: 'string' }, a: { type: 'string' }, 'a-rerun': { type: 'string' },
    lists: { type: 'string' }, leak: { type: 'string' }, out: { type: 'string' },
  } })
  const { a, b, 'a-rerun': aRerun, lists, leak, out } = values
  if (!a || !b || !aRerun || !lists || !out) {
    throw new Error('用法：analyze_accept.ts --a FILE --b FILE --a-rerun FILE --lists FILE [--leak FILE] --out DIR')
  }
  const result = analyze({ a: readRows(a), b: readRows(b), aRerun: readRows(aRerun), lists: readJson<Lists>(lists),
    ...(leak ? { leak: readJson<Leak>(leak) } : {}),
  })
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'accept-analysis.json'), jsonReport(result))
  writeFileSync(join(out, 'accept-analysis.md'), markdown(result))
  const status = result.void ? '作废' : result.verdict === null ? '无法判定' : verdictLabels[result.verdict]
  console.log(`#26 冻结验收 · ${status} · B−A ${fixed(result.main.estimate)} · 95% CI ${interval(result.main.ci95)} · 配对 ${result.main.tasks} 题`)
}

if (import.meta.main) cli()
