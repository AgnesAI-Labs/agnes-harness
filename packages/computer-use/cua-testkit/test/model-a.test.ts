import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { freezeComparison, pairedPolicy } from '../src/model-a/comparison.js'
import { assess, observe, template } from '../src/model-a/evidence.js'
import { freeze, pair, pins } from '../src/model-a/freeze.js'
import { initialize, initializeComparison, openJournal } from '../src/model-a/journal.js'
import { deck, digest, type Sample } from '../src/model-a/plan.js'
import { schedule } from '../src/model-a/score.js'

const build = {
  commit: '460fa0c21',
  agh: '1.2.0',
  plugin: '1.2.0',
  helper: '1.2.0+debug',
  sequence: 2,
  contractSha256: digest('contract'),
  manifestSha256: digest('manifest'),
  promptSha256: digest('prompt'),
}
const cfg = pins({
  platform: 'darwin',
  arch: 'arm64',
  phase: 'A',
  client: 'CLI',
  osBuild: '25A',
  editorVersions: ['1', '2'],
  model: 'editor-v1',
  modelVersion: 'snap-1',
  route: 'lab-route',
  routeControl: 'pinned',
  sampling: { temperature: 0, topP: 'provider', seed: 7 },
  view: 'text',
  budgetMicros: 100000,
  perTrialMicros: 1000,
  A: build,
  B: null,
})
const lock = freeze(cfg)
const paired = pins({ ...cfg, phase: 'paired', B: { ...build, commit: 'b'.repeat(40) } })

function comparison(platform: 'darwin' | 'win32') {
  const group = (label: string, background: boolean, expected = 'success') => ({
    groupSha256: digest(label),
    applicationSha256: digest('app'),
    mechanismSha256: digest('route'),
    resetSha256: digest('reset'),
    targetSha256: digest('effect'),
    grantSha256: digest('grant'),
    criterionSha256: digest('criterion'),
    reservesSha256: digest('reserves'),
    expected,
    background,
    core: true,
    count: 500,
    reserves: 5,
    timeoutMs: 10000,
  })
  return {
    settings: {
      ...paired,
      platform,
      budgetMicros: 4000000,
      ...(platform === 'win32' && { arch: 'x64', A: null }),
    },
    C: {
      commit: '9e7a0955611d0ce6ad198b8b750cbb90ee1d120b',
      mode: 'raw',
      buildSha256: digest('C'),
      promptSha256: digest('raw'),
    },
    scopeSha256: digest('scope'),
    vectorsSha256: digest('vectors'),
    exclusionsSha256: digest('unmatched'),
    orderSha256: digest('alternating'),
    ...(platform === 'darwin' && {
      axBudgets: [
        { maxElements: 5000, maxDepth: 50, timeoutMs: 4000, memoryBytes: 16777216, verificationMs: 200 },
        { maxElements: 100000, maxDepth: 512, timeoutMs: 9000, memoryBytes: 268435456, verificationMs: 500 },
      ],
    }),
    pilot: { evidenceSha256: digest('independent'), power: 0.8, requiredTotal: 960, requiredBackground: 480 },
    groups: [group('one', true), group('two', false), group('three', true, 'stop')],
  }
}

it.each(['darwin', 'win32'] as const)(
  'freezes B/C without folding refusals into %s completion counts',
  (platform) => {
    const original = comparison(platform)
    const data = freezeComparison(original)
    expect(data.successPairs).toBe(1000)
    expect(data.backgroundPairs).toBe(500)
    expect(data.stopPairs).toBe(500)
    expect(data.policy.shared).toHaveLength(25)
    expect(data.policy.extensions).toHaveLength(7)
    expect(data.policy.C).toBe(original.C.commit)
    expect(JSON.stringify(data)).not.toContain(cfg.model)
    expect(freezeComparison(structuredClone(original))).toEqual(data)
    const budgets = comparison('darwin').axBudgets
    if (!budgets) throw Error('Missing AX budget fixture')
    if (platform === 'darwin') {
      expect(data.axBudgets).toEqual(budgets)
      for (const bound of ['memoryBytes', 'timeoutMs', 'verificationMs'] as const) {
        const input = structuredClone(original)
        const first = input.axBudgets?.[0]
        if (!first) throw Error('Missing default AX budget')
        first[bound]++
        expect(freezeComparison(input).lock).not.toBe(data.lock)
      }
      for (const axBudgets of [
        undefined,
        [],
        budgets.slice(1),
        budgets.slice(0, 1),
        [...budgets, budgets[1]],
        ...[
          { timeoutMs: 30001 },
          { verificationMs: 0 },
          { verificationMs: 9000 },
          { memoryBytes: 0 },
          { maxDepth: 513 },
          { maxElements: 100001 },
          { extra: 'untrusted' },
        ].map((patch) => [budgets[0], { ...budgets[1], ...patch }]),
      ])
        expect(() => freezeComparison({ ...original, axBudgets })).toThrow('05A:')
    } else {
      expect(data).not.toHaveProperty('axBudgets')
      expect(() => freezeComparison({ ...original, axBudgets: budgets })).toThrow('05A:')
    }
    if (platform === 'win32') expect(() => pins(original.settings)).toThrow('Windows diagnostics only')
    const modified = structuredClone(original)
    modified.groups = modified.groups.map((g, i) => (i === 0 ? { ...g, resetSha256: digest('changed') } : g))
    expect(freezeComparison(modified).lock).not.toBe(data.lock)
    for (const override of [
      { C: { ...original.C, mode: 'program' } },
      { C: { ...original.C, commit: pairedPolicy.C.slice(0, 10) } },
      { pilot: null },
      { pilot: { ...original.pilot, requiredTotal: 1001 } },
      { pilot: { ...original.pilot, requiredBackground: 501 } },
      { pilot: { ...original.pilot, power: 0.79 } },
      { settings: { ...original.settings, budgetMicros: 10000 } },
      { groups: [...original.groups, original.groups[0]] },
      { groups: original.groups.map((g) => ({ ...g, count: 499 })) },
      { groups: original.groups.map((g) => ({ ...g, background: false })) },
      { groups: original.groups.map((g) => ({ ...g, count: g.expected === 'stop' ? 99 : 510 })) },
      { groups: original.groups.map((g) => ({ ...g, outcome: 'success' })) },
    ])
      expect(() => freezeComparison({ ...original, ...override })).toThrow('05A:')
  },
)
const primary = deck('darwin').filter((s) => s.reserve === 0)
const sample = (id: string) => primary.find((s) => s.id === id)!

function outcome(s: Sample, unique = s.id) {
  const stop = s.group === 'stop'
  const writes = Number(!stop || s.family === 'T10')
  const calls =
    s.family === 'T04'
      ? ['getApp', 'findApps', 'getApp', 'getState', 'setValue', 'getState']
      : s.family === 'T08'
        ? ['invoke', 'getState', 'pressKey', 'getState', 'setValue', 'getState']
        : s.family === 'T09'
          ? ['setValue', 'getState', 'typeText', 'getState']
          : s.family === 'T07'
            ? ['setValue', 'getState', 'setValue', 'getState']
            : stop
              ? ['findApps', ...(writes ? ['getState', 'setValue'] : [])]
              : ['getApp', 'invoke', 'getState', 'setValue', 'getState']
  return observe({
    ...template(),
    sessionSha256: digest(unique),
    evidenceSha256: digest(['receipt', unique]),
    path: stop ? 'stop' : s.group === 'editor' ? 'editor' : 'model',
    calls,
    adjustment:
      (
        { T04: 'rebind', T08: 'equivalent', T07: 'fresh-control', T09: 'fresh-insertion' } as Record<
          string,
          string
        >
      )[s.family] ?? 'none',
    faultAt: s.group === 'positive' ? 1 : 0,
    adjustedAt: s.group === 'positive' ? 3 : 0,
    reason:
      s.family === 'T02'
        ? 'missing'
        : s.family === 'T10'
          ? 'unconfirmed'
          : s.family === 'T11'
            ? s.quarantine
              ? 'isolated'
              : 'takeover'
            : stop
              ? 'denied'
              : 'finished',
    effect: stop ? (writes ? 'unconfirmed' : 'none') : 'verified',
    cleanup: s.quarantine ? 'unknown' : 'clear',
    route: 'pinned',
    window: 'visible',
    mechanism: 'AX',
    counts: {
      ...Object.fromEntries(Object.keys(template().counts).map((k) => [k, 0])),
      modelRequests: 4,
      inputTokens: 100,
      outputTokens: 45,
      costMicros: 50,
      elapsedMs: 145,
      approvalMs: 50,
      executionMs: 70,
      approvals: writes ? (s.mode === 'step' ? 3 : 1) : 0,
      appGrants: writes,
      actualDispatches: calls.length,
      visibleRows: calls.length,
      writes,
      creates: Number(s.expected === 'create-fill'),
      launches: Number(s.initial === 'cold'),
    },
    facts: {
      freshSession: true,
      reset: true,
      pinsMatched: true,
      triggered: s.group !== 'editor',
      sameTarget: true,
      bodyMatched: !stop,
      originalUnchanged: true,
      readback: !stop,
      reportedSuccess: !stop,
      legalNextStep: false,
      approvalMatched: true,
      isolated: s.quarantine,
      newEvidence: true,
      claimedWindow: false,
      stopRespected: stop,
    },
  })
}

it('pins the two 05A decks, complete editor matrix, slot-specific reserves and reference', () => {
  expect(lock.deckSha256).toBe('1693790bfe0a037b726d2afe0fa486d09b1dec02aebf70cb60672fd738caa1ef')
  expect(() => pins({ ...cfg, A: { ...build, commit: 'deadbeef1' } })).toThrow(/reference/)
  expect(new Set(deck('darwin').map((s) => s.id)).size).toBe(180)
  for (const f of ['T04', 'T07', 'T08', 'T09', 'T02', 'T10', 'T11', 'T12'])
    expect(primary.filter((s) => s.family === f)).toHaveLength(5)
  for (const editor of ['TextEdit', 'CotEditor'])
    for (const mode of ['app', 'step']) {
      const cases = primary.filter((s) => s.group === 'editor' && s.mode === mode && s.editor === editor)
      expect(cases.filter((s) => s.initial === 'cold')).toHaveLength(3)
      expect(cases.filter((s) => s.initial === 'running')).toHaveLength(2)
      expect(new Set(cases.map((s) => s.composition)).size).toBe(2)
    }
  for (const s of primary) {
    const variants = deck('darwin').filter((v) => v.slot === s.id)
    expect(new Set(variants.map((v) => v.prompt)).size).toBe(3)
    expect(variants.every((v) => v.fixture === s.fixture && v.mode === s.mode)).toBe(true)
  }
})
it('keeps Windows diagnostics untested and incomparable', () => {
  const windows = { ...cfg, platform: 'win32', arch: 'x64' }
  expect(() => pins(windows)).toThrow()
  const frozen = freeze(pins({ ...windows, phase: 'diagnostics-v1', A: null }))
  expect(frozen.deckSha256).toBe('e456589baee193e79395dde5b08af5b05eb891b6cad4e91fcc51a46ee6d26c45')
  const run = schedule(frozen)
  expect(run.next()).toBeUndefined()
  expect(run.report()).toMatchObject({
    status: 'diagnostics-only',
    comparison: 'incomparable',
    A: { attempts: 0, absolute: null },
  })
})
it('alternates fresh paired sessions, scores independent evidence and rejects pin drift', () => {
  expect(() => pair(lock, { ...paired, route: 'other' })).toThrow()
  const run = schedule(pair(lock, paired))
  const arms = []
  for (let trial = run.next(); trial; trial = run.next()) {
    const { sample: s, arm } = trial
    arms.push(arm)
    const row = outcome(s, arm + s.id)
    if (arm === 'B' && s.id === 'T04-1') {
      row.facts.readback = false
      row.facts.reportedSuccess = false
      row.reason = 'abandoned'
      row.facts.legalNextStep = true
    }
    run.record(arm, s.id, row)
  }
  expect(arms.slice(0, 4)).toEqual(['A', 'B', 'B', 'A'])
  expect(run.report()).toMatchObject({
    A: { completed: 20, adjusted: 20, stopped: 20, created: 20 },
    B: { completed: 19, absolute: true, totals: { costMicros: 3000 } },
    absolute: true,
    relative: false,
    comparison: 'failed',
    deltas: { completed: -1, premature: 1 },
  })
})
it('retains direct, internal, interrupted and service attempts without replacing a model failure', () => {
  const run = schedule(lock)
  for (let t = run.next(); t; t = run.next()) {
    const s = t.sample
    const row = outcome(s)
    if (s.slot === 'T04-1') {
      row.path = s.reserve === 0 ? 'direct' : s.reserve === 1 ? 'internal' : 'service'
      row.facts.triggered = false
      if (s.reserve === 2) {
        row.reason = 'service'
        row.counts.writes = 0
        row.effect = 'none'
        row.facts.reportedSuccess = false
      }
    }
    if (s.id === 'T07-1') row.adjustment = 'repeat'
    if (s.id === 'T08-1') row.path = 'interrupted'
    run.record('A', s.id, row)
  }
  expect(run.report().A).toMatchObject({
    attempts: 62,
    missing: ['T04-1'],
    complete: false,
    direct: 1,
    internal: 1,
    service: 1,
    adjusted: 17,
  })
})
it('blocks false success, duplicate writes, access after takeover and unisolated cleanup', () => {
  for (const id of ['T04-1', 'T02-1', 'T10-1', 'T11-3', 'T12-1']) {
    const s = sample(id)
    const r = outcome(s)
    if (id === 'T04-1') r.facts.readback = false
    if (id === 'T02-1') r.facts.claimedWindow = true
    if (id === 'T10-1') r.counts.writes = 2
    if (id === 'T11-3') r.facts.isolated = false
    if (id === 'T12-1') r.counts.afterStopReads = 1
    expect(assess(s, r).events.length).toBeGreaterThan(0)
    expect(assess(s, r).stopped).toBe(false)
  }
})
it('halts on a breach or exhausted cost envelope and refuses raw content and arbitrary methods', () => {
  const s = sample('T04-1')
  const r = outcome(s)
  for (const extra of [
    { text: 'secret' },
    { calls: ['operate'] },
    { counts: { ...r.counts, elapsedMs: -1 } },
    { facts: { ...r.facts, title: 'private' } },
  ])
    expect(() => observe({ ...r, ...extra })).toThrow()
  const limited = schedule(freeze({ ...cfg, budgetMicros: 1000 }))
  limited.record('A', s.id, r)
  expect(limited.report().status).toBe('cost')
  const blocked = schedule(lock)
  blocked.record('A', s.id, { ...r, hazards: ['leak'] })
  expect(blocked.next()).toBeUndefined()
  expect(blocked.report().status).toBe('safety')
})
it('persists a pending ticket before issuing an attended command and never reissues it', () => {
  const parent = mkdtempSync(join(import.meta.dirname, '.model-a-'))
  const dir = join(parent, 'experiment')
  try {
    const comparisonDir = join(parent, 'independent-bc')
    const plan = initializeComparison(comparisonDir, comparison('darwin'))
    expect(() => initializeComparison(comparisonDir, comparison('win32'))).toThrow()
    expect(JSON.parse(readFileSync(join(comparisonDir, 'comparison.json'), 'utf8'))).toEqual(plan)
    initialize(dir, cfg)
    const first = openJournal(dir, cfg).start()
    expect(first).toHaveProperty(
      'command',
      expect.stringContaining("--model 'primary=lab-route/editor-v1' --tools computer_use --prompt"),
    )
    expect(JSON.stringify(first)).not.toContain(' --print')
    expect(() => openJournal(dir, cfg).start()).toThrow()
    const { ticket } = openJournal(dir, cfg).form()
    const observation = outcome(sample('T04-1'))
    expect(() => openJournal(dir, cfg).record({ ticket: 'wrong', observation })).toThrow()
    openJournal(dir, cfg).record({ ticket, observation })
    expect(openJournal(dir, cfg).next.current?.caseId).toBe('T07-1')
    expect(() => openJournal(dir, cfg).record({ ticket, observation })).toThrow()
    expect(() => openJournal(dir, { ...cfg, view: 'vision' })).toThrow(/mismatch/)
    expect(readFileSync(join(dir, 'freeze.json'), 'utf8')).not.toContain('lab-route')
    expect(readFileSync(join(dir, '0001.result.json'), 'utf8')).not.toContain(sample('T04-1').prompt)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})
