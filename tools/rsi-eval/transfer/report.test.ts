import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  groupReport,
  headroomTasks,
  type RunResult,
  readArm,
  recallUse,
  regressions,
  reportMarkdown,
} from './report.js'

const run = (
  task: string,
  arm: RunResult['arm'],
  rep: number,
  passed: boolean,
  extra: Partial<RunResult> = {},
): RunResult => ({
  runId: `${task}.${arm === 'frozen-recall' ? 'frozen' : arm}.r${rep}`,
  task,
  arm,
  rep,
  passed,
  ended: 'ok',
  requests: 10,
  tokens: 1000,
  cost: 0.01,
  review: { requests: 0, tokens: 0, cost: 0 },
  recall: { memory: 0, session: 0, memoryHits: 0 },
  ...extra,
})

const arm = (name: RunResult['arm'], table: Record<string, boolean[]>): RunResult[] =>
  Object.entries(table).flatMap(([task, passes]) => passes.map((p, i) => run(task, name, i + 1, p)))

describe('the transfer report', () => {
  it('chooses the headroom subset from off alone and finds regressions by majority', () => {
    const off = arm('off', {
      a: [true, true, true],
      b: [true, false, true],
      c: [false, false, false],
      d: [true, true, false],
    })
    const frozen = arm('frozen', {
      a: [false, false, true],
      b: [true, true, true],
      c: [true, false, false],
      d: [true, false, true],
    })
    expect(headroomTasks(['a', 'b', 'c', 'd'], off)).toEqual(['b', 'c', 'd'])
    // a: off passes 3/3, frozen fails 2/3. d: frozen passes 2/3. A run left out does not count.
    expect(regressions(['a', 'b', 'c', 'd'], off, frozen)).toEqual(['a'])
    // A run left out does not count: one failing frozen run of three is ended by the upstream, the other two tie.
    const withInfra = [
      run('a', 'frozen', 1, false, { excluded: 'infra' }),
      run('a', 'frozen', 2, false),
      run('a', 'frozen', 3, true),
    ]
    expect(regressions(['a'], off, withInfra)).toEqual([])
    expect(
      regressions(['a'], off, withInfra.map((r) => ({ ...r, excluded: undefined })) as RunResult[]),
    ).toEqual(['a'])
  })

  it('pairs frozen with off over tasks', () => {
    const off = arm('off', { a: [false, false], b: [true, true], c: [false, true] })
    const frozen = arm('frozen', { a: [true, true], b: [true, true], c: [true, true] })
    const g = groupReport('held-out', ['a', 'b', 'c'], { off, frozen })
    expect(g.arms.off?.passRate).toBeCloseTo(3 / 6)
    expect(g.arms.frozen?.passRate).toBe(1)
    expect(g.diffs.frozen?.pass.estimate).toBeCloseTo((1 + 0 + 0.5) / 3)
    expect(g.diffs.frozen?.pass.tasks).toBe(3)
    expect(g.regressions.frozen).toEqual([])
    const md = reportMarkdown({ groups: [g] })
    expect(md.startsWith('# RSI 冻结经验跨任务迁移评测')).toBe(true)
    expect(md).toContain('## 中文摘要')
    expect(md).toContain('| frozen | 6 | 0/0 | 100.0% (6/6)')
    // Three tasks: the summary names no significance, whatever the interval says.
    expect(md).toContain('仅 3 题，题数太少，不做显著性判断')
    expect(md).not.toContain('正向且显著')
  })

  it('counts recall tool calls and the memory_recall results that quote a seeded lesson', () => {
    const rows = [
      { type: 'tool/call', lane: 'main', data: { name: 'memory_recall', toolUseId: 'a' } },
      {
        type: 'tool/result',
        lane: 'main',
        data: {
          toolUseId: 'a',
          content: [
            {
              type: 'text',
              text: 'lesson-01.md: Always   run the whole test suite before you answer the user, every time.',
            },
          ],
        },
      },
      { type: 'tool/call', lane: 'main', data: { name: 'memory_recall', toolUseId: 'b' } },
      { type: 'tool/result', lane: 'main', data: { toolUseId: 'b', content: 'nothing found' } },
      { type: 'tool/call', lane: null, data: { name: 'session_recall', toolUseId: 'c' } },
      { type: 'tool/call', lane: 'refinement', data: { name: 'memory_recall', toolUseId: 'd' } },
    ]
    const jsonl = rows.map((r) => JSON.stringify(r)).join('\n')
    expect(
      recallUse(jsonl, ['Always run the whole test suite before you answer the user, every time.']),
    ).toEqual({
      memory: 2,
      session: 1,
      memoryHits: 1,
    })
  })
})

describe('reading runs', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rsi-transfer-report-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const write = (id: string, outcome: object, ledger: object[] = []) => {
    mkdirSync(join(root, id, 'sessions'), { recursive: true })
    const file = join(root, id, 'sessions', 's1.events.jsonl')
    writeFileSync(file, ledger.map((r) => JSON.stringify(r)).join('\n'))
    writeFileSync(
      join(root, id, 'outcome.json'),
      JSON.stringify({
        runId: id,
        sessions: [{ exitCode: 0, timedOut: false, stdoutFile: '', sessionFiles: [file] }],
        checks: [],
        ...outcome,
      }),
    )
  }

  it('passes a clean run whose checks all passed, and leaves infra-ended runs out', () => {
    const cost = (lane: string, micros: number) => ({
      type: 'cost/ledger',
      lane,
      data: { tokens: { input: 100, output: 10 }, billing: { usdMicros: micros } },
    })
    write('t.on.r1', { checks: [{ session: 0, prompt: 0, passed: true }] }, [
      cost('main', 1000),
      cost('refinement', 500),
    ])
    write('t.on.r2', { checks: [{ session: 0, prompt: 0, passed: false }] })
    write('t.on.r3', { checks: [], infraFailed: { session: 0, reason: 'QUOTA' } })
    write('u.off.r1', { checks: [{ session: 0, prompt: 0, passed: true }] })
    const runs = readArm(root, 'on')
    expect(runs.map((r) => [r.runId, r.passed, r.excluded ?? null])).toEqual([
      ['t.on.r1', true, null],
      ['t.on.r2', false, null],
      ['t.on.r3', false, 'infra'],
    ])
    expect(runs[0]).toMatchObject({
      requests: 2,
      tokens: 220,
      cost: 0.0015,
      review: { requests: 1, tokens: 110, cost: 0.0005 },
    })
  })
})
