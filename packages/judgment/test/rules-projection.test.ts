import { expect, it } from 'vitest'
import { createRulesProjection, digest } from '../src/uses/rules-taint.js'

const owner = 'plugin/524280817e87343c'
const event = (type: string, data: unknown, trust = 'trusted', origin = 'system') =>
  ({ type, data, trust, origin, lane: 'main', actor: { id: 'human' } }) as any
const start = event('session/start', { key: 'session', parent: 'parent' })
const turn = event('turn/start', { turn: 1 })
const result = event(
  'tool/result',
  { toolUseId: 'a', content: [{ type: 'text', text: 'external' }] },
  'untrusted',
  'tool:read',
)
it('tracks child and deferred result taint per lane after commit; trimming retains the turn flag', () => {
  const p = createRulesProjection()
  let state = [start, turn].reduce(p.apply, p.init())
  for (let i = 0; i < 20; i++)
    state = p.apply(state, { ...result, data: { ...result.data, toolUseId: String(i) } })
  expect(state.lanes[digest('main')]).toMatchObject({ tainted: true })
  expect(state.lanes[digest('main')]!.evidence).toHaveLength(16)
  state = p.apply(state, {
    ...result,
    data: {
      toolUseId: 'container',
      content: [
        {
          type: 'text',
          text: JSON.stringify({ clientSecret: ['SYNTHETIC_TEXT_SECRET'], public: 'VISIBLE_RESULT' }),
        },
      ],
    },
  })
  const excerpt = state.lanes[digest('main')]!.evidence.at(-1)!.excerpt
  expect(excerpt).toContain('VISIBLE_RESULT')
  expect(excerpt).not.toContain('SYNTHETIC_TEXT_SECRET')
  expect(p.apply(state, { ...turn, lane: 'other' }).lanes[digest('main')]).toEqual(
    state.lanes[digest('main')],
  )
  expect(p.apply(state, { ...turn, data: { turn: 2 } }).lanes[digest('main')]).toMatchObject({
    tainted: false,
    evidence: [],
  })
})
it('reconstructs durable reminders through the real Core registry after owner disposal and a cold restart', async () => {
  const { ProjectionRegistry } = await import('../../core-ledger/src/project/named.js')
  const { adaptProjection } = await import('../../host-extensions/src/ext-host/projections.js')
  const definition = createRulesProjection()
  const adapted = adaptProjection(owner, definition, {
    name: definition.name,
    inputEventTypes: definition.inputEventTypes!,
    maxStateBytes: definition.maxStateBytes!,
  })
  const ledger = [start, turn, result].map((row, index) => ({
    ...row,
    seq: index + 1,
    id: `durable-${index}`,
    ts: '2026-01-01T00:00:00.000Z',
    actor: { id: 'human', org: 'test', role: 'user', deptPath: [], attrs: {} },
  }))
  const before = new ProjectionRegistry()
  const dispose = before.register(adapted, { owner })
  const initial = before.snapshotOne('s', `${owner}/rules.reminders`, ledger as any, ledger.length)
  expect(initial).toMatchObject({
    state: { lanes: { [digest('main')]: { tainted: true } } },
    stateVersion: 4,
  })
  dispose()
  expect(before.snapshotOne('s', `${owner}/rules.reminders`, ledger as any, ledger.length)).toEqual({
    error: 'unavailable',
  })
  const after = new ProjectionRegistry()
  after.register(adapted, { owner })
  expect(
    after.snapshotOne('s', `${owner}/rules.reminders`, JSON.parse(JSON.stringify(ledger)), ledger.length),
  ).toEqual(initial)
})

it('bounds multi-lane, multibyte evidence and pending IDs through the Host adapter', async () => {
  const { adaptProjection } = await import('../../host-extensions/src/ext-host/projections.js')
  const def = createRulesProjection()
  const adapter = adaptProjection(owner, def, {
    name: def.name,
    inputEventTypes: def.inputEventTypes!,
    maxStateBytes: def.maxStateBytes!,
  })
  let state = adapter.init()
  const apply = (row: ReturnType<typeof event>) => {
    state = adapter.apply(state, row)
  }
  apply(start)
  for (let i = 0; i < 20; i++) {
    const lane = 'lane-' + i
    apply({ ...turn, lane })
    for (let j = 0; j < 20; j++) {
      const toolUseId = String(j)
      apply({ ...result, lane, data: { toolUseId, content: [{ type: 'text', text: '字'.repeat(512) }] } })
      apply({ ...event('x/core/tool-reminder', { toolUseId: 'x'.repeat(1000) + toolUseId }), lane })
    }
  }
  const { ProjectionRegistry } = await import('../../core-ledger/src/project/named.js')
  const registry = new ProjectionRegistry()
  registry.register(adapter, { owner })
  const rows = [
    start,
    ...Array.from({ length: 9 }, (_, i) => ({ ...turn, lane: 'l' + i })),
    { ...event('turn/end', {}), lane: 'l0' },
    { ...turn, lane: 'later' },
  ].map((row, i) => ({ ...row, seq: i + 1 }))
  const line = registry.snapshotOne('s', owner + '/' + def.name, rows as any, rows.length)
  expect(line).toMatchObject({ state: { lanes: { [digest('later')]: { tainted: false } } } })
  if ('state' in line) expect((line.state as ReturnType<typeof def.init>).lanes[digest('l0')]).toBeUndefined()
  const evictedState = state
  apply({ ...event('turn/end', {}), lane: 'lane-0' })
  expect(state).toBe(evictedState)
  apply({ ...event('turn/end', { turn: 999 }), lane: 'lane-19' })
  expect(state).toBe(evictedState)
  apply({ ...turn, lane: 'lane-19' })
  expect(state).toBe(evictedState)
  expect(Buffer.byteLength(JSON.stringify(state))).toBeLessThan(150000)
  apply({ ...event('turn/end', {}), lane: 'lane-19' })
  expect((state as ReturnType<typeof def.init>).lanes[digest('lane-19')]).toBeUndefined()
})
