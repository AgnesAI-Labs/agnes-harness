import type { ObserverReadPort } from '@agnes/observability/contract'
import type { EventEnvelope } from '@agnes/protocol'
import { expect, it } from 'vitest'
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
  const scans: number[] = []
  const digest = (seq: number) =>
    JSON.stringify(events.filter((row) => row.seq <= seq).map((row) => row.type))
  const read = {
    snapshot: async (_id: string, toSeq: number) => ({
      scan: async (query: { fromSeq: number; limit: number }) => {
        scans.push(query.fromSeq)
        const rows = events
          .filter((row) => row.seq >= query.fromSeq && row.seq <= toSeq)
          .slice(0, query.limit)
        return { events: rows, nextSeq: (rows.at(-1)?.seq ?? toSeq) + 1, sourceBytes: 0 }
      },
      integrityAt: async (seq: number) => digest(seq),
      close: async () => {},
    }),
  } as unknown as ObserverReadPort
  return { read, scans }
}

it('resumes the scope fold only from a re-verified cut and refolds a changed prefix from the first row', async () => {
  const signal = new AbortController().signal
  const events = [
    event(1, 'session/start'),
    event(2, 'x/observer/identity', { streamId: 'stream' }),
    event(3, 'x/observer/local-admission'),
  ]
  const first = source(events)
  const initial = await inspectUsageScope(first.read, 'session', 3, signal)
  expect(initial).toMatchObject({ selected: true, grants: false, rebuild: undefined })
  expect(first.scans).toEqual([1])
  events.push(event(4, 'turn/start'), event(5, 'x/observer/grant'))
  const resumed = source(events)
  const next = await inspectUsageScope(resumed.read, 'session', 5, signal, initial.state)
  expect(resumed.scans).toEqual([4])
  expect(next).toMatchObject({ selected: true, grants: true, state: { throughSeq: 5 } })
  // The same cut no longer verifies to the folded digest (a replaced source): refold everything.
  events.splice(2, 1, event(3, 'turn/start'))
  const replaced = source(events)
  const refolded = await inspectUsageScope(replaced.read, 'session', 5, signal, next.state)
  expect(replaced.scans).toEqual([1])
  expect(refolded).toMatchObject({ selected: false, grants: true })
})
