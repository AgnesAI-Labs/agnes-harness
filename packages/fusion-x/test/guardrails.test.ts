import { readFileSync } from 'node:fs'
import { pluginRowSource } from '@agnes/host'
import type { JsonValue, ThinkingLevel } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { DELIVERY_NOTE, NUDGE_PREFIX, nudgeEventText } from '../src/guardrails.js'
import { fusionProjection, PLUGIN_EVENT_PREFIX } from '../src/projection.js'
import {
  compactPayload,
  completed,
  failed,
  harness,
  imageRef,
  newSession,
  ok,
  process,
  ROW,
  selection,
  userNote,
} from './guardrails-fixture.js'

describe('Fusion role and model guards', () => {
  it('subscribes to the manifest’s exact ledger event types in the Host namespace', () => {
    expect(PLUGIN_EVENT_PREFIX).toBe(`x/${pluginRowSource(ROW)}/`)
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const declared = manifest.agnes.plugins[0].capabilities.projections[0]
    expect(new Set(fusionProjection.inputEventTypes).size).toBe(17)
    expect(fusionProjection.inputEventTypes).toEqual(declared.inputEventTypes)
    expect(fusionProjection.maxStateBytes).toBe(65536)
  })

  it.each(['new', 'resume'] as const)(
    'short-circuits all seven hooks synchronously for a %s default session',
    (reason) => {
      const session = harness()
      expect(session.hook('session_start', { ...newSession, reason, preset: 'standard' })).toBeUndefined()
      expect(session.beforeStep()).toEqual({})
      expect(session.context()).toEqual({})
      expect(session.call('subagent_fork', {})).toEqual({ allow: true })
      expect(session.plan('shell').observe(failed)).toEqual({})
      expect(session.hook('turn_stopping', completed)).toEqual({ action: 'stop' })
      expect(session.hook('compact', compactPayload)).toBeUndefined()
      expect(session.reads()).toBe(0)
    },
  )

  it.each([{ delegation: {} }, { parent: {} }, { fork: {} }])(
    'self-heals child provenance %j without the main protocol or spawn gate',
    async (origin) => {
      const session = harness()
      session.append('session/start', { preset: 'fusion-x', ...origin })
      expect(await session.context()).toMatchObject({ sections: [{ id: 'fusion-x:worker' }] })
      expect(session.context()).not.toHaveProperty('refreshOnRequest')
      expect(session.call('subagent_spawn', {})).toEqual({ allow: true })
      expect(session.beforeStep()).toEqual({})
      expect(session.plan('shell').observe(failed)).toEqual({})
      expect(session.hook('turn_stopping', completed)).toEqual({ action: 'stop' })
      expect(session.allowlists).toEqual([])
    },
  )

  it('preserves main role, selection, thinking, and allowlist across a trusted human fork', async () => {
    const session = harness()
    await session.start()
    session.append('session/start', { preset: 'fusion-x', parent: { key: 'parent', boundarySeq: 4 } })
    session.append('x/core/human-fork', {}, { origin: 'system', trust: 'trusted' })
    session.reload()
    await session.hook('session_start', { ...newSession, reason: 'resume' })
    expect(session.state()).toMatchObject({ role: 'main', selection, thinking: 'high' })
    expect(await session.context()).toMatchObject({ sections: [{ id: 'fusion-x:protocol' }] })
    expect(session.allowlists).toEqual([
      [selection.planner.selector, selection.worker.selector],
      [selection.planner.selector, selection.worker.selector],
    ])
  })

  it('locks staged selection, self-heals the allowlist, and rejects fork and incompatible spawn thinking', async () => {
    const session = harness()
    await session.start()
    expect(session.state().selection).toEqual(selection)
    expect(session.model.current()).toEqual({
      route: selection.planner.route,
      model: selection.planner.model,
      thinking: 'high',
    })
    session.reload()
    expect(await session.call('subagent_fork', {})).toMatchObject({
      allow: false,
      reason: expect.stringContaining('subagent_spawn'),
    })
    expect(session.allowlists).toEqual([
      [selection.planner.selector, selection.worker.selector],
      [selection.planner.selector, selection.worker.selector],
    ])
    for (const args of [{}, { model: selection.worker.model }, { model: 'other' }])
      expect(await session.call('subagent_spawn', args)).toMatchObject({ allow: false })
    const args = { model: selection.worker.selector, isolation: 'shared' }
    expect(await session.call('subagent_spawn', args)).toEqual({
      allow: false,
      reason: `Current thinking level "high" is not supported by "${selection.worker.selector}" (supported: low, medium, xhigh; "default" always works). Call fusion_set_thinking first, then retry subagent_spawn.`,
    })
    await session.tier('planner', null)
    expect(await session.call('subagent_spawn', args)).toEqual({ allow: true })
    await session.tier('planner', 'xhigh')
    const allowed = await Promise.all([
      session.call('subagent_spawn', args),
      session.call('subagent_spawn', args),
    ])
    expect(allowed).toEqual([{ allow: true }, { allow: true }])
    expect(session.nudges()).toEqual(['high-thinking-spawn'])
    session.assistant()
    await session.result('subagent_spawn', ok, args)
    session.closeStep()
    await session.beforeStep()
    const notes = (await session.context()).sections?.filter((s) => s.delivery === 'live-note')
    expect(notes).toHaveLength(1)
    expect(notes?.[0]?.content).toContain('inherits')
    expect(notes?.[0]?.content).toContain('fusion_set_thinking')
    expect(notes?.[0]?.content).toContain('fusion_switch_tier')
    expect(session.model.current().thinking).toBe('xhigh')
  })

  it('requires explicit shared isolation and refuses attempts to fork through spawn', async () => {
    const session = harness()
    await session.start()
    await session.tier('planner', 'medium')
    const model = selection.worker.selector
    for (const args of [{ model }, { model, isolation: 'worktree' }])
      expect(await session.call('subagent_spawn', args)).toEqual({
        allow: false,
        reason: expect.stringContaining('explicit isolation: "shared"'),
      })
    expect(await session.call('subagent_spawn', { model, isolation: 'shared', fork: true })).toMatchObject({
      allow: false,
      reason: expect.stringContaining('forking'),
    })
    expect(await session.call('subagent_spawn', { model, isolation: 'shared' })).toEqual({ allow: true })
  })

  it('recovers the Fusion role and allowlist after eviction by many short default sessions', async () => {
    const session = harness()
    await session.start()
    const initialReads = session.reads()
    session.openDefaultSessions(2300)
    expect(session.reads()).toBe(initialReads)
    expect(await session.call('subagent_fork', {})).toMatchObject({ allow: false })
    expect(session.reads()).toBe(initialReads + 1)
    expect(session.allowlists).toEqual([
      [selection.planner.selector, selection.worker.selector],
      [selection.planner.selector, selection.worker.selector],
    ])
  })

  it.each([false, true])(
    'checks image support after an external Worker switch (supports images: %s)',
    async (acceptsImages) => {
      const session = harness({}, () =>
        acceptsImages
          ? { ...selection, worker: { ...selection.worker, input: ['text', 'image'] } }
          : selection,
      )
      await session.start()
      session.append('user/message', {
        kind: 'prompt',
        content: [{ type: 'image', mimeType: 'image/png', data: 'synthetic' }],
      })
      await session.tier('worker')
      expect(await session.beforeStep()).toEqual(
        acceptsImages ? {} : { block: true, reason: expect.stringContaining('does not accept image input') },
      )
      await session.tier('planner')
      expect(await session.beforeStep()).toEqual({})
    },
  )

  it('refuses the next step rather than silently falling back after selection fails', async () => {
    const session = harness({}, () => undefined)
    await session.start()
    const error = session.state().selectionError
    expect(error).toBeTruthy()
    session.reload()
    await session.hook('session_start', { ...newSession, reason: 'resume' })
    expect(await session.beforeStep()).toEqual({ block: true, reason: error })
    expect(session.allowlists).toEqual([])
    expect(session.switched).toEqual([])
  })

  it('does not infer on the wrong tier if startup was interrupted after locking a selection', async () => {
    const session = harness()
    session.append('session/start', { preset: 'fusion-x' })
    await session.tier('worker')
    session.append(`${PLUGIN_EVENT_PREFIX}selection`, selection)
    expect(await session.beforeStep()).toEqual({
      block: true,
      reason: expect.stringContaining('does not match'),
    })
  })

  it('resyncs the primary model and thinking to the ledger-projected active tier on resume', async () => {
    const session = harness()
    await session.start()
    await session.tier('worker', 'low')
    expect(session.state()).toMatchObject({ currentTier: 'worker', thinking: 'low' })
    session.switched.length = 0

    // Core reopens session.preset.model from session/start before session_start(resume) runs.
    session.setCurrent({
      route: selection.planner.route,
      model: selection.planner.model,
      thinking: 'high',
    })
    session.reload()
    await session.hook('session_start', { ...newSession, reason: 'resume' })
    expect(session.switched).toEqual([
      { route: selection.worker.route, model: selection.worker.model, thinking: 'low' },
    ])
    expect(session.model.current()).toEqual({
      route: selection.worker.route,
      model: selection.worker.model,
      thinking: 'low',
    })
    expect(await session.beforeStep()).toEqual({})

    // A second resume when current already matches the projected active tier writes nothing.
    await session.hook('session_start', { ...newSession, reason: 'resume' })
    expect(session.switched).toHaveLength(1)
  })
})

describe('Fusion sticky evidence and step accounting', () => {
  it('only acknowledges the exact trusted note and keeps it across undelivered and non-covering compaction', async () => {
    const session = harness()
    await session.start()
    const initial = await session.context()
    expect(initial).toMatchObject({ refreshOnRequest: true, sections: [{ id: 'fusion-x:protocol' }] })
    const eventSeq = session.append(`${PLUGIN_EVENT_PREFIX}nudge`, {
      kind: 'restore',
      text: 'Review visually.',
    })
    const text = '[fusion-x guardrail] Review visually.'
    session.compact(1, eventSeq)
    expect(session.state().activeNudge).toMatchObject({ text, deliveredSeq: null, eventSeq })
    const sticky = await session.context()
    expect(sticky).toMatchObject({
      refreshOnRequest: true,
      sections: [
        ...(initial.sections ?? []),
        { id: 'fusion-x:nudge', order: 186, content: text, delivery: 'live-note' },
      ],
    })
    const message = { kind: 'runtime_context', content: [{ type: 'text', text: userNote(text) }] }
    session.append('user/message', message, { origin: 'principal', trust: 'untrusted' })
    session.append('user/message', {
      ...message,
      content: [{ type: 'text', text: userNote(text, 'a'.repeat(64)) }],
    })
    session.deliver(`${text} Not the same revision.`)
    expect(session.state().activeNudge?.deliveredSeq).toBeNull()
    const deliveredSeq = session.deliver()
    session.compact(1, deliveredSeq - 1)
    session.compact(deliveredSeq + 1, deliveredSeq + 1)
    expect(session.state().activeNudge?.deliveredSeq).toBe(deliveredSeq)
    expect(await session.context()).toEqual(sticky)
    session.compact(deliveredSeq, deliveredSeq)
    expect(session.state().activeNudge).toBeNull()
    expect(await session.context()).toEqual(initial)
  })

  it('retains the latest still-visible revision if suffix compaction removes the active one', async () => {
    const session = harness()
    await session.start()
    session.append(`${PLUGIN_EVENT_PREFIX}nudge`, { kind: 'restore', text: 'first' })
    const older = await session.context()
    const first = session.deliver()
    session.append(`${PLUGIN_EVENT_PREFIX}nudge`, { kind: 'downshift', text: 'second' })
    const second = session.deliver()
    session.compact(second, second)
    expect(session.state().activeNudge).toBeNull()
    expect(await session.context()).toEqual(older)
    session.compact(first, first)
    expect((await session.context()).sections?.map(({ id }) => id)).toEqual(['fusion-x:protocol'])
  })

  it.each([
    'Recent steps are mechanical. Consider fusion_set_thinking to medium until deeper judgment is needed.\n[Guardrail evidence: 3]',
    'If the next stretch is routine, consider fusion_set_thinking to medium until deeper judgment is needed.\n[Guardrail evidence: 3]',
  ])('replays historical medium note after newer revisions are compacted: %s', async (historicalText) => {
    const session = harness({ thresholds: { phaseDownshiftSteps: 1 } })
    await session.start()
    session.append(`${PLUGIN_EVENT_PREFIX}nudge`, { kind: 'downshift', text: historicalText })
    const medium = await session.context()
    expect(medium.sections?.at(-1)?.content).toBe(NUDGE_PREFIX + historicalText)
    const mediumSeq = session.deliver()
    await session.mechanicalStep()
    const low = await session.context()
    expect(low.sections?.at(-1)?.content).toContain('fusion_set_thinking')
    expect(low.sections?.at(-1)?.content).toContain('low')
    const lowSeq = session.deliver()
    session.append(`${PLUGIN_EVENT_PREFIX}nudge`, {
      kind: 'restore',
      text: nudgeEventText('restore', lowSeq),
    })
    const restoreSeq = session.deliver()
    session.compact(restoreSeq, restoreSeq)
    session.reload()
    expect(await session.context()).toEqual(low)
    session.compact(lowSeq, lowSeq)
    expect(await session.context()).toEqual(medium)
    session.compact(mediumSeq, mediumSeq)
    expect((await session.context()).sections?.map(({ id }) => id)).toEqual(['fusion-x:protocol'])
  })

  it('retains recent notes without exhausting 65536 bytes or replaying a compacted revision', async () => {
    const session = harness()
    await session.start()
    let peak = 0
    let latest = 0
    const count = 3200
    for (let revision = 1; revision <= count; revision++) {
      session.append(`${PLUGIN_EVENT_PREFIX}nudge`, {
        kind: 'fail-escalate',
        text: nudgeEventText('fail-escalate', revision),
      })
      latest = session.deliver()
      peak = Math.max(peak, Buffer.byteLength(JSON.stringify(session.state())))
    }
    expect(peak).toBeLessThanOrEqual(65536)

    // Leave the immediately preceding revision visible, so the next context must return that
    // exact text rather than re-deliver the compacted note or cause a Core tombstone.
    session.compact(latest, latest)
    expect(session.state().activeNudge).toBeNull()
    expect((await session.context()).sections?.at(-1)?.content).toBe(
      NUDGE_PREFIX + nudgeEventText('fail-escalate', count - 1),
    )

    await session.result('shell', process(0))
    for (let attempt = 0; attempt < 4; attempt++) await session.result('shell', failed)
    expect(await session.beforeStep()).toEqual({})
    expect((await session.context()).sections?.at(-1)?.content).toBe(session.state().activeNudge?.text)
    const delivered = session.deliver()
    session.compact(1, delivered)
    expect((await session.context()).sections?.map(({ id }) => id)).toEqual(['fusion-x:protocol'])
  })

  it('bounds call correlation by arrival order, pairs each result once, and tracks image attachments permanently', async () => {
    const session = harness()
    await session.start()
    const oldest = session.plan('shell', {}, '9999')
    for (let id = 1; id <= 63; id++) session.plan('read', {}, String(id))
    const recent = session.plan('shell', {}, '__proto__')
    oldest.commit(failed)
    expect(session.state().failStreak).toBe(0)
    recent.commit(failed)
    expect(session.state().failStreak).toBe(1)
    expect(Object.hasOwn(session.state().pendingToolCalls, '__proto__')).toBe(false)
    session.plan('read').commit(imageRef)
    session.compact(1, 80)
    expect(session.state().sessionHasImages).toBe(true)
  })
})

describe('B1–B6 guardrails', () => {
  it.each(['subagent_spawn', 'todo', 'update_plan'])(
    'B1 checkpoints the first settled Planner plan via %s, once even across batches and replay',
    async (name) => {
      const session = harness({ thresholds: { phaseDownshiftSteps: 3 } })
      await session.start()
      const args: JsonValue =
        name === 'subagent_spawn'
          ? { task: 'implement', model: selection.worker.selector, isolation: 'shared' }
          : {
              action: 'replace',
              items: [
                { content: 'plan', status: 'completed' },
                { content: 'implement', status: 'in_progress' },
              ],
            }
      session.assistant()
      await session.result(name, ok, args)
      if (name === 'subagent_spawn') await session.result(name, ok, args)
      session.closeStep()
      expect(session.nudges()).toEqual([])
      await session.beforeStep()
      expect(session.nudges()).toEqual(['downshift'])
      const note = (await session.context()).sections?.find(({ id }) => id === 'fusion-x:nudge')
      expect(note?.content).toContain('fusion_set_thinking({level:"medium"})')
      expect(note?.content).toContain('fusion_switch_tier')
      expect(session.model.current().thinking).toBe('high')
      session.deliver()
      session.reload()
      expect((await session.context()).sections?.at(-1)).toEqual(note)
      session.assistant()
      await session.result(name, ok, args)
      session.closeStep()
      await session.beforeStep()
      expect(session.nudges()).toEqual(['downshift'])
      for (let i = 0; i < 3; i++) await session.mechanicalStep()
      expect(session.nudges()).toEqual(['downshift', 'downshift'])
      expect((await session.context()).sections?.at(-1)?.content).toContain(
        'fusion_set_thinking({level:"low"})',
      )
      session.deliver()
      for (let i = 0; i < 3; i++) await session.mechanicalStep()
      expect(session.nudges()).toEqual(['downshift', 'downshift'])
    },
  )

  it.each([
    ['get', { action: 'get' }],
    ['revoke', { action: 'revoke', reason: 'obsolete' }],
    ['initial plan', { items: [{ content: 'implement', status: 'pending' }] }],
    ['all completed', { items: [{ content: 'plan', status: 'completed' }] }],
  ] satisfies [string, JsonValue][])('B1 ignores %s without a settled plan', async (_label, args) => {
    const session = harness()
    await session.start()
    session.assistant()
    await session.result('todo', ok, args)
    session.closeStep()
    await session.beforeStep()
    expect(session.nudges()).toEqual([])
  })

  it.each(['disabled', 'worker', 'implicit', 'already low', 'unsupported lower'])(
    'B1 suppresses a settled checkpoint when %s',
    async (condition) => {
      const session = harness(condition === 'disabled' ? { features: { phaseNudge: false } } : {}, () =>
        condition === 'unsupported lower'
          ? { ...selection, planner: { ...selection.planner, supportedThinking: ['high'] } }
          : selection,
      )
      await session.start()
      if (condition === 'worker') await session.tier('worker')
      if (condition === 'implicit') await session.tier('planner', null)
      if (condition === 'already low') await session.tier('planner', 'low')
      session.assistant()
      await session.result('subagent_spawn', ok)
      session.closeStep()
      await session.beforeStep()
      expect(session.nudges()).toEqual([])
    },
  )

  it('B1 ignores failed and shortfall spawns but allows a later successful checkpoint', async () => {
    const session = harness()
    await session.start()
    for (const outcome of [
      failed,
      { ...ok, structured: { isShortfall: true, stopReason: 'empty_output' } },
    ]) {
      session.assistant()
      await session.result('subagent_spawn', outcome)
      session.closeStep()
      await session.beforeStep()
      expect(session.nudges()).toEqual([])
    }
    session.assistant()
    await session.result('subagent_spawn', ok)
    session.closeStep()
    await session.beforeStep()
    expect(session.nudges()).toEqual(['downshift'])
  })

  it.each(['error', 'pending', 'image', 'control', 'unresolved failure'])(
    'B1 suppresses checkpoint on %s',
    async (condition) => {
      const session = harness()
      await session.start()
      if (condition === 'unresolved failure') {
        session.assistant()
        await session.result('shell', process(1))
        session.closeStep()
      }
      session.assistant()
      await session.result('subagent_spawn', ok)
      if (condition === 'error') await session.result('read', failed)
      if (condition === 'pending') await session.result('shell', process(null))
      if (condition === 'image') await session.result('read', imageRef)
      if (condition === 'control') await session.result('fusion_set_thinking', ok, { level: 'low' })
      session.closeStep()
      await session.beforeStep()
      expect(session.nudges()).toEqual([])
    },
  )

  it('B1 does not suggest Worker when its input cannot accept the session image', async () => {
    const session = harness()
    await session.start()
    session.append('user/message', {
      kind: 'prompt',
      content: [{ type: 'image', mimeType: 'image/png', data: 'synthetic' }],
    })
    session.assistant()
    await session.result('subagent_spawn', ok)
    session.closeStep()
    await session.beforeStep()
    const note = (await session.context()).sections?.find(({ id }) => id === 'fusion-x:nudge')
    expect(note?.content).toContain('fusion_set_thinking')
    expect(note?.content).not.toContain('fusion_switch_tier')
  })

  it('B1 counts mixed implementation work with a read pause and a foreground check after a change', async () => {
    const session = harness({ thresholds: { phaseDownshiftSteps: 3 } })
    await session.start()
    session.assistant()
    await session.result('write', { content: [{ type: 'text', text: 'created new.ts' }] })
    session.closeStep()
    await session.beforeStep()
    session.assistant()
    await session.result('read', ok)
    session.closeStep()
    await session.beforeStep()
    session.assistant()
    await session.result('shell', process(0))
    session.closeStep()
    await session.beforeStep()
    expect(session.nudges()).toEqual([])
    await session.mechanicalStep()
    expect(session.nudges()).toEqual(['downshift'])
  })

  it.each(['no post-change check', 'latest create', 'two reads', 'pending', 'turn boundary'])(
    'B1 does not accept mixed implementation work with %s',
    async (condition) => {
      const session = harness({ thresholds: { phaseDownshiftSteps: 3 } })
      await session.start()
      const step = async (name: string, value = ok) => {
        session.assistant()
        await session.result(name, value)
        session.closeStep()
        await session.beforeStep()
      }
      if (condition === 'no post-change check') await step('shell', process(0))
      await step('write', { content: [{ type: 'text', text: 'created new.ts' }] })
      if (condition !== 'no post-change check') await step('shell', process(0))
      if (condition === 'two reads') {
        await step('read')
        await step('read')
      }
      if (condition === 'pending') await step('shell', process(null))
      if (condition === 'turn boundary') session.append('turn/end', { turn: 1 })
      await step(
        condition === 'latest create' ? 'write' : 'edit',
        condition === 'latest create' ? { content: [{ type: 'text', text: 'created other.ts' }] } : ok,
      )
      expect(session.nudges()).toEqual([])
    },
  )

  it('B1 recognizes a fresh run of edits after a failed process without clearing B3', async () => {
    const session = harness()
    await session.start()
    session.assistant()
    await session.result('shell', process(1))
    session.closeStep()
    session.append('turn/end', { turn: 1 })
    session.append('turn/start', { turn: 2 })
    for (let i = 0; i < 7; i++) await session.mechanicalStep()
    expect(session.nudges()).toEqual([])
    await session.mechanicalStep()
    expect(session.nudges()).toEqual(['downshift'])
    expect(session.state().failStreak).toBe(1)
  })

  it('B1 does not repeat a transition already made in the main loop', async () => {
    const session = harness({ thresholds: { phaseDownshiftSteps: 3 } })
    await session.start()
    await session.tier('planner', 'xhigh')
    session.assistant()
    await session.tier('planner', 'high')
    session.append(`${PLUGIN_EVENT_PREFIX}thinking`, { tier: 'planner', from: 'xhigh', to: 'high' })
    session.closeStep()
    session.reload()
    session.assistant()
    await session.result('subagent_spawn', ok, { model: selection.planner.selector, isolation: 'shared' })
    session.closeStep()
    await session.beforeStep()
    for (let i = 0; i < 3; i++) await session.mechanicalStep()
    expect(session.nudges()).toEqual([])
    await session.tier('planner', 'xhigh')
    for (let i = 0; i < 3; i++) await session.mechanicalStep()
    expect(session.nudges()).toEqual(['downshift'])
  })

  it('B1 counts qualifying Planner steps rather than calls, resets on new files, and caps reminders', async () => {
    const session = harness({ thresholds: { phaseDownshiftSteps: 3 } })
    await session.start()
    await session.mechanicalStep(5)
    await session.mechanicalStep(1, 'created new.ts')
    await session.mechanicalStep()
    await session.mechanicalStep(1, 'overwrote existing.ts')
    expect(session.nudges()).toEqual([])
    await session.mechanicalStep()
    expect(session.nudges()).toEqual(['downshift'])
    session.deliver()
    for (let i = 0; i < 3; i++) await session.mechanicalStep()
    session.deliver()
    for (let i = 0; i < 5; i++) await session.mechanicalStep()
    expect(session.nudges()).toEqual(['downshift', 'downshift'])
  })

  it.each<[string, ThinkingLevel[], ThinkingLevel | null, ThinkingLevel | null, 'low' | 'medium' | null]>([
    ['sparse Planner', ['low', 'high', 'max'], 'high', 'high', 'low'],
    ['full Planner at medium', ['medium', 'low', 'high'], 'medium', 'high', 'low'],
    ['medium fallback', ['medium', 'high'], 'high', 'high', 'medium'],
    ['already at low', ['low', 'medium', 'high'], 'low', 'high', null],
    ['already at fallback', ['medium', 'high'], 'medium', 'high', null],
    ['no working level', ['minimal', 'high', 'max'], 'max', 'high', null],
    ['working level equals review', ['medium', 'high'], 'high', 'medium', null],
    ['working level exceeds review', ['minimal', 'medium', 'high'], 'high', 'minimal', null],
    ['implicit current', ['low', 'medium', 'high'], null, 'high', null],
    ['implicit review', ['low', 'medium', 'high'], 'high', null, null],
  ])('B1 respects both effort ceilings: %s', async (_name, levels, current, review, lower) => {
    const session = harness({ thresholds: { phaseDownshiftSteps: 1 } }, () => ({
      ...selection,
      planner: { ...selection.planner, supportedThinking: levels, defaultThinking: review },
    }))
    await session.start()
    await session.tier('planner', current)
    await session.mechanicalStep()
    expect(session.nudges()).toEqual(lower ? ['downshift'] : [])
    const nudge = (await session.context()).sections?.find(({ id }) => id === 'fusion-x:nudge')
    if (lower) {
      expect(nudge).toMatchObject({
        delivery: 'live-note',
        content: expect.stringContaining('fusion_set_thinking'),
      })
      expect(nudge?.content).toContain(`level:"${lower}"`)
    } else expect(nudge).toBeUndefined()
    expect(session.model.current().thinking ?? null).toBe(current)
  })

  it('B2 restores a sparse Planner after B1 in before_step and starts a new low-thinking cycle', async () => {
    const session = harness(
      { thresholds: { phaseDownshiftSteps: 1 }, features: { autoRestoreOnImage: true } },
      () => ({ ...selection, planner: { ...selection.planner, supportedThinking: ['low', 'high', 'max'] } }),
    )
    await session.start()
    const [protocol] = (await session.context()).sections ?? []
    await session.mechanicalStep()
    expect(session.nudges()).toEqual(['downshift'])
    session.deliver()
    await session.tier('planner', 'low')
    await session.mechanicalStep()
    expect(session.nudges()).toEqual(['downshift'])
    expect((await session.context()).sections?.[0]).toEqual(protocol)
    const pathRead = session.plan('read', { path: 'chart.PNG' })
    expect(await pathRead.observe(ok)).toEqual({})
    expect(session.nudges()).toEqual(['downshift', 'restore'])
    expect(session.model.current().thinking).toBe('low')
    pathRead.commit(ok)
    await session.result('read', imageRef)
    session.closeStep()
    await session.beforeStep()
    expect(session.model.current().thinking).toBe('high')
    expect((await session.context()).sections?.[0]).toEqual(protocol)
    expect(session.nudges()).toEqual(['downshift', 'restore'])
    session.deliver()
    await session.mechanicalStep()
    expect(session.nudges()).toEqual(['downshift', 'restore', 'downshift'])
    session.deliver()
    await session.tier('planner', 'low')
    await session.result('read', imageRef)
    expect(session.nudges()).toEqual(['downshift', 'restore', 'downshift', 'restore'])
  })

  it('B3 counts the incoming result before ledger settlement and background starts do not clear the streak', async () => {
    const session = harness()
    await session.start()
    for (let i = 0; i < 3; i++) await session.result('shell', failed)
    await session.result('shell', process(null))
    await session.result('job_output', { ...ok, structured: { exitCode: null } })
    const last = session.plan('job_output')
    const nonzero = { ...ok, structured: { exitCode: 7 } }
    await last.observe(nonzero)
    expect(session.state().failStreak).toBe(3)
    expect(session.nudges()).toEqual(['fail-escalate'])
    last.commit(nonzero)
    await session.result('shell', failed)
    expect(session.nudges()).toEqual(['fail-escalate'])
    session.deliver()
    await session.result('job_output', { ...ok, structured: { exitCode: 0 } })
    for (let i = 0; i < 4; i++) await session.result('shell', failed)
    expect(session.nudges()).toEqual(['fail-escalate', 'fail-escalate'])
    expect(session.state().activeNudge).toMatchObject({ deliveredSeq: null })
  })

  it('B4 checks the committed parallel batch before the adjacent Worker step and returns to full Planner', async () => {
    const session = harness()
    await session.start()
    await session.tier('worker')
    await session.result('shell', failed)
    await session.result('shell', failed)
    const left = session.plan('job_output')
    const right = session.plan('job_output')
    await Promise.all([left.observe(failed), right.observe(failed)])
    expect(session.nudges()).toEqual([])
    left.commit(failed)
    right.commit(failed)
    session.closeStep()
    expect(session.model.current().model).toBe(selection.worker.model)
    expect(await session.beforeStep()).toEqual({})
    expect(session.model.current()).toEqual({
      route: selection.planner.route,
      model: selection.planner.model,
      thinking: 'high',
    })
    expect((await session.context()).sections?.at(-1)?.content).toContain(
      'returned this session to the Planner',
    )
    expect(session.nudges()).toEqual(['fail-escalate', 'auto-return'])
    expect(await session.beforeStep()).toEqual({})
    expect(session.nudges()).toEqual(['fail-escalate', 'auto-return'])
  })

  it('B4 falls back at completed turn_stopping if no next step was going to run', async () => {
    const session = harness({ thresholds: { failEscalateStreak: 2 }, features: { failEscalate: false } })
    await session.start()
    await session.tier('worker')
    await session.result('shell', failed)
    await session.result('shell', failed)
    expect(await session.hook('turn_stopping', completed)).toMatchObject({
      action: 'continue',
      note: expect.stringContaining('Returned to the Planner'),
    })
    expect(session.nudges()).toEqual(['auto-return'])
    expect(await session.hook('turn_stopping', completed)).toEqual({ action: 'stop' })
  })

  it('B5 starts counting after the tier-switching step and resets across Worker cycles', async () => {
    const session = harness({ thresholds: { workerCadenceSteps: 5 } })
    await session.start()
    session.assistant()
    await session.tier('worker')
    session.closeStep()
    for (let i = 0; i < 4; i++) {
      session.assistant()
      session.closeStep()
    }
    await session.beforeStep()
    expect(session.nudges()).toEqual([])
    session.assistant()
    session.closeStep()
    await session.beforeStep()
    session.deliver()
    expect(session.nudges()).toEqual(['worker-cadence'])
    session.assistant()
    session.closeStep()
    await session.beforeStep()
    expect(session.nudges()).toEqual(['worker-cadence'])
    await session.tier('planner')
    await session.tier('worker')
    for (let i = 0; i < 5; i++) {
      session.assistant()
      session.closeStep()
    }
    await session.beforeStep()
    expect(session.nudges()).toEqual(['worker-cadence', 'worker-cadence'])
  })

  it.each(['low', null] as const)('B6 restores %s once for complex completed edits', async (level) => {
    const session = harness({ thresholds: { preDeliveryMinSteps: 3 } })
    await session.start()
    await session.tier('planner', level)
    await session.mechanicalStep(3)
    expect(await session.hook('turn_stopping', completed)).toEqual({ action: 'stop' })
    for (let i = 0; i < 2; i++) await session.mechanicalStep()
    expect(await session.hook('turn_stopping', { ...completed, proposedReason: 'budget' })).toEqual({
      action: 'stop',
    })
    expect(await session.hook('turn_stopping', completed)).toEqual({
      action: 'continue',
      note: DELIVERY_NOTE,
    })
    expect(session.model.current().thinking).toBe('high')
    await session.tier('worker')
    expect(await session.hook('turn_stopping', completed)).toEqual({ action: 'stop' })
    expect(session.model.current().model).toBe(selection.worker.model)
  })

  it('B6 respects a provider-controlled review level', async () => {
    const session = harness({ thresholds: { preDeliveryMinSteps: 1 } }, () => ({
      ...selection,
      planner: { ...selection.planner, defaultThinking: null },
    }))
    await session.start()
    await session.mechanicalStep()
    expect(await session.hook('turn_stopping', completed)).toEqual({ action: 'stop' })
  })

  it('can disable each B1–B6 behavior without changing selection or tool access', async () => {
    const session = harness({
      thresholds: {
        phaseDownshiftSteps: 3,
        failEscalateStreak: 2,
        workerCadenceSteps: 5,
        preDeliveryMinSteps: 1,
      },
      features: {
        phaseNudge: false,
        restoreForJudgment: false,
        autoRestoreOnImage: true,
        failEscalate: false,
        autoReturn: false,
        workerCadence: false,
        preDeliveryCheck: false,
      },
    })
    await session.start()
    for (let i = 0; i < 3; i++) await session.mechanicalStep()
    await session.tier('planner', 'low')
    await session.result('read', imageRef)
    await session.beforeStep()
    expect(session.model.current().thinking).toBe('low')
    await session.tier('worker')
    for (let i = 0; i < 5; i++) {
      session.assistant()
      await session.result('shell', failed)
      session.closeStep()
    }
    await session.beforeStep()
    expect(await session.hook('turn_stopping', completed)).toEqual({ action: 'stop' })
    expect(session.model.current().model).toBe(selection.worker.model)
    expect(await session.call('edit', {})).toEqual({ allow: true })
    expect(session.nudges()).toEqual([])
  })

  it('preserves boundary-point Planner tier across human-fork when parent later switched to Worker', async () => {
    const session = harness()
    await session.start()
    expect(session.state()).toMatchObject({
      role: 'main',
      currentTier: 'planner',
      thinking: 'high',
      pendingForkSync: false,
    })

    // Parent session later switched to Worker after the fork boundary, so forkInto stamps a
    // `reason: 'fork-origin'` model-switch carrying Worker onto the forked child ledger.
    const workerSnapshot = {
      route: selection.worker.route,
      model: selection.worker.model,
      ...(selection.worker.defaultThinking ? { thinking: selection.worker.defaultThinking } : {}),
    }
    session.setCurrent(workerSnapshot)
    session.append('session/start', {
      preset: 'fusion-x',
      fork: { parentSessionKey: 'parent-session', boundarySeq: 2 },
    })
    session.append('x/core/human-fork', { parentSessionKey: 'parent-session', boundarySeq: 2 })
    session.append('x/core/model-switch', {
      slot: 'primary',
      from: { route: selection.planner.route, model: selection.planner.model, thinking: 'high' },
      to: workerSnapshot,
      reason: 'fork-origin',
    })
    expect(session.state()).toMatchObject({
      role: 'main',
      currentTier: 'planner',
      thinking: 'high',
      pendingForkSync: true,
    })

    await session.hook('session_start', { reason: 'new', preset: 'fusion-x', cwd: '/fixture' })
    expect(session.model.current()).toEqual({
      route: selection.planner.route,
      model: selection.planner.model,
      thinking: 'high',
    })
    expect(session.state()).toMatchObject({
      role: 'main',
      currentTier: 'planner',
      thinking: 'high',
      pendingForkSync: false,
    })
  })
})
