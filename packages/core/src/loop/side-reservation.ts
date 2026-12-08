import { hasDurableReservations } from '@agnes/core-child-control/child/store'
import { CoreError, type Event } from '@agnes/core-common/types'
import type { SessionImpl } from '../step/session.js'

/** The old writer can no longer append an attempt. Look up precisely the debit it prepared. */
export async function releaseUnsentSideReservation(s: SessionImpl, row: Event, groups: Map<string, Event[]>) {
  const d = row.data as {
    incarnation: string
    writerEpoch: string
    rootTaskId: string
    effectId: string
    requestHash: string
    writerGeneration: number
    qMicro: string
  }
  if (
    d.incarnation !== s.d.log.contextIdentity?.incarnation ||
    d.writerEpoch === s.contextWriter.writerEpoch ||
    (!d.effectId.startsWith('side:') &&
      !groups.get(d.effectId)?.some((r) => r.type === 'x/core/compaction-intent' && r.seq < row.seq)) ||
    groups.get(d.effectId)?.some((r) => r.type === 'x/core/compaction-attempt')
  )
    return
  const store = s.d.log.storage
  if (!hasDurableReservations(store)) throw new CoreError('E_BUDGET', 'summary reservation store unavailable')
  const record = await store.lookupReservationByIdentity(d.rootTaskId, d.effectId, d.requestHash)
  if (
    record?.status === 'held' &&
    record.writerGeneration === d.writerGeneration &&
    record.qMicro.toString() === d.qMicro
  )
    await store.releaseReservation({ permitId: record.permitId, writerGeneration: record.writerGeneration })
}
