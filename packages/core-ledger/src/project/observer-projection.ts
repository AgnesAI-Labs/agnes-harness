import type { ObserverCallView } from '@agnes/protocol'

/** Identity of one immutable original-rule projection cut; never external authorization. */
export type ObserverCanonicalCallCut = Readonly<{
  streamId: string
  turnId: string
  turnStartSeq: number
  sourceCut: number
  rulesDigest: string
}>

/** Original committed structural evidence. Missing or ambiguous links remain unknown. */
export type ObserverCanonicalCallContext = Readonly<{
  call: ObserverCallView
  /** Unique request/sent sequence, not a possibly reused request/header sequence. */
  requestSeq: number | null
  stepStartSeq: number | null
  startedAt: string | null
  endedAt: string | null
}>

/** Whole changed views only, at most 64 entries and 1 MiB, ordered by original call sequence. */
export type ObserverCanonicalChangedCallPage = Readonly<{
  cut: ObserverCanonicalCallCut
  entries: readonly ObserverCanonicalCallContext[]
  /** Owner-bound to this immutable cut and projection generation. */
  cursor?: string
}>

import type { EventEnvelope, ObserverUsageRecord } from '@agnes/protocol'
import {
  type ObserverProjectionCall,
  observerProjectionCallView,
  observerTurnEvent,
} from './observer-turn.js'
import { createObserverTurnState, type ObserverTurnHeader } from './observer-usage.js'
import { type ObserverProjectionIndex, projectionNumber, runIndexedProjection } from './projection-state.js'

export type { ObserverProjectionIndex } from './projection-state.js'

/** A growing turn is stored as individual indexed cells, never as one serialized turn blob. */
export async function openObserverTurnProjection(
  input: Parameters<typeof createObserverTurnState>[0],
  index: ObserverProjectionIndex,
) {
  const prefix = `turn/${projectionNumber(input.turnStartSeq)}/`
  await index.transaction(async () => {
    const existing = await index.get<ObserverTurnHeader>(`${prefix}header`)
    if (existing) {
      if (existing.streamId !== input.streamId) throw Error('projectionConflict')
      return
    }
    const { entries: _entries, ...header } = createObserverTurnState(input)
    await index.set(`${prefix}header`, header)
  })
  return {
    async fold(events: Iterable<Readonly<EventEnvelope>>): Promise<ObserverUsageRecord[]> {
      const records: ObserverUsageRecord[] = []
      for (const event of events) {
        const record = await index.transaction(async () => {
          const header = await index.get<ObserverTurnHeader>(`${prefix}header`)
          if (!header) throw Error('observerProjectionUnavailable')
          if (event.seq <= header.lastSeq) return
          const record = await runIndexedProjection(observerTurnEvent(header, event), index, prefix)
          if (record) await index.set(`${prefix}record/${projectionNumber(record.sourceCut)}`, record)
          await index.set(`${prefix}header`, header)
          return record
        })
        if (record) records.push(record)
      }
      return records
    },
    async calls(after?: string, limit = 64): Promise<ObserverCallView[]> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw Error('observerProjectionLimit')
      const calls: ObserverCallView[] = []
      let cursor = after
      while (calls.length < limit) {
        const item = await index.next<number>(`${prefix}call-order/`, cursor)
        if (!item) break
        cursor = item[0]
        const call = await index.get<ObserverProjectionCall>(`${prefix}call/${item[1]}`)
        if (!call) throw Error('observerProjectionUnavailable')
        calls.push(observerProjectionCallView(call))
      }
      return calls
    },
  }
}
export { type ObserverRecordOrigin, openObserverSessionProjection } from './observer-session.js'
