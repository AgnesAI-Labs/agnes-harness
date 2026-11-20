import type { ObserverReadPort } from '@agnes/observability/contract'
import type { EventEnvelope } from '@agnes/protocol'
import { expect, it } from 'vitest'
import {
  createUsageMaterializer,
  foldsUsagePrefix,
  foldUsagePrefix,
} from '../src/supervisor/observer-usage-materializer.js'
import { inspectUsageScope } from '../src/supervisor/observer-usage-scope.js'

const event = (seq: number, type: string, data: unknown = {}): EventEnvelope =>
  ({
    v: 1,
    seq,
    id: String(seq).padStart(26, '0'),
    ts: '2026-11-01T00:00:00.000Z',
    type,
    data,
    origin: 'system',
    trust: 'trusted',
    lane: 'main',
    actor: { id: 'owner', org: 'test', role: 'owner', deptPath: [], attrs: {} },
  }) as EventEnvelope

/** A verified source whose digest at a cut covers exactly the events through it. */
function source(events: EventEnvelope[]) {
  const digest = (seq: number) =>
    JSON.stringify(events.filter((row) => row.seq <= seq).map((row) => row.type))
  return {
    snapshot: async (_id: string, toSeq: number) => ({
      scan: async (query: { fromSeq: number; limit: number }) => {
        const rows = events
          .filter((row) => row.seq >= query.fromSeq && row.seq <= toSeq)
          .slice(0, query.limit)
        return { events: rows, nextSeq: (rows.at(-1)?.seq ?? toSeq) + 1, sourceBytes: 0 }
      },
      integrityAt: async (seq: number) => digest(seq),
      close: async () => {},
    }),
  } as unknown as ObserverReadPort
}
/** Records what the projection is asked to fold; it accepts only rows in order, as the real one does. */
function projection() {
  const folded: number[] = []
  return {
    folded,
    async fold(events: Iterable<Readonly<EventEnvelope>>) {
      for (const row of events) {
        if (row.seq <= (folded.at(-1) ?? 0)) continue
        if (row.seq !== (folded.at(-1) ?? 0) + 1) throw Error('observerSourceOrder')
        folded.push(row.seq)
      }
    },
  }
}
const signal = new AbortController().signal
const parentPrefix = [
  event(1, 'session/start', { key: 'parent' }),
  event(2, 'x/observer/rules'),
  event(3, 'x/observer/identity', { streamId: 'parent-stream' }),
  event(4, 'x/observer/local-admission'),
  event(5, 'turn/start'),
]

it.each([
  [
    'live child after its own enrollContinuation',
    [
      ...parentPrefix,
      event(6, 'session/start', {
        key: 'parent/c',
        parent: { key: 'parent', boundarySeq: 5 },
        delegation: {},
      }),
      event(7, 'turn/start'),
      event(8, 'turn/end'),
    ],
    [event(9, 'x/observer/identity', { streamId: 'child-stream' }), event(10, 'x/observer/local-admission')],
  ],
  [
    'ordinary fork after enrollment',
    [
      ...parentPrefix,
      event(6, 'session/start', { key: 'fork', parent: { key: 'parent', boundarySeq: 5 } }),
      event(7, 'turn/start'),
      event(8, 'turn/end'),
    ],
    [event(9, 'x/observer/identity', { streamId: 'fork-stream' }), event(10, 'x/observer/local-admission')],
  ],
  [
    'rebuild while out of scope',
    [
      event(1, 'session/start', { key: 'cold' }),
      event(2, 'x/observer/rules', { rulesDigest: 'r' }),
      event(3, 'x/observer/identity', { streamId: 'cold-stream', rulesDigest: 'r' }),
      event(4, 'turn/start'),
      event(5, 'turn/end'),
    ],
    [event(6, 'x/observer/rebuild-binding', { fromSeq: 1, toSeq: 5, rulesDigest: 'r' })],
  ],
] as const)(
  'M-1 folds the verified prefix once a session is selected after an out-of-scope inspection (%s)',
  async (_name, before, after) => {
    const events: EventEnvelope[] = [...before]
    const first = await inspectUsageScope(source(events), 'id', events.length, signal)
    expect(first.selected).toBe(false)
    events.push(...after)
    const head = events.length
    const next = await inspectUsageScope(source(events), 'id', head, signal, first.state)
    expect(next.selected).toBe(true)
    // Only a session selected after an earlier out-of-scope pass needs its prefix.
    expect(foldsUsagePrefix({ scope: false }, true)).toBe(true)
    expect(foldsUsagePrefix({ scope: true }, true)).toBe(false)
    expect(foldsUsagePrefix(undefined, true)).toBe(false)
    expect(foldsUsagePrefix({ scope: false }, false)).toBe(false)
    const target = projection()
    const digest = await (await source(events).snapshot!('id', head, signal)).integrityAt(head, signal)
    await foldUsagePrefix(source(events), target, 'id', head, digest, signal)
    expect(target.folded).toEqual(Array.from({ length: head }, (_, n) => n + 1))
    // The coordinator's later page from the old inspected cut continues in order.
    await target.fold(events.slice(before.length))
    expect(target.folded).toHaveLength(head)
  },
)

it('M-1 refuses the prefix fold when the source no longer verifies to the inspected digest', async () => {
  const events = [...parentPrefix]
  const target = projection()
  await expect(foldUsagePrefix(source(events), target, 'id', 5, 'stale-digest', signal)).rejects.toThrow(
    'observerSourceChanged',
  )
  expect(target.folded).toEqual([])
})

it('P-1 never re-attributes, stores or lists under a child a record whose origin another session wrote', async () => {
  const index = new Map<string, unknown>(),
    control = new Map<string, unknown>(),
    stored: string[] = []
  const map = (rows: Map<string, unknown>) => ({
    get: async <T>(key: string) => rows.get(key) as T | undefined,
    set: async (key: string, value: unknown) => {
      if (value === null) rows.delete(key)
      else rows.set(key, structuredClone(value))
    },
    next: async <T>(prefix: string, after?: string) =>
      [...rows.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .find(([key]) => key.startsWith(prefix) && (!after || key > after)) as [string, T] | undefined,
    transaction: async <T>(work: () => Promise<T>) => work(),
  })
  const origin = (sessionId: string, streamId: string, turnStartSeq: number) => ({
    sessionId,
    streamId,
    turnStartSeq,
    sourceCut: turnStartSeq + 2,
    rulesDigest: 'r'.repeat(64),
    rulesEventSeq: 2,
    createdAt: '2026-11-01T00:00:00.000Z',
    historical: false,
  })
  const parentOrigin = origin('parent', 'parent-stream', 5),
    childOrigin = origin('parent/c', 'child-stream', 16)
  index.set('origin/' + 'a'.repeat(64), parentOrigin)
  control.set('session/parent/c', { revision: 0, state: 'active', scope: true, head: 18 })
  const entries = [
    {
      key: 'record/1',
      record: { recordId: 'a'.repeat(64), sourceCut: 7 },
      origin: { ...parentOrigin, sessionId: 'parent/c' },
    },
    { key: 'record/2', record: { recordId: 'b'.repeat(64), sourceCut: 18 }, origin: childOrigin },
  ]
  const materializer = createUsageMaterializer({
    signal: new AbortController().signal,
    options: {},
    key: (id: string) => id,
    generation: 'g',
    ready: async () => ({
      index: map(index),
      control: map(control),
      store: {
        put: async (record: { recordId: string }) => {
          stored.push(record.recordId)
        },
        maintain: async () => false,
        read: async () => ({}),
      },
    }),
    retain: async () => {},
    release: async () => {},
    projector: async () => ({
      namespace: 'live',
      nextRecord: async (after?: string) => entries.find((entry) => !after || entry.key > after),
      hasOpenTurns: async () => false,
    }),
  } as never)
  await materializer.afterContext('parent/c', 18, 'd'.repeat(64), new AbortController().signal)
  // The parent's record keeps the parent's origin (and so its retention evidence); only the child's own is kept.
  expect(index.get('origin/' + 'a'.repeat(64))).toEqual(parentOrigin)
  expect(index.get('origin/' + 'b'.repeat(64))).toEqual(childOrigin)
  expect(stored).toEqual(['b'.repeat(64)])
  expect([...index.keys()].filter((key) => key.startsWith('viewer/parent/c/'))).toEqual([
    `viewer/parent/c/${'18'.padStart(16, '0')}/${'b'.repeat(64)}`,
  ])
  expect(index.get('materialized/parent/c')).toMatchObject({ after: 'record/2' })
})
