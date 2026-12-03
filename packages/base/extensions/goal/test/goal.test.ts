import { readFileSync } from 'node:fs'
import {
  bundledExtensionManifest,
  checkManifest,
  type HookContext,
  type HookHandler,
  type ToolDef,
} from '@agnes/extension-api'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import type { EventEnvelope } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import goalExtension, { createGoalExtension, goalTaskScope } from '../src/index.js'
import { CONTINUE_PREFIX, type GoalState, goalProjection } from '../src/state.js'

function goalRef(state: GoalState) {
  if (!state.goal) throw new Error('missing goal')
  return { id: state.goal.id, revision: state.goal.revision }
}
let seq = 0
const event = (type: string, data: EventEnvelope['data'], automatic = false): EventEnvelope => ({
  seq: ++seq,
  id: `e-${seq}`,
  ts: '2026-01-01T00:00:00.000Z',
  type,
  data,
  actor: {
    id: automatic ? 'agnes/goal' : 'user',
    role: automatic ? 'extension' : 'user',
    org: 'local',
    deptPath: [],
    attrs: {},
  },
  origin: 'system',
  trust: 'trusted',
})
const input = (state: GoalState, text: string, automatic = false) =>
  goalProjection.apply(
    state,
    event(
      'user/message',
      { content: [{ type: 'text', text }], kind: automatic ? 'follow_up' : 'prompt' },
      automatic,
    ),
  )

describe('ledger goal state', () => {
  it('replays all human lifecycle controls and refuses invalid changes', () => {
    expect(
      checkManifest(
        bundledExtensionManifest(
          JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')),
        ),
      ).ok,
    ).toBe(true)
    let state = input(goalProjection.init(), '/goal create --max-rounds 3 --budget 5 Ship a release')
    expect(state.goal).toMatchObject({
      phase: 'active',
      objective: 'Ship a release',
      maxRounds: 3,
      budgetCredits: 5,
    })
    const original = state.goal
    const viewed = input(state, '/goal show')
    expect(goalProjection.apply(viewed, event('turn/end', { reason: 'blocked' })).goal).toEqual(original)
    for (const line of [
      '/goal create Replace it',
      '/goal edit --max-rounds 0 invalid',
      '/goal edit --budget NaN invalid',
    ])
      expect(input(state, line)).toMatchObject({
        goal: original,
        input: { run: false, error: expect.any(String) },
      })
    state = input(state, '/goal pause')
    expect(state.goal?.phase).toBe('paused')
    state = input(state, '/goal edit --max-rounds 2 Ship a patch')
    expect(state.goal).toMatchObject({ phase: 'paused', objective: 'Ship a patch', maxRounds: 2 })
    state = input(state, '/goal edit --budget none Ship a patch')
    expect(state.goal?.budgetCredits).toBeUndefined()
    state = input(state, '/goal resume')
    expect(state.goal).toMatchObject({ phase: 'active', rounds: 0 })
    state = input(state, '/goal complete')
    expect(input(state, '/goal resume').input?.error).toBeTruthy()
    expect(input(state, '/goal pause').goal?.phase).toBe('complete')
    expect(input(state, '/goal clear').goal).toBeNull()
    expect(input(goalProjection.init(), '/goal pause').input?.error).toBeTruthy()
  })

  it('accepts only reserved automatic rounds for the current goal revision and stops on failure', () => {
    let state = input(goalProjection.init(), '/goal --max-rounds 1 Finish')
    const ref = { id: goalRef(state).id, revision: goalRef(state).revision, round: 1 }
    const text = CONTINUE_PREFIX + JSON.stringify(ref)
    expect(input(state, text, true).input?.run).toBe(false)
    state = goalProjection.apply(state, event('x/agnes/goal/reserved', { ...ref, turn: 1 }))
    const accepted = input(state, text, true)
    expect(accepted.goal?.rounds).toBe(1)
    expect(input(accepted, text, true).input?.run).toBe(false)
    const pausedInbox = goalProjection.apply(
      state,
      event('inbox', {
        items: [{ actor: { role: 'owner' }, content: [{ type: 'text', text: '/goal pause' }] }],
      }),
    )
    expect(pausedInbox.goal?.phase).toBe('paused')
    expect(input(pausedInbox, text, true).input?.run).toBe(false)
    for (const op of ['pause', 'clear', 'edit Changed'])
      expect(input(input(state, `/goal ${op}`), text, true).input?.run).toBe(false)
    for (const reason of ['aborted', 'error', 'budget', 'max_steps', 'blocked'])
      expect(goalProjection.apply(accepted, event('turn/end', { reason })).goal).toMatchObject({
        phase: 'blocked',
        reason: `Turn stopped: ${reason}`,
      })
    const restored = goalProjection.apply(state, event('x/agnes/goal/paused', {}))
    expect(restored.goal?.phase).toBe('paused')
    expect(input(restored, text, true).input?.run).toBe(false)
  })

  it('retains spend, completion evidence and blockers across projections and resume', () => {
    let state = input(goalProjection.init(), '/goal --budget 2 Work')
    expect(goalProjection.apply(state, event('cost/ledger', { creditSource: 'unknown' })).goal).toMatchObject(
      { phase: 'blocked', reason: 'Credit usage unavailable' },
    )
    expect(goalProjection.apply(state, event('cost/ledger', { credits: 0 }))).toBe(state)
    state = goalProjection.apply(state, event('cost/ledger', { credits: 1.5 }))
    state = goalProjection.apply(state, event('cost/ledger', { adjustment: { delta: -0.5 } }))
    expect(state.goal?.creditsUsed).toBe(1)
    const ref = { id: goalRef(state).id, revision: goalRef(state).revision }
    expect(
      goalProjection.apply(state, event('x/agnes/goal/updated', { ...ref, phase: 'blocked', reason: ' ' })),
    ).toEqual(state)
    state = goalProjection.apply(
      state,
      event('x/agnes/goal/updated', { ...ref, phase: 'blocked', reason: 'Need credentials' }),
    )
    expect(state.goal).toMatchObject({ phase: 'blocked', reason: 'Need credentials', creditsUsed: 1 })
    state = input(state, '/goal resume')
    expect(state.goal).toMatchObject({ phase: 'active', creditsUsed: 1 })
    expect(state.goal?.reason).toBeUndefined()
    state = goalProjection.apply(
      state,
      event('x/agnes/goal/updated', {
        id: goalRef(state).id,
        revision: goalRef(state).revision,
        phase: 'complete',
        reason: 'Validated result',
      }),
    )
    expect(state.goal).toMatchObject({ phase: 'complete', reason: 'Validated result' })
  })
})

it('blocks exhausted budgets and unavailable continuation through the public hooks', async () => {
  let state = input(goalProjection.init(), '/goal --budget 2 Finish')
  const hooks: {
    before_step?: HookHandler<'before_step'>
    turn_stopping?: HookHandler<'turn_stopping'>
    session_start?: HookHandler<'session_start'>
  } = {}
  const noop = () => () => undefined
  const tools: ToolDef[] = []
  const api = {
    ctx: { signal: new AbortController().signal },
    registerProjection: noop,
    registerTool: (tool: ToolDef) => {
      tools.push(tool)
      return () => undefined
    },
    registerSlot: noop,
    registerHook: (event: string, handler: unknown) => {
      Object.assign(hooks, { [event]: handler })
      return () => undefined
    },
    events: {
      append: async (name: string, data: EventEnvelope['data']) => {
        const row = event(`x/agnes/goal/${name}`, data)
        state = goalProjection.apply(state, row)
        return row.seq
      },
    },
  } as unknown as ExtensionAPI
  await extensionFactoryOf(goalExtension)(api)
  const ctx = {
    signal: new AbortController().signal,
    projections: {
      readOwn: async () => ({ status: 'available', value: state, asOfSeq: seq, stateVersion: 1 }),
    },
  } as unknown as HookContext
  if (!hooks.before_step || !hooks.turn_stopping) throw new Error('missing goal hooks')
  state = goalProjection.apply(state, event('cost/ledger', { credits: 2 }))
  expect(
    await hooks.before_step({ turn: 1, step: 2, budget: { remaining: 10, cap: null }, depth: 0 }, ctx),
  ).toMatchObject({ park: true, reason: 'Goal credit budget exhausted' })
  expect(state.goal).toMatchObject({ phase: 'blocked', reason: 'Credit budget exhausted' })
  state = input(state, '/goal clear')
  // With no goal, goal_get says so in words (a bare `null` read as an unavailable tracker); the
  // details keep `goal: null` for machine readers. A goal is still returned as its JSON.
  const goalGet = tools.find((tool) => tool.name === 'goal_get')
  if (!goalGet) throw new Error('missing goal_get')
  const none = await goalGet.execute({}, ctx as never)
  expect(none.content).toEqual([
    {
      type: 'text',
      text: 'No goal is set for this session. Only the user can create one (/goal create …); use todo to plan your own steps.',
    },
  ])
  expect(none.details).toEqual({ goal: null })
  state = input(state, '/goal Finish')
  const some = await goalGet.execute({}, ctx as never)
  expect(some.content).toEqual([{ type: 'text', text: JSON.stringify(state.goal) }])
  expect(some.details).toEqual({ goal: state.goal })
  state = input(state, '/goal show')
  expect(await hooks.turn_stopping({ turn: 2, step: 1, proposedReason: 'completed' }, ctx)).toEqual({
    action: 'stop',
  })
  expect(state.goal?.phase).toBe('active')
  state = input(state, '/goal edit Finish')
  expect(await hooks.turn_stopping({ turn: 2, step: 1, proposedReason: 'completed' }, ctx)).toEqual({
    action: 'stop',
  })
  expect(state.goal).toMatchObject({
    phase: 'blocked',
    reason: 'Automatic continuation unavailable on this host',
  })
  state = input(state, '/goal resume')
  if (!hooks.session_start) throw new Error('missing session start hook')
  await hooks.session_start({ reason: 'resume', preset: 'test', cwd: '/fixture' }, ctx)
  expect(state.goal?.phase).toBe('paused')
  state = input(state, '/goal resume')
  await hooks.session_start({ reason: 'fork', preset: 'test', cwd: '/fixture', parent: 'parent' }, ctx)
  expect(state.goal?.phase).toBe('paused')
})

it('offers the goal as the task scope: id, revision and phase, or none', async () => {
  let state = goalProjection.init()
  expect(goalTaskScope.projection).toBe(goalProjection.name)
  expect(goalTaskScope.reader(state).current()).toBeNull()
  state = input(state, '/goal Ship it')
  const created = goalTaskScope.reader(state).current()
  expect(created).toEqual({ id: state.goal?.id, revision: 1, phase: 'active' })
  state = input(state, '/goal pause')
  expect(goalTaskScope.reader(state).current()).toEqual({ id: created?.id, revision: 2, phase: 'paused' })
  state = input(state, '/goal complete')
  expect(goalTaskScope.reader(state).current()).toMatchObject({ id: created?.id, phase: 'complete' })
  expect(goalTaskScope.reader(input(state, '/goal clear')).current()).toBeNull()

  // The offer is made when the plugin is applied, only where the host grants it, and withdrawn on dispose.
  const noop = () => () => undefined
  const api = {
    ctx: { signal: new AbortController().signal },
    registerProjection: noop,
    registerTool: noop,
    registerSlot: noop,
    registerHook: noop,
    events: { append: async () => 0 },
  } as unknown as ExtensionAPI
  const offers: unknown[] = []
  let withdrawn = 0
  const dispose = await extensionFactoryOf(
    createGoalExtension({
      provideTaskScope: (source) => {
        offers.push(source)
        return () => {
          withdrawn++
        }
      },
    }),
  )(api)
  expect(offers).toEqual([goalTaskScope])
  await (dispose as (() => unknown) | undefined)?.()
  expect(withdrawn).toBe(1)
  await extensionFactoryOf(goalExtension)(api)
  expect(offers).toHaveLength(1)
})
