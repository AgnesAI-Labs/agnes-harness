import { readFileSync } from 'node:fs'
import type {
  AvailableSessionModel,
  HookContext,
  HookEvent,
  HookHandler,
  HookPayloadMap,
  PrimaryModelSnapshot,
  ServiceContext,
  ServiceDef,
} from '@agnes/extension-api'
import { pluginRowSource } from '@agnes/host'
import type { OwnedStore } from '@agnes/plugin-runtime'
import type { EventEnvelope, JsonValue, ThinkingLevel } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { DELIVERY_NOTE, NUDGE_PREFIX, nudgeEventText } from '../src/guardrails.js'
import { registerHooks } from '../src/hooks.js'
import { fusionProjection, PLUGIN_EVENT_PREFIX } from '../src/projection.js'
import { peekStagedSelection, registerServices } from '../src/services.js'
import type { FusionPlugin, FusionSelection } from '../src/types.js'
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
    expect(new Set(fusionProjection.inputEventTypes).size).toBe(18)
    expect(fusionProjection.inputEventTypes).toEqual(declared.inputEventTypes)
    expect(fusionProjection.maxStateBytes).toBe(65536)
  })

  it.each(['new', 'resume'] as const)(
    'leaves a %s default session inactive without caching permanent none or touching allowlists',
    async (reason) => {
      const session = harness()
      if (reason === 'new') {
        expect(session.hook('session_start', { ...newSession, reason, preset: 'standard' })).toBeUndefined()
        expect(session.reads()).toBe(0)
      } else {
        await session.hook('session_start', { ...newSession, reason, preset: 'standard' })
      }
      const readsBeforeIrrelevant = session.reads()
      expect(session.call('edit', {})).toEqual({ allow: true })
      expect(session.reads()).toBe(readsBeforeIrrelevant)
      expect(await session.beforeStep()).toEqual({})
      expect(await session.context()).toEqual({})
      expect(await session.call('subagent_fork', {})).toEqual({ allow: true })
      expect(await session.plan('shell').observe(failed)).toEqual({})
      expect(await session.hook('turn_stopping', completed)).toEqual({ action: 'stop' })
      expect(await session.hook('compact', compactPayload)).toBeUndefined()
      expect(session.allowlists).toEqual([])
      expect(session.switched).toEqual([])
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

  it('promotes or resets role cleanly when human-forking across standard <-> fusion-x hot-switch boundaries', async () => {
    // (a) standard Turn 1 (selection === null) -> hot-switch fusion-x -> human-fork Turn 1 => role: 'main', isChild: false
    const intoFusion = harness()
    intoFusion.append('session/start', { preset: 'standard' })
    intoFusion.append('user/message', {
      kind: 'prompt',
      content: [{ type: 'image', mimeType: 'image/png', data: 'img' }],
    })
    intoFusion.append('turn/end', { turn: 1 })
    expect(intoFusion.state()).toMatchObject({
      role: 'none',
      isChild: false,
      selection: null,
      sessionHasImages: true,
    })

    intoFusion.append('session/start', { preset: 'fusion-x', parent: { key: 'parent-std', boundarySeq: 3 } })
    // Even if a hook inspected state before human-fork, it must not permanently poison childSessions.
    expect(await intoFusion.context()).toMatchObject({ sections: [{ id: 'fusion-x:worker' }] })
    intoFusion.append('x/core/human-fork', {}, { origin: 'system', trust: 'trusted' })
    expect(intoFusion.state()).toMatchObject({
      role: 'main',
      isChild: false,
      selection: null,
      sessionHasImages: true,
    })
    await intoFusion.hook('session_start', { ...newSession, reason: 'resume' })
    expect(intoFusion.state()).toMatchObject({ role: 'main', isChild: false, selection })
    expect(await intoFusion.context()).toMatchObject({ sections: [{ id: 'fusion-x:protocol' }] })
    expect(await intoFusion.call('subagent_fork', {})).toMatchObject({ allow: false })
    expect(intoFusion.allowlists).toEqual([[selection.planner.selector, selection.worker.selector]])

    // (b) fusion-x Turn 1 -> hot-switch standard -> human-fork Turn 1 => role: 'none', isChild: false, clean non-Fusion state
    const intoStandard = harness({ thresholds: { phaseDownshiftSteps: 1, preDeliveryMinSteps: 2 } })
    await intoStandard.start()
    intoStandard.append('user/message', {
      kind: 'prompt',
      content: [{ type: 'image', mimeType: 'image/png', data: 'img' }],
    })
    await intoStandard.tier('planner', 'xhigh')
    const spawnArgs = { model: selection.worker.selector, isolation: 'shared' }
    expect(await intoStandard.call('subagent_spawn', spawnArgs)).toEqual({ allow: true })
    intoStandard.deliver()
    intoStandard.assistant()
    await intoStandard.result('subagent_spawn', ok, spawnArgs)
    intoStandard.closeStep()
    await intoStandard.mechanicalStep()
    intoStandard.deliver()
    await intoStandard.mechanicalStep()
    await intoStandard.tier('planner', 'low')
    expect(await intoStandard.hook('turn_stopping', completed)).toEqual({
      action: 'continue',
      note: DELIVERY_NOTE,
    })
    expect(intoStandard.state()).toMatchObject({
      role: 'main',
      fileModified: true,
      modifiedStepCount: 2,
      subagentSpawnCount: 1,
      deliveryChecked: true,
      highSpawnNotified: true,
      sessionHasImages: true,
    })

    intoStandard.append('session/start', {
      preset: 'standard',
      parent: { key: 'parent-fusion', boundarySeq: 20 },
    })
    intoStandard.append('x/core/human-fork', {}, { origin: 'system', trust: 'trusted' })
    expect(intoStandard.state()).toMatchObject({
      role: 'none',
      isChild: false,
      selection: null,
      selectionError: null,
      currentTier: 'planner',
      thinking: null,
      visibleNudges: [],
      downshiftCount: 0,
      highSpawnNotified: false,
      activeNudge: null,
      deliveryChecked: false,
      fileModified: false,
      modifiedStepCount: 0,
      subagentSpawnCount: 0,
      sessionHasImages: true,
    })
    expect(await intoStandard.context()).toEqual({})
    expect(await intoStandard.call('subagent_fork', {})).toEqual({ allow: true })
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

  it('keeps active Fusion sessions unaffected by many short default sessions and recovers allowlist on reload', async () => {
    const session = harness()
    await session.start()
    const initialReads = session.reads()
    session.openDefaultSessions(2300)
    expect(session.reads()).toBe(initialReads)
    expect(await session.call('subagent_fork', {})).toMatchObject({ allow: false })
    expect(session.reads()).toBe(initialReads + 1)
    expect(session.allowlists).toEqual([[selection.planner.selector, selection.worker.selector]])
    session.reload()
    expect(await session.call('subagent_fork', {})).toMatchObject({ allow: false })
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
})

function liveSessionHarness() {
  const hooks = new Map<HookEvent, unknown>()
  const services: ServiceDef[] = []
  const values = new Map<string, JsonValue>()
  const store: OwnedStore = {
    scan(input) {
      const entries = [...values.entries()]
        .filter(([key]) => key.startsWith(input.prefix) && (input.cursor === undefined || key > input.cursor))
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      const rows = entries
        .slice(0, input.limit)
        .map(([key, value]) => ({ key, value: structuredClone(value) }))
      const last = rows.at(-1)
      return { rows, ...(entries.length > rows.length && last ? { nextCursor: last.key } : {}) }
    },
    get(key) {
      const value = values.get(key)
      return value === undefined ? undefined : structuredClone(value)
    },
    set(key, value) {
      values.set(key, structuredClone(value))
    },
    delete(key) {
      values.delete(key)
    },
    transaction(work) {
      return work()
    },
  }
  const catalogModels: AvailableSessionModel[] = [
    {
      route: 'anthropic',
      provider: 'anthropic',
      id: 'claude-opus-4-6',
      name: 'claude-opus-4-6',
      authType: 'api-key',
      reasoning: true,
      input: ['text', 'image'],
      thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
      contextWindow: 200_000,
      cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 1.5 },
    },
    {
      route: 'openai',
      provider: 'openai',
      id: 'gpt-5-mini',
      name: 'gpt-5-mini',
      authType: 'api-key',
      reasoning: true,
      input: ['text'],
      thinkingLevels: ['low', 'medium'],
      contextWindow: 200_000,
      cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0.1 },
    },
    {
      route: 'google',
      provider: 'google',
      id: 'gemini-3-flash',
      name: 'gemini-3-flash',
      authType: 'api-key',
      reasoning: true,
      input: ['text', 'image'],
      thinkingLevels: ['low', 'medium', 'high'],
      contextWindow: 200_000,
      cost: { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.05 },
    },
  ]
  const rows: EventEnvelope[] = []
  let state = fusionProjection.init()
  let current: PrimaryModelSnapshot = { route: 'openai', model: 'gpt-5-mini' }
  const switched: { route: string; model: string; thinking?: ThinkingLevel | null }[] = []
  const allowlistCalls: (readonly string[] | undefined)[] = []
  const sessionKey = 'live-session'
  function append(type: string, data: JsonValue, extra: Partial<EventEnvelope> = {}) {
    const seq = rows.length + 1
    const event = {
      seq,
      ts: '2026-12-17T00:00:00Z',
      id: '01AAAAAAAAAAAAAAAAAAAAAAAA',
      actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
      ...extra,
      type,
      data,
    } as EventEnvelope
    const next = fusionProjection.apply(state, event)
    if (next !== state) expect(next, `Core rejects identical state copies at ${type}`).not.toEqual(state)
    state = next
    rows.push(event)
    return seq
  }
  const model = {
    current: () => current,
    catalog: () => catalogModels,
    async setPrimary(input: { route: string; model: string; thinking?: ThinkingLevel | null }) {
      const snapshot = {
        route: input.route,
        model: input.model,
        ...(input.thinking == null ? {} : { thinking: input.thinking }),
      }
      append('x/core/model-switch', { slot: 'primary', from: { ...current }, to: snapshot })
      current = snapshot
      switched.push(input)
      return current
    },
  }
  const plugin = {
    hooks: {
      register<E extends HookEvent>(event: E, handler: HookHandler<E>) {
        hooks.set(event, handler)
      },
    },
    services: {
      register(def: ServiceDef) {
        services.push(def)
        return () => undefined
      },
    },
    eventLog: {
      async append(name: string, data: JsonValue) {
        return append(`${PLUGIN_EVENT_PREFIX}${name}`, data)
      },
    },
    childAgents: {
      setSessionAllowlist(_key: string, list: { models?: readonly string[] } | undefined) {
        allowlistCalls.push(list?.models)
      },
    },
  } as unknown as FusionPlugin
  const consume = registerServices(plugin, {})
  registerHooks(plugin, {}, consume, peekStagedSelection)
  const stageService = services.find((svc) => svc.name === 'fusion.stageSelection')
  if (!stageService) throw new Error('missing fusion.stageSelection service')
  const hookCtx = {
    session: { key: sessionKey },
    sessionModel: model,
    store,
    projections: {
      async readOwn() {
        return {
          status: 'available',
          asOfSeq: rows.length,
          value: state,
          stateVersion: fusionProjection.stateVersion,
          name: 'fusion',
        }
      },
    },
  } as unknown as HookContext
  const serviceCtx = (operationId: string) =>
    ({
      sessionModel: model,
      store,
      admission: {
        operationId,
        subjectDigest: 'digest',
        prepared: { input: {}, presentation: {} },
      },
    }) as unknown as ServiceContext
  const invoke = <E extends HookEvent>(event: E, payload: HookPayloadMap[E]) => {
    const handler = hooks.get(event) as HookHandler<E>
    return handler(payload, hookCtx)
  }
  const stepPayload = { turn: 1, step: 1, budget: { remaining: 30, cap: null }, depth: 0 }
  const contextPayload = {
    sections: [],
    surfaceDigest: { nodes: 0, tokensEstimate: 0 },
    getSurface: () => [],
  }
  return {
    sessionKey,
    store,
    values,
    stageService,
    serviceCtx,
    allowlistCalls,
    switched,
    rows,
    append,
    model,
    setCurrent: (snapshot: PrimaryModelSnapshot) => {
      current = snapshot
    },
    state: () => state,
    beforeStep: () => invoke('before_step', stepPayload),
    context: () => invoke('context', contextPayload),
    sessionStart: (preset: string, reason: HookPayloadMap['session_start']['reason'] = 'new') =>
      invoke('session_start', { reason, preset, cwd: '/fixture' }),
  }
}

describe('Fusion mid-session re-entry, image tracking and live staging', () => {
  it('supports standard -> fusion-x -> update pair -> standard -> fusion-x with preview and allowlist lifecycle', async () => {
    const h = liveSessionHarness()
    h.append('session/start', { preset: 'standard' })
    expect(h.sessionStart('standard')).toBeUndefined()
    expect(await h.context()).toEqual({})
    expect(await h.beforeStep()).toEqual({})
    expect(h.state().role).toBe('none')

    // Stage pair 1 with activateNow and switch mid-session to fusion-x.
    const stage1 = (await h.stageService.handler(
      {
        sessionKey: h.sessionKey,
        planner: 'anthropic/claude-opus-4-6',
        worker: 'openai/gpt-5-mini',
        activateNow: true,
      },
      h.serviceCtx('op-1'),
    )) as unknown as { staged: boolean; resolvedSelection: FusionSelection }
    expect(stage1.staged).toBe(true)
    expect(h.allowlistCalls).toEqual([])

    h.append('x/core/preset-switch', { from: 'standard', to: 'fusion-x' })
    expect(h.state().role).toBe('main')
    expect(h.state().selection).toBeNull()

    // systemPrompt.preview calls context before beforeStep consumes the staged selection.
    const previewCtx = await h.context()
    expect(previewCtx.sections?.[0]).toMatchObject({
      id: 'fusion-x:protocol',
      order: 184,
      content: expect.stringContaining('anthropic/claude-opus-4-6'),
    })
    expect(peekStagedSelection(h.sessionKey, h.store)).toEqual(stage1.resolvedSelection)

    // First beforeStep consumes staged selection, locks it, and switches primary to planner.
    expect(await h.beforeStep()).toEqual({})
    expect(h.state().selection).toEqual(stage1.resolvedSelection)
    expect(h.allowlistCalls.at(-1)).toEqual(['anthropic/claude-opus-4-6', 'openai/gpt-5-mini'])
    expect(h.model.current()).toEqual({ route: 'anthropic', model: 'claude-opus-4-6', thinking: 'high' })
    expect(peekStagedSelection(h.sessionKey, h.store)).toBeUndefined()

    // Switch to worker tier, then update the pair mid-session via stageSelection.
    await h.model.setPrimary({ route: 'openai', model: 'gpt-5-mini', thinking: 'medium' })
    expect(h.state().currentTier).toBe('worker')

    const stage2 = (await h.stageService.handler(
      {
        sessionKey: h.sessionKey,
        planner: 'anthropic/claude-opus-4-6',
        worker: 'google/gemini-3-flash',
        plannerThinking: 'xhigh',
        activateNow: true,
      },
      h.serviceCtx('op-2'),
    )) as unknown as { staged: boolean; resolvedSelection: FusionSelection }
    expect(stage2.resolvedSelection.worker.selector).toBe('google/gemini-3-flash')
    expect(await h.beforeStep()).toEqual({})
    expect(h.state().selection).toEqual(stage2.resolvedSelection)
    expect(h.state().currentTier).toBe('planner')
    expect(h.model.current()).toEqual({ route: 'anthropic', model: 'claude-opus-4-6', thinking: 'xhigh' })

    // Switch back to standard and clear staged state + allowlist.
    const preparedClear = await h.stageService.prepare?.(
      { sessionKey: h.sessionKey, clear: true },
      h.serviceCtx('op-3'),
    )
    expect(preparedClear?.presentation).toMatchObject({ sessionKey: h.sessionKey })
    expect(
      await h.stageService.handler({ sessionKey: h.sessionKey, clear: true }, h.serviceCtx('op-3')),
    ).toEqual({ staged: false, cleared: true })

    h.append('x/core/preset-switch', { from: 'fusion-x', to: 'standard' })
    expect(h.state().role).toBe('none')
    expect(h.state().selection).toBeNull()
    expect(h.state().selectionError).toBeNull()
    expect(await h.context()).toEqual({})
    expect(h.allowlistCalls.at(-1)).toBeUndefined()
    expect(await h.beforeStep()).toEqual({})

    // Bare re-entry without a staged selection auto-locks cleanly and aligns primary to Planner.
    await h.model.setPrimary({ route: 'openai', model: 'gpt-5-mini' })
    h.append('x/core/preset-switch', { from: 'standard', to: 'fusion-x' })
    expect(await h.beforeStep()).toEqual({})
    expect(h.state().role).toBe('main')
    expect(h.state().selection).not.toBeNull()
    expect(h.model.current().model).toBe(h.state().selection?.planner.model)

    // Exit again and re-enter fusion-x with a fresh staged selection.
    h.append('x/core/preset-switch', { from: 'fusion-x', to: 'standard' })
    await h.stageService.handler(
      {
        sessionKey: h.sessionKey,
        planner: 'google/gemini-3-flash',
        worker: 'openai/gpt-5-mini',
      },
      h.serviceCtx('op-4'),
    )
    h.append('x/core/preset-switch', { from: 'standard', to: 'fusion-x' })
    expect(await h.beforeStep()).toEqual({})
    expect(h.state().role).toBe('main')
    expect(h.state().selection?.planner.selector).toBe('google/gemini-3-flash')
    expect(h.model.current()).toEqual({ route: 'google', model: 'gemini-3-flash', thinking: 'high' })
  })

  it('tracks pre-existing image history across standard -> fusion-x and blocks non-vision Worker', async () => {
    const h = liveSessionHarness()
    h.append('session/start', { preset: 'standard' })

    // Failed image read cleans pendingToolCalls without marking sessionHasImages.
    h.append('tool/call', { toolUseId: 'img-fail', name: 'read', args: { path: 'missing.png' }, ordinal: 1 })
    h.append('tool/result', {
      toolUseId: 'img-fail',
      content: [{ type: 'text', text: 'ENOENT' }],
      isError: true,
    })
    expect(h.state().sessionHasImages).toBe(false)
    expect(h.state().pendingToolOrder).toEqual([])

    // Successful image path read while role === 'none' marks sessionHasImages permanently.
    h.append('tool/call', { toolUseId: 'img-ok', name: 'read', args: { path: 'diagram.webp' }, ordinal: 2 })
    h.append('tool/result', { toolUseId: 'img-ok', content: [{ type: 'text', text: 'ok' }], isError: false })
    expect(h.state().sessionHasImages).toBe(true)

    // Switch to fusion-x with non-vision worker openai/gpt-5-mini.
    await h.stageService.handler(
      {
        sessionKey: h.sessionKey,
        planner: 'anthropic/claude-opus-4-6',
        worker: 'openai/gpt-5-mini',
      },
      h.serviceCtx('op-img'),
    )
    h.append('x/core/preset-switch', { from: 'standard', to: 'fusion-x' })
    expect(h.state().sessionHasImages).toBe(true)
    expect(await h.beforeStep()).toEqual({})

    await h.model.setPrimary({ route: 'openai', model: 'gpt-5-mini', thinking: 'medium' })
    expect(await h.beforeStep()).toEqual({
      block: true,
      reason: expect.stringContaining('does not accept image input'),
    })
  })

  it('ignores preset-switch on child sessions and tracks idle user images only on top-level sessions', () => {
    let childState = fusionProjection.init()
    const applyRow = (s: typeof childState, seq: number, type: string, data: JsonValue) =>
      fusionProjection.apply(s, {
        seq,
        ts: '2026-12-17T00:00:00Z',
        id: '01AAAAAAAAAAAAAAAAAAAAAAAA',
        actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
        origin: 'system',
        trust: 'trusted',
        type,
        data,
      } as EventEnvelope)

    childState = applyRow(childState, 1, 'session/start', { preset: 'standard', delegation: { id: 'd1' } })
    expect(childState.isChild).toBe(true)
    expect(childState.role).toBe('none')
    expect(
      applyRow(childState, 2, 'user/message', {
        kind: 'prompt',
        content: [{ type: 'image', mimeType: 'image/png', data: 'abc' }],
      }),
    ).toBe(childState)
    expect(applyRow(childState, 3, 'x/core/preset-switch', { from: 'standard', to: 'fusion-x' })).toBe(
      childState,
    )

    // After trusted human-fork, isChild clears so user image and preset-switch work.
    const forked = applyRow(childState, 4, 'x/core/human-fork', {})
    expect(forked.isChild).toBe(false)
    const withImage = applyRow(forked, 5, 'user/message', {
      kind: 'prompt',
      content: [{ type: 'image', mimeType: 'image/png', data: 'abc' }],
    })
    expect(withImage.sessionHasImages).toBe(true)
    const switched = applyRow(withImage, 6, 'x/core/preset-switch', { from: 'standard', to: 'fusion-x' })
    expect(switched.role).toBe('main')
    expect(switched.sessionHasImages).toBe(true)
  })

  it('retains staged selections for 24h and bounds staged store to 128 keys with oldest eviction', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      const h = liveSessionHarness()
      for (let i = 0; i < 130; i++) {
        vi.setSystemTime(1_000_000 + i * 10)
        await h.stageService.handler(
          {
            sessionKey: `sess-${i}`,
            planner: 'anthropic/claude-opus-4-6',
            worker: 'openai/gpt-5-mini',
          },
          h.serviceCtx(`op-${i}`),
        )
      }
      expect(h.values.size).toBe(128)
      expect(peekStagedSelection('sess-0', h.store)).toBeUndefined()
      expect(peekStagedSelection('sess-1', h.store)).toBeUndefined()
      expect(peekStagedSelection('sess-2', h.store)).toBeDefined()
      expect(peekStagedSelection('sess-129', h.store)).toBeDefined()

      // Still valid after 60s, expired after 24h.
      vi.setSystemTime(1_000_000 + 60_001)
      expect(peekStagedSelection('sess-129', h.store)).toBeDefined()
      vi.setSystemTime(1_000_000 + 129 * 10 + 24 * 60 * 60 * 1000 + 1)
      expect(peekStagedSelection('sess-129', h.store)).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('forces setPrimary on resume when a staged selection matches pre-replay current', async () => {
    const h = liveSessionHarness()
    const plannerSnapshot: PrimaryModelSnapshot = {
      route: 'anthropic',
      model: 'claude-opus-4-6',
      thinking: 'high',
    }
    h.setCurrent(plannerSnapshot)
    h.append('session/start', {
      preset: 'fusion-x',
      modelSettings: [{ slot: 'primary', settings: { thinking: 'high' } }],
    })
    await h.stageService.handler(
      {
        sessionKey: h.sessionKey,
        planner: 'anthropic/claude-opus-4-6',
        worker: 'openai/gpt-5-mini',
      },
      h.serviceCtx('op-init'),
    )
    await h.sessionStart('fusion-x', 'new')
    expect(h.switched).toEqual([])

    // Switch to Worker in the ledger, then stage a hot-update keeping the same Planner before reopen.
    await h.model.setPrimary({ route: 'openai', model: 'gpt-5-mini', thinking: 'medium' })
    expect(h.state().currentTier).toBe('worker')
    h.switched.length = 0

    await h.stageService.handler(
      {
        sessionKey: h.sessionKey,
        planner: 'anthropic/claude-opus-4-6',
        worker: 'google/gemini-3-flash',
        activateNow: true,
      },
      h.serviceCtx('op-resume'),
    )

    // Core reopens at the session/start snapshot before session_start(resume) and replaySwitchesOnOpen.
    h.setCurrent(plannerSnapshot)
    await h.sessionStart('fusion-x', 'resume')
    expect(h.switched).toEqual([{ route: 'anthropic', model: 'claude-opus-4-6', thinking: 'high' }])

    const latestSwitch = [...h.rows].reverse().find((row) => row.type === 'x/core/model-switch')
    const replayed = (latestSwitch?.data as { to: PrimaryModelSnapshot } | undefined)?.to
    expect(replayed).toEqual(plannerSnapshot)
    if (replayed) h.setCurrent(replayed)
    expect(await h.beforeStep()).toEqual({})
  })

  it('clears visibleNudges, delivery/spawn counters, and highSpawnNotified across a Fusion -> standard -> Fusion roundtrip', async () => {
    const session = harness({ thresholds: { phaseDownshiftSteps: 1, preDeliveryMinSteps: 3 } })
    await session.start()
    await session.tier('planner', 'xhigh')
    const spawnArgs = { model: selection.worker.selector, isolation: 'shared' }
    expect(await session.call('subagent_spawn', spawnArgs)).toEqual({ allow: true })
    session.deliver()
    session.assistant()
    await session.result('subagent_spawn', ok, spawnArgs)
    session.closeStep()
    await session.mechanicalStep()
    session.deliver()
    await session.mechanicalStep()
    session.deliver()
    await session.mechanicalStep()
    await session.tier('planner', 'low')
    expect(await session.hook('turn_stopping', completed)).toEqual({
      action: 'continue',
      note: DELIVERY_NOTE,
    })
    expect(session.state()).toMatchObject({
      role: 'main',
      downshiftCount: 2,
      highSpawnNotified: true,
      fileModified: true,
      modifiedStepCount: 3,
      subagentSpawnCount: 1,
      deliveryChecked: true,
    })
    expect(session.state().visibleNudges).toHaveLength(3)
    expect((await session.context()).sections?.map(({ id }) => id)).toEqual([
      'fusion-x:protocol',
      'fusion-x:nudge',
    ])

    session.append('x/core/preset-switch', { from: 'fusion-x', to: 'standard' })
    const exited = session.state()
    expect(exited).toMatchObject({
      role: 'none',
      selection: null,
      selectionError: null,
      activeNudge: null,
      visibleNudges: [],
      downshiftCount: 0,
      highSpawnNotified: false,
      deliveryChecked: false,
      fileModified: false,
      modifiedStepCount: 0,
      subagentSpawnCount: 0,
    })
    const idleSwitch = {
      seq: 999,
      ts: '2026-12-17T00:00:00Z',
      id: '01AAAAAAAAAAAAAAAAAAAAAAAA',
      actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
      type: 'x/core/preset-switch',
      data: { from: 'standard', to: 'standard' },
    } as EventEnvelope
    expect(fusionProjection.apply(exited, idleSwitch)).toBe(exited)
    expect(await session.context()).toEqual({})

    session.append('x/core/preset-switch', { from: 'standard', to: 'fusion-x' })
    const reentered = session.state()
    expect(
      fusionProjection.apply(reentered, {
        ...idleSwitch,
        seq: 1000,
        data: { from: 'fusion-x', to: 'fusion-x' },
      }),
    ).toBe(reentered)
    expect(await session.beforeStep()).toEqual({})
    expect((await session.context()).sections?.map(({ id }) => id)).toEqual(['fusion-x:protocol'])

    // Pure read-only turn after re-entering Fusion with lowered thinking must NOT trigger DELIVERY_NOTE.
    await session.tier('planner', 'low')
    session.assistant()
    await session.result('read', ok)
    session.closeStep()
    expect(await session.hook('turn_stopping', completed)).toEqual({ action: 'stop' })

    const beforeRoundtripWork = session.nudges().length
    await session.tier('planner', 'xhigh')
    expect(await session.call('subagent_spawn', spawnArgs)).toEqual({ allow: true })
    session.deliver()
    await session.mechanicalStep()
    expect(session.nudges().slice(beforeRoundtripWork)).toEqual(['high-thinking-spawn', 'downshift'])
  })

  it('preserves boundarySeq Planner tier and thinking across human-fork when parent head was on Worker', async () => {
    let staged: typeof selection | undefined = selection
    const forked = harness({}, () => {
      const next = staged
      staged = undefined
      return next
    })
    await forked.start()
    expect(forked.switched).toHaveLength(1)
    expect(forked.state()).toMatchObject({
      role: 'main',
      currentTier: 'planner',
      thinking: 'high',
      pendingForkSync: false,
    })

    // Simulate forkInto from Turn-1 Planner boundary while parent live head was on Worker:
    // fork session/start -> x/core/human-fork -> x/core/model-switch (reason: 'fork-origin', to: Worker).
    forked.append('session/start', {
      preset: 'fusion-x',
      fork: { parentKey: 'parent-session', boundarySeq: 4 },
      modelSettings: [
        {
          slot: 'primary',
          route: selection.worker.route,
          model: selection.worker.model,
          settings: { thinking: selection.worker.defaultThinking },
        },
      ],
    })
    forked.append('x/core/human-fork', {})
    forked.append('x/core/model-switch', {
      slot: 'primary',
      from: { route: selection.worker.route, model: selection.worker.model },
      to: {
        route: selection.worker.route,
        model: selection.worker.model,
        thinking: selection.worker.defaultThinking,
      },
      reason: 'fork-origin',
    })
    expect(forked.state()).toMatchObject({
      role: 'main',
      isChild: false,
      currentTier: 'planner',
      thinking: 'high',
      pendingForkSync: true,
    })

    // session_start (reason: 'new') on human-fork appends corrective Planner switch and clears pendingForkSync.
    await forked.hook('session_start', { reason: 'new', preset: 'fusion-x', cwd: '/fixture' })
    expect(forked.switched).toHaveLength(2)
    expect(forked.model.current()).toEqual({
      route: selection.planner.route,
      model: selection.planner.model,
      thinking: 'high',
    })
    expect(forked.state()).toMatchObject({
      role: 'main',
      currentTier: 'planner',
      thinking: 'high',
      pendingForkSync: false,
    })
  })
})
