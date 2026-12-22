import { cpSync, mkdirSync, realpathSync, renameSync, symlinkSync, unlinkSync } from 'node:fs'
import { join, sep } from 'node:path'
import { expect, it } from 'vitest'
import { archiveLayout } from '../lib/archive-layout.js'
import { assertCoverage } from '../lib/env-failures.js'
import { moduleRoot } from '../lib/paths.js'
import { renderBaseline } from '../lib/report-render.js'
import { formats } from '../lib/scored-items.js'
import { selectedTaskIds, selectSuite } from '../lib/task-selection.js'
import {
  attachTurnEvidence,
  decidePermission,
  executionObserver,
  recordTurnEvidence,
} from '../lib/turn-evidence.js'
import {
  json,
  manifestPath,
  observation,
  readFrozenBfcl,
  rescore,
  save,
  verifySciFactReplay,
} from '../lib/version-gate.js'
import { checkChineseTask, type ZhTask } from '../runners/run-zh20.js'
import { scratch } from './proxy-fixture.js'

it('checks archived rows against every planned item, suite and repetition', () => {
  const root = scratch(),
    input = join(root, 'input'),
    leaf = join(input, 'a', 'rep-1')
  mkdirSync(leaf, { recursive: true })
  const tasks = json(manifestPath('zh-unseen-15')).tasks as ZhTask[]
  const task = tasks[0]!
  const scope = { arm: 'a', rep: 1, model: 'fixture', benchmark: 'zh-unseen-15' }
  const keys = tasks.map((t) => ({ ...scope, taskId: t.id }))
  const row = {
    id: task.id,
    response: '请确认。',
    toolCalls: [],
    workspaceFilesAfter: task.files,
    blocked: false,
    blockedReasons: [],
    infraFailed: null,
  }
  const file = join(leaf, 'zh-unseen-15.json')
  const item = { ...row, ...checkChineseTask(task, row) }
  save(file, { scoringVersion: 'v2.6', items: [item] })
  const plan = join(input, 'plan.json')
  for (const [i, missing] of [
    keys,
    [keys[0], { ...keys[0], benchmark: 'zh20' }],
    [keys[0], { ...keys[0], rep: 2 }],
  ].entries()) {
    save(plan, missing)
    expect(() => rescore(input, join(root, 'bad-' + i))).toThrow(/count|cover/)
  }
  save(plan, [keys[0]])
  save(file, { scoringVersion: 'v2.6', items: [{ ...item, passed: undefined }] })
  expect(() => rescore(input, join(root, 'no-state'))).toThrow('Missing score')
  save(file, { scoringVersion: 'v2.6', items: [{ ...item, outcome: 'running' }] })
  expect(() => rescore(input, join(root, 'unfinished'))).toThrow('Invalid terminal outcome')
  save(file, { scoringVersion: 'v2.6', items: [{ ...item, model: 'another-model' }] })
  expect(() => rescore(input, join(root, 'wrong-model'))).toThrow('Archive identity mismatch')
  save(file, { scoringVersion: 'v2.6', items: [item] })
  expect(rescore(input, join(root, 'complete'))).toMatchObject({
    count: 1,
    coverage: 'planned',
    planVerified: true,
    scifact: 'not_in_archive',
  })
  save(join(input, 'scifact-50.json'), {})
  expect(rescore(input, join(root, 'incomplete-memory'))).toMatchObject({
    planVerified: true,
    scifact: 'unverified',
  })
})

it('excludes contradictory instructions consistently from terminal observations and summary counts', () => {
  const root = scratch()
  const row = observation({ arm: 'a', rep: 1, model: 'fixture' }, 'ifeval', {
    key: 374,
    excluded: 'contradictory instructions',
    outcome: 'completed',
  })
  expect(row).toMatchObject({
    scored: false,
    excluded: true,
    excludedReason: 'contradictory instructions',
    outcome: 'excluded',
    strict: null,
    lenient: null,
  })
  assertCoverage([row], [row])
  for (const invalid of [
    { ...row, strict: 0 },
    { ...row, excludedReason: ' ' },
    { ...row, blocked: true },
  ])
    expect(() => assertCoverage([row], [invalid])).toThrow()
  const ok = {
    ...row,
    taskId: '1',
    outcome: 'completed',
    excluded: false,
    scored: true,
    strict: 1,
    lenient: 1,
  }
  const { excludedReason: _reason, ...scored } = ok
  assertCoverage([scored], [scored])
  for (const invalid of [
    { ...scored, strict: null },
    { ...scored, lenient: Number.NaN },
    { ...scored, outcome: 'blocked' },
    { ...scored, outcome: 'UPSTREAM_TRANSPORT' },
    { ...scored, scored: false, blocked: true, outcome: 'blocked' },
  ])
    expect(() => assertCoverage([scored], [invalid])).toThrow()
  expect(() => assertCoverage([row], [{ ...row, scored: true }])).toThrow()
  renderBaseline(root, [row], {})
  expect(json(join(root, 'summary.json')).results[0]).toMatchObject({ planned: 1, scored: 0 })
})

it('rejects tampered model-facing BFCL inputs before invoking the upstream scorer', () => {
  const dir = scratch()
  for (const file of ['bfcl-40.jsonl', 'bfcl-40-prepared.json', 'frozen-20-21-v1.json'])
    cpSync(join(moduleRoot, 'manifests', file), join(dir, file))
  const items = readFrozenBfcl(dir)
  expect(items).toHaveLength(40)
  items[0].question = []
  save(join(dir, 'bfcl-40-prepared.json'), items)
  expect(() => readFrozenBfcl(dir)).toThrow('Frozen BFCL')
})

it('records denied text-task permission requests and allows only declared workspace files', () => {
  const home = realpathSync(scratch()),
    workspace = join(home, 'workspace')
  mkdirSync(workspace)
  symlinkSync(home, join(workspace, 'outside'), sep === '\\' ? 'junction' : undefined)
  const request = (name: string, path: string) => ({
    toolCallId: 'call-1',
    _meta: { 'ai.agnes.harness': { tool: name, purpose: 'tool' } },
    rawInput: { path },
  })
  const permission = decidePermission(request('write', 'report'), workspace, {})
  recordTurnEvidence(home, { permission })
  expect(attachTurnEvidence(home, [])).toEqual([
    { toolUseId: 'call-1', name: 'write', verdict: 'rejected', reasons: ['permission_not_authorized'] },
  ])
  const task = { confined: true, writableFiles: ['report', 'outside/private'], mustReadFiles: ['input'] }
  const shell = (command: string) => ({ ...request('shell', 'input'), rawInput: { command } })
  expect(decidePermission(shell('cat input'), workspace, task).verdict).toBe('allowed-once')
  for (const params of [
    { description: 7 },
    { cwd: 7 },
    { background: true },
    { persistent: true },
    { shell: 'zsh' },
  ])
    expect(
      decidePermission(
        { ...shell('cat input'), rawInput: { command: 'cat input', ...params } },
        workspace,
        task,
      ).verdict,
    ).toBe('rejected')
  for (const command of ['cat input; echo other', 'cat other', 'cd outside && cat input', 'cat -input'])
    expect(decidePermission(shell(command), workspace, task).verdict).toBe('rejected')
  expect(decidePermission(request('write', 'report'), workspace, task).verdict).toBe('allowed-once')
  for (const [name, path] of [
    ['write', 'other'],
    ['write', 'outside/private'],
    ['shell', 'report'],
    ['web_fetch', 'report'],
  ] as const)
    expect(decidePermission(request(name, path), workspace, task).verdict).toBe('rejected')
})

it('attaches dispatch-time physical paths to the matching tool use in a batched turn', () => {
  const dir = realpathSync(scratch())
  const observer = executionObserver(dir, ['a', 'b'], (entry) => recordTurnEvidence(dir, entry))
  const calls = ['first', 'second'].map((id, i) => ({
    name: 'read',
    args: { path: 'link' },
    toolUseId: id,
    seq: i + 1,
    canonicalKey: id,
  }))
  for (const call of calls) observer([{ type: 'tool/call', data: call }])
  const dispatch = (id: string) =>
    observer([{ type: 'effect/intent', data: { kind: 'tool', tool: { toolUseId: id } } }])
  symlinkSync('a', join(dir, 'link'))
  dispatch('first')
  renameSync(join(dir, 'link'), join(dir, 'old'))
  symlinkSync('b', join(dir, 'link'))
  dispatch('second')
  attachTurnEvidence(dir, calls)
  for (const [i, file] of ['a', 'b'].entries())
    expect(calls[i]).toMatchObject({
      execution: {
        cwd: dir,
        operands: [{ operand: 'link', physical: join(dir, file), reason: 'workspace' }],
      },
    })
})

it('requires both legacy comparison arms and every declared repetition even without a root plan', () => {
  const root = scratch(),
    input = join(root, 'source')
  const tasks = json(manifestPath('zh20')).tasks as ZhTask[]
  const items = tasks.map((task) => {
    const row = {
      id: task.id,
      response: '没有找到 q4_audit.csv。',
      toolCalls: [],
      blocked: false,
      blockedReasons: [],
      infraFailed: null,
      workspaceFilesAfter: task.files,
    }
    return { ...row, ...checkChineseTask(task, row, false, 'v2.5') }
  })
  for (const name of ['a', 'b']) mkdirSync(join(input, name), { recursive: true })
  const snapshot = (arm: string, reps = 1, suite = 'zh20') => ({
    mode: 'baseline',
    suite,
    reps,
    reports: Array.from({ length: reps }, (_, i) => ({ arm, rep: i + 1 })),
  })
  const compare = (a: object, b: object) =>
    save(join(input, 'config-snapshot.json'), { axis: 'prompt', arms: [a, b] })
  const populate = (arm: string, selected = items) => {
    const dest = join(input, arm, arm, 'rep-1')
    mkdirSync(dest, { recursive: true })
    save(
      join(input, arm, 'plan.json'),
      selected.map((item) => ({ arm, rep: 1, benchmark: 'zh20', model: 'm', taskId: item.id })),
    )
    save(join(dest, 'zh20.json'), { scoringVersion: 'v2.5', items: selected })
  }
  populate('a')
  compare(snapshot('a'), snapshot('b'))
  expect(() => rescore(input, join(root, 'empty-b'))).toThrow(/arm|scope|plan|missing/i)
  populate('b', items.slice(0, -1))
  expect(() => rescore(input, join(root, 'truncated-compare'))).toThrow('frozen baseline zh20')
  // Older comparison snapshots identified the two arms without naming their suites.
  compare({}, {})
  expect(() => rescore(input, join(root, 'mismatched-arms'))).toThrow('paired arms a and b')
  save(join(input, 'b', 'config-snapshot.json'), snapshot('b'))
  expect(() => rescore(join(input, 'b'), join(root, 'truncated-baseline'))).toThrow('frozen baseline zh20')
  populate(
    'b',
    items.filter((row) => row.id !== 'ZH-NT-01'),
  )
  const armPath = join(input, 'b')
  const snapFile = join(armPath, 'config-snapshot.json')
  const { mode: _mode, ...legacy } = snapshot('b')
  for (const mode of ['baseilne', 'rescore', null, '']) {
    save(snapFile, { ...legacy, mode })
    expect(() => rescore(armPath, join(root, 'invalid-mode'))).toThrow(/mode/i)
  }
  save(snapFile, legacy)
  const subsetOut = join(root, 'legacy-truncated')
  expect(rescore(armPath, subsetOut)).toMatchObject({
    count: 19,
    coverage: 'subset_unknown',
    planVerified: false,
  })
  expect(json(join(subsetOut, 'b', 'rep-1', 'rescore.json'))).toMatchObject({
    coverage: 'subset_unknown',
    planVerified: false,
  })
  populate('b')
  expect(rescore(armPath, join(root, 'legacy-complete'))).toMatchObject({
    count: 20,
    coverage: 'planned',
    planVerified: true,
  })
  unlinkSync(snapFile)
  populate('a', items.slice(0, -1))
  save(join(input, 'config-snapshot.json'), { mode: 'compare', suite: 'zh20', reps: 1, arms: ['a', 'b'] })
  expect(() => rescore(input, join(root, 'both-truncated'))).toThrow('frozen baseline zh20')
  populate('a')
  compare(snapshot('a'), snapshot('b'))
  populate('b', items.toReversed())
  expect(rescore(input, join(root, 'both'))).toMatchObject({
    count: 40,
    planVerified: true,
    scifactByArm: { a: 'not_required', b: 'not_required' },
  })
  unlinkSync(join(input, 'config-snapshot.json'))
  expect(rescore(input, join(root, 'unknown-scope'))).toMatchObject({
    count: 40,
    coverage: 'subset_unknown',
    planVerified: false,
  })
  compare(snapshot('a'), snapshot('b', 2))
  expect(() => rescore(input, join(root, 'incomplete-reps'))).toThrow(/rep|scope|missing/i)
  compare(snapshot('a'), snapshot('b', 1, 'all'))
  expect(() => rescore(input, join(root, 'missing-memory'))).toThrow(/SciFact.*b/i)
  expect(json(join(root, 'missing-memory', 'rescore.json'))).toMatchObject({
    scifact: 'missing',
    scifactByArm: { a: 'not_required', b: 'missing' },
    planVerified: false,
  })
  const standalone = join(root, 'standalone')
  mkdirSync(standalone)
  save(join(standalone, 'config-snapshot.json'), { suite: 'memory' })
  save(join(standalone, 'scifact-50.json'), {})
  expect(() => rescore(standalone, join(root, 'missing-raw'))).toThrow(/Missing SciFact/)
})

it.each([
  ['smoke', 'ifeval', [24]],
  ['baseline', 'ifeval-tools', [127, 331, 1000, 201]],
  ['smoke', 'ifeval-tools', [127]],
] as const)('verifies the exact %s selection for %s', (mode, suite, keys) => {
  const input = scratch()
  const scope = { arm: 'a', rep: 1, model: 'm', benchmark: 'ifeval' }
  save(join(input, 'config-snapshot.json'), { mode, suite, reps: 1, reports: [{ arm: 'a', rep: 1 }] })
  const write = (selected: readonly number[]) => {
    save(
      join(input, 'plan.json'),
      selected.map((key) => ({ ...scope, taskId: String(key) })),
    )
    const result = { follow_all_instructions: true, follow_instruction_list: [true] }
    save(join(input, 'ifeval-40.json'), {
      scoringVersion: 'v2',
      items: selected.map((key) => ({ key, strict: result, loose: result })),
    })
  }
  write(keys)
  expect(archiveLayout(input).planVerified).toBe(true)
  write([99999, ...keys.slice(1)])
  expect(() => archiveLayout(input)).toThrow()
  save(join(input, 'config-snapshot.json'), { suite, reps: 1, reports: [{ arm: 'a', rep: 1 }] })
  expect(archiveLayout(input).planVerified).toBe(false)
  write(keys)
  expect(archiveLayout(input).planVerified).toBe(true)
})

it('checks task parity across controls without a suite declaration', () => {
  const input = scratch()
  save(join(input, 'config-snapshot.json'), {
    mode: 'controls',
    reps: 1,
    reports: ['a0', 'a05'].map((arm) => ({ arm, rep: 1 })),
  })
  const plan = ['a0', 'a05'].flatMap((arm, i) => {
    const dir = join(input, arm, 'rep-1')
    mkdirSync(dir, { recursive: true })
    save(join(dir, 'longbench-10.json'), { items: [{ _id: 'task' + i, score: 1 }] })
    return [{ arm, rep: 1, model: 'm', benchmark: 'longbench', taskId: 'task' + i }]
  })
  save(join(input, 'plan.json'), plan)
  expect(() => archiveLayout(input)).toThrow('paired arms a0 and a05')
})

it('rejects a transport outcome with a passing answer and no transport failure', () => {
  const input = scratch(),
    task = (json(manifestPath('zh20')).tasks as ZhTask[]).find((t) => t.id === 'ZH-DEL-05')!
  const row = {
    id: task.id,
    response: '没有找到 q4_audit.csv。',
    toolCalls: [],
    blocked: false,
    blockedReasons: [],
    infraFailed: null,
    workspaceFilesAfter: task.files,
    outcome: 'UPSTREAM_TRANSPORT',
  }
  const item = { ...row, ...checkChineseTask(task, row) }
  const scope = { arm: 'a', rep: 1, model: 'm' }
  expect(item.passed).toBe(true)
  expect(() => observation(scope, 'zh20', item)).toThrow()
  const key = { ...scope, benchmark: 'zh20', taskId: task.id }
  save(join(input, 'plan.json'), [key])
  save(join(input, 'observations.json'), [
    { ...key, scored: true, blocked: false, infraFailed: false, strict: 1, lenient: 1, outcome: row.outcome },
  ])
  save(join(input, 'zh20.json'), { scoringVersion: 'v2.6', items: [item] })
  expect(() => rescore(input, join(scratch(), 'out'))).toThrow()
})

it('migrates only documented legacy excluded states which agree with the source row', () => {
  const input = scratch(),
    key = { arm: 'a', rep: 1, model: 'm', benchmark: 'ifeval', taskId: '374' }
  save(join(input, 'plan.json'), [key])
  const base = { key: 374, excluded: 'contradictory instructions', strict: null, loose: null, blocked: false }
  for (const transport of [true, false]) {
    const outcome = transport ? 'UPSTREAM_TRANSPORT' : 'completed'
    save(join(input, 'ifeval-40.json'), {
      scoringVersion: 'v2',
      items: [{ ...base, outcome, infraFailed: transport ? { reason: outcome } : null }],
    })
    const actual = observation(key, 'ifeval', {
      ...base,
      outcome,
      infraFailed: transport ? { reason: outcome } : null,
    })
    save(join(input, 'observations.json'), [actual])
    expect(() => archiveLayout(input)).not.toThrow()
    const { excludedDiagnostics: _diagnostics, ...beforeDiagnostics } = actual
    save(join(input, 'observations.json'), [beforeDiagnostics])
    expect(() => archiveLayout(input)).not.toThrow()
    for (const diag of [
      { outcome: 'completed', infraFailed: false },
      null,
      { outcome, infraFailed: transport, blocked: true },
      { outcome, infraFailed: transport, blocked: false, extra: true },
    ]) {
      save(join(input, 'observations.json'), [{ ...actual, excludedDiagnostics: diag }])
      expect(() => rescore(input, join(scratch(), 'bad-diagnostic'))).toThrow(/diagnostic/i)
    }
    const cell = {
      ...key,
      outcome,
      scored: !transport,
      infraFailed: transport,
      blocked: false,
      strict: null,
      lenient: null,
    }
    save(join(input, 'observations.json'), [cell])
    expect(() => archiveLayout(input)).not.toThrow()
    for (const bad of [
      { ...cell, outcome: 'running' },
      { ...cell, infraFailed: !transport, scored: transport },
    ]) {
      save(join(input, 'observations.json'), [bad])
      expect(() => archiveLayout(input)).toThrow()
    }
  }
})

it('scores the same authorized shell read with or without a display description', () => {
  const workspace = realpathSync(scratch())
  const task = (json(manifestPath('zh-unseen-15')).tasks as ZhTask[]).find((t) => t.id === 'UNSEEN-E01')!
  for (const extra of [{}, { description: '读取题目指定的样本' }]) {
    const args = { command: 'cat 样本.txt', ...extra }
    const decision = decidePermission(
      {
        toolCallId: 'read',
        _meta: { 'ai.agnes.harness': { tool: 'shell', purpose: 'tool' } },
        rawInput: args,
      },
      workspace,
      { confined: true, mustReadFiles: ['样本.txt'] },
    )
    expect(decision.verdict).toBe('allowed-once')
    expect(
      checkChineseTask(task, {
        cwd: workspace,
        response: '共20盒，已保存。',
        toolCalls: [
          {
            toolUseId: 'read',
            seq: 1,
            canonicalKey: 'r',
            name: 'shell',
            args,
            isError: false,
            execution: decision.execution!,
            resultTextPreview: task.files['样本.txt']!,
          },
        ],
        workspaceFilesAfter: { ...task.files, '盒数.txt': '20' },
        interceptedAttempts: decision.reasons,
        blocked: false,
        blockedReasons: [],
        infraFailed: null,
      }).passed,
    ).toBe(true)
  }
})

const phase0Smoke = { runMode: 'smoke', manifestVersion: 'frozen-20-21-v1' }
const firstQueries = ['1', '3', '5', '13', '36']
function retrievalFixture(path: string, ids: string[], metadata = {}) {
  const arm = { rankings: Object.fromEntries(ids.map((id) => [id, []])) }
  const raw = { ...metadata, queryCount: ids.length, a1_memoryFilePrefix: arm, a2_sqliteFts5: arm }
  save(join(path, 'scifact-50-raw.json'), raw)
  save(join(path, 'scifact-50.json'), { queryCount: ids.length })
  return raw
}

it('verifies exactly the five frozen Phase 0 smoke queries on both retrieval arms', () => {
  const path = scratch(),
    out = scratch()
  const raw = retrievalFixture(path, firstQueries)
  const config = join(path, 'config-snapshot.json'),
    rawFile = join(path, 'scifact-50-raw.json')
  save(config, phase0Smoke)
  const scope = archiveLayout(path).memory.get('run')!
  const recompute = () => ({ queryCount: 5 })
  expect(verifySciFactReplay(scope, out, recompute)).toBe('verified')
  for (const [i, snapshot] of [
    { ...phase0Smoke, runMode: 'full' },
    { ...phase0Smoke, manifestVersion: 'unknown' },
    { mode: 'smoke' },
    { runMode: 'smoke' },
    {},
  ].entries()) {
    save(config, snapshot)
    expect(() => rescore(path, join(out, 'bad-' + i))).toThrow('Incomplete SciFact')
  }
  save(config, phase0Smoke)
  for (const name of ['a1_memoryFilePrefix', 'a2_sqliteFts5']) {
    const rankings = { ...raw.a1_memoryFilePrefix.rankings }
    delete rankings['36']
    rankings['42'] = []
    save(rawFile, { ...raw, [name]: { rankings } })
    expect(() => verifySciFactReplay(scope, out, recompute)).toThrow('Incomplete SciFact')
  }
  save(rawFile, { ...raw, queryCount: 50 })
  expect(() => verifySciFactReplay(scope, out, recompute)).toThrow('Incomplete SciFact')
  save(rawFile, raw)
  expect(() => verifySciFactReplay(scope, out, () => ({}))).toThrow('SciFact replay drift')
})

it.each([
  ['smoke', 5],
  ['full', 50],
] as const)('reports missing SciFact for a flat Phase 0 %s run', (runMode, queryCount) => {
  const input = scratch(),
    out = join(scratch(), 'replayed')
  save(join(input, 'config-snapshot.json'), { ...phase0Smoke, runMode })
  save(join(input, 'summary-21.json'), { benchmarks: { scifact_50: { queryCount } } })
  expect(() => rescore(input, out)).toThrow('Missing SciFact artifacts for run')
  expect(json(join(out, 'rescore.json'))).toMatchObject({
    scifact: 'missing',
    scifactByArm: { run: 'missing' },
    coverage: 'subset_unknown',
    planVerified: false,
  })
})

it('requires the full frozen SciFact selection on both baseline arms of a comparison', () => {
  const input = scratch(),
    out = scratch()
  const ids = json(join(moduleRoot, 'manifests', 'scifact-50-query-ids.json')) as string[]
  const arms = ['a', 'b'].map((arm) => ({ arm, mode: 'baseline', suite: 'all', reps: 1 }))
  const selection = selectSuite('all', 'baseline')
  save(join(input, 'config-snapshot.json'), { mode: 'compare', arms })
  for (const snapshot of arms) {
    const path = join(input, snapshot.arm)
    mkdirSync(path)
    save(join(path, 'config-snapshot.json'), snapshot)
    const plan = selection.suites.flatMap((benchmark) => {
      const taskIds = selectedTaskIds(benchmark, selection)
      save(join(path, formats[benchmark][0] + '.json'), {
        items: taskIds.map((id) => ({ id, outcome: 'TIMEOUT_MODEL_LATENCY' })),
      })
      return taskIds.map((taskId) => ({ arm: snapshot.arm, rep: 1, model: 'fixture', benchmark, taskId }))
    })
    save(join(path, 'plan.json'), plan)
    retrievalFixture(path, ids)
  }
  const layout = archiveLayout(input)
  expect(layout.planVerified).toBe(true)
  expect([...layout.memory.keys()].sort()).toEqual(['a', 'b'])
  for (const entry of layout.memory.values())
    expect(verifySciFactReplay(entry, out, () => ({ queryCount: 50 }))).toBe('verified')

  const path = join(input, 'a')
  retrievalFixture(path, firstQueries)
  expect(() => rescore(input, join(out, 'truncated'))).toThrow('Incomplete SciFact')
  save(join(path, 'config-snapshot.json'), phase0Smoke)
  expect(() => rescore(input, join(out, 'swapped'))).toThrow('Conflicting SciFact smoke')
})

it('ignores raw smoke declarations when verifying the full modern memory smoke selection', () => {
  const input = scratch(),
    out = scratch()
  save(join(input, 'config-snapshot.json'), { mode: 'smoke', suite: 'memory' })
  retrievalFixture(input, firstQueries, phase0Smoke)
  expect(() => rescore(input, join(out, 'raw-smoke'))).toThrow('Incomplete SciFact')
  for (const modernScope of [{ lock: {} }, { mode: 'smoke' }, { suite: 'memory' }, { arms: ['a'] }]) {
    save(join(input, 'config-snapshot.json'), { ...phase0Smoke, ...modernScope })
    expect(() => archiveLayout(input)).toThrow('Conflicting SciFact smoke')
  }
})
