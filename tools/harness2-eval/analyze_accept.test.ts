import { expect, it } from 'vitest'
import { analyze, type Row } from './analyze_accept.ts'

function fixture() {
  const acceptance = Array.from({ length: 10 }, (_, index) => `t${index + 1}`)
  const acceptance_roles = Object.fromEntries(acceptance.map((task, index) => [task, `role${Math.floor(index / 2)}`]))
  const rows = (score: number, cost: number): Row[] => acceptance.map((task) => ({
    task, score: { raw_score: score, all_pass: false }, cost_usd: cost,
    tokens: { input: 100, output: 30, cacheRead: 60 }, error: '', result: { reason: 'completed' },
  }))
  return { lists: { acceptance, acceptance_roles }, a: rows(0.5, 0.2), b: rows(0.75, 0.24), aRerun: rows(0.5, 0.2).slice(0, 5) }
}

it('passes with a strictly positive paired CI and reports role and leak subsets', () => {
  const result = analyze({ ...fixture(), leak: {
    near_duplicates: ['t1'],
    same_repo: [{ acceptance: 't2', test_only_repo: true }, { acceptance: 't3', test_only_repo: false }],
  } })
  expect(result.verdict).toBe('pass')
  expect(result.main).toMatchObject({ tasks: 10, estimate: 0.25 })
  expect(result.main.ci95?.[0]).toBeGreaterThan(0)
  expect(result.byRole.role0).toMatchObject({ tasks: 2, estimate: 0.25, ci95: null, perTask: [
    { task: 't1', diff: 0.25 }, { task: 't2', diff: 0.25 },
  ] })
  expect(result.subsets).toMatchObject({ testOnlyRepo: { tasks: 1, ci95: null }, withoutNearDuplicates: { tasks: 9 } })
  expect(result.gates.aa).toEqual({ value: [0, 0], threshold: 0, pass: true })
})

it('excludes and lists one unscored B row without voiding the run', () => {
  const input = fixture()
  input.b[0]!.score = null
  input.b[0]!.result = { reason: 'timeout' }
  const result = analyze(input)
  expect(result.void).toBe(false)
  expect(result.unscored.b).toMatchObject({ count: 1, share: 0.1, tasks: ['t1'] })
  expect(result.excludedTasks).toEqual(['t1'])
  expect(result.main).toMatchObject({ tasks: 9, estimate: 0.25 })
  expect(result.infra.b).toMatchObject([{ task: 't1', reason: 'timeout' }])
})

it('voids the run when two of ten B rows lack a score', () => {
  const input = fixture()
  input.b[0]!.score = null
  input.b[1]!.score = { all_pass: false }
  const result = analyze(input)
  expect(result.void).toBe(true)
  expect(result.voidReasons).toHaveLength(1)
  expect(result.unscored.b.gate).toEqual({ value: 0.2, threshold: 0.1, pass: false })
})

it('lists a regression and counts flips at the score threshold or on all-pass changes', () => {
  const input = fixture()
  input.b[1]!.score = { raw_score: 0.25 }
  input.aRerun[0]!.score = { raw_score: 0.45, all_pass: false }
  input.aRerun[1]!.score = { raw_score: 0.5, all_pass: true }
  const result = analyze(input)
  expect(result.regressions).toEqual([{ task: 't2', role: 'role0', a: 0.5, b: 0.25, diff: -0.25 }])
  expect(result.flips).toMatchObject([{ task: 't1', allPassChanged: false }, { task: 't2', allPassChanged: true }])
  expect(result.gates.regressions).toEqual({ value: 1, threshold: 5, pass: true })
})

it('computes arm means and the cost ratio over score pairs', () => {
  const input = fixture()
  input.b[0]!.score = null
  input.b[0]!.cost_usd = 2
  const result = analyze(input)
  expect(result.cost.b.meanCostUsd).toBeCloseTo(0.416)
  expect(result.cost.b.meanTokens).toEqual({ input: 100, output: 30, cacheRead: 60 })
  expect(result.gates.cost).toMatchObject({ threshold: 1.3, pass: true })
  expect(result.gates.cost.value).toBeCloseTo(1.2)
})

it('lists an AGH killed with exit 137 as infra even when the verifier scored it', () => {
  const input = fixture()
  input.b[2]!.exit_code = 137
  input.b[3]!.exit_code = 0
  const result = analyze(input)
  expect(result.infra.b).toMatchObject([{ task: 't3', error: ' agent exit 137' }])
  expect(result.main.tasks).toBe(10)
})

it('prices rows without cost_usd from their tokens', () => {
  const input = fixture()
  for (const row of [...input.a, ...input.b]) row.cost_usd = null
  input.b = input.b.map((row) => ({ ...row, tokens: { input: 1e6, output: 0, cacheRead: 0 } }))
  input.a = input.a.map((row) => ({ ...row, tokens: { input: 0, output: 0, cacheRead: 1e6 } }))
  const result = analyze(input)
  expect(result.cost.b.meanCostUsd).toBeCloseTo(0.27)
  expect(result.gates.cost.value).toBeCloseTo(0.27 / 0.07)
})
