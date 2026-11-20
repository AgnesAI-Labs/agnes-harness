import type { ObserverReadPort } from '@agnes/observability/contract'
import type { EventEnvelope } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { foldsUsagePrefix, foldUsagePrefix } from '../src/supervisor/observer-usage-materializer.js'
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
