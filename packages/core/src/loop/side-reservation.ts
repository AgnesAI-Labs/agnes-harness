import { hasDurableReservations } from '@agnes/core-child-control/child/store'
import { CoreError, type Event } from '@agnes/core-common/types'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import { reservedEffectId } from '../child/primary-permit.js'
import { excludedAttempts } from '../orchestrator/context-paid-attempt.js'
import type { SessionImpl } from '../step/session.js'

// The local prefix starts after the fork cut. An inherited marker belongs to the parent's writer.
export async function recoverModelReservations(s: SessionImpl) {
  const range = { fromSeq: (s.d.log.parent?.boundarySeq ?? 0) + 1, toSeq: s.lastSeq, lane: s.lane }
  const read = (type: string[]) => scanPages((q) => s.d.log.scan(q), { ...range, type })
  const pending = new Map<string, Event>()
  const trusted = (row: Event) => row.origin === 'system' && row.trust === 'trusted'
  for await (const page of read(['x/core/model-reservation']))
    for (const row of page)
      if (trusted(row)) pending.set(reservedEffectId(s.key, (row.data as { effectId: string }).effectId), row)
  if (!pending.size) return
  for await (const page of read(['effect/intent', 'x/core/side-call-intent', 'x/core/compaction-attempt']))
    for (const row of page) {
      const d = row.data as { effectId?: string; binding?: { effectId: string } }
      const id = d.binding?.effectId ?? d.effectId
      if (id && trusted(row)) pending.delete(id)
    }
  for (const marker of pending.values()) await releaseOldHold(s, marker)
}

export async function releaseUnsentSideReservation(s: SessionImpl, row: Event, groups: Map<string, Event[]>) {
  const { effectId } = row.data as { effectId: string }
  const related = groups.get(effectId) ?? []
  if (
    !effectId.startsWith('side:') &&
    !related.some((r) => r.type === 'x/core/compaction-intent' && r.seq < row.seq)
  )
    return
  const excluded = excludedAttempts(related)
  if (related.some((r) => r.type === 'x/core/compaction-attempt' && !excluded.has(r.seq))) return
  await releaseOldHold(s, row)
}

async function releaseOldHold(s: SessionImpl, row: Event) {
  const d = row.data as {
    sessionKey?: string
    lane?: string
    scopeIds?: string[]
    incarnation?: string
    writerEpoch: string
    rootTaskId: string
    effectId: string
    requestHash: string
    writerGeneration: number
    qMicro: string
  }
  if (
    !d.writerEpoch ||
    d.writerEpoch === s.contextWriter.writerEpoch ||
    d.incarnation !== s.d.log.contextIdentity?.incarnation
  )
    return
  const store = s.d.log.storage
  if (!hasDurableReservations(store)) throw new CoreError('E_BUDGET', 'summary reservation store unavailable')
  const record = await store.lookupReservationByIdentity(d.rootTaskId, d.effectId, d.requestHash)
  if (
    record?.status === 'held' &&
    record.rootTaskId === d.rootTaskId &&
    record.effectId === d.effectId &&
    record.requestHash === d.requestHash &&
    (record.owner
      ? d.sessionKey === s.key &&
        d.lane === s.lane &&
        record.owner.sessionKey === s.key &&
        record.owner.lane === s.lane &&
        record.owner.writerEpoch === d.writerEpoch &&
        record.owner.incarnation === d.incarnation &&
        JSON.stringify(d.scopeIds) === JSON.stringify(record.scopeIds)
      : !d.sessionKey &&
        !d.scopeIds &&
        d.rootTaskId.startsWith(s.key + ':' + s.lane + ':') &&
        /^\d+$/.test(d.rootTaskId.slice((s.key + ':' + s.lane + ':').length)) &&
        record.scopeIds.length === 1 &&
        record.scopeIds[0] === `root:${d.rootTaskId}` &&
        !(await store.lookupByKey(s.key)) &&
        (await store.listByRoot(d.rootTaskId)).length === 0) &&
    record.writerGeneration === d.writerGeneration &&
    record.qMicro.toString() === d.qMicro
  )
    await store.releaseReservation({ permitId: record.permitId, writerGeneration: record.writerGeneration })
}
