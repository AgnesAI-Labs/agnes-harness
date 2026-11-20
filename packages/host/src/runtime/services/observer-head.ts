import type { ObserverReadPort } from '@agnes/observability/contract'
import { jcs, type ObserverGrant, sha256Hex } from '@agnes/protocol'
import { observerSourceRevision } from './observer-source-revision.js'
/** Local witness metadata, rebuilt from verified backend facts, never from wire permission claims. */
export async function observerHead(source: ObserverReadPort, id: string, head: number, signal: AbortSignal) {
  let streamId = '',
    policyRevision = 0,
    authoritySeq = 0
  let usageGrant: ObserverGrant | undefined, grantActorDigest: string | undefined
  let trajectoryGrant: ObserverGrant | undefined, trajectoryActorDigest: string | undefined
  // Channel 3 progress of the current grant only: its accepted coverage and its last prepared batch.
  let trajectoryAcceptedThrough: number | undefined,
    trajectoryLast: { batchId: string; preparedSeq: number; receiptSeq: number | null } | undefined
  const prepared = new Set<string>()
  const lease = head ? await source.snapshot?.(id, head, signal) : undefined
  try {
    for (let seq = 1; seq <= head; ) {
      const query = {
        fromSeq: seq,
        toSeq: head,
        limit: 64,
        maxBytes: 1024 * 1024,
        maxEventBytes: 4 * 1024 * 1024,
      }
      const page = lease ? await lease.scan(query, signal) : await source.scan(id, query, signal)
      if (page.nextSeq <= seq) throw Error('observerSourceUnsupported')
      for (const row of page.events) {
        if (
          row.origin !== 'system' ||
          row.trust !== 'trusted' ||
          row.lane !== 'main' ||
          !row.type.startsWith('x/observer/')
        )
          continue
        const data = row.data as Record<string, unknown>
        if (row.type === 'x/observer/identity' && typeof data.streamId === 'string') {
          streamId = data.streamId
          usageGrant = trajectoryGrant = undefined
          grantActorDigest = trajectoryActorDigest = undefined
          prepared.clear()
        }
        policyRevision = observerSourceRevision(policyRevision, row)
        if (data.channel === 'usage' && data.streamId === streamId) {
          if (row.type === 'x/observer/grant') {
            usageGrant = row.data as ObserverGrant
            grantActorDigest = sha256Hex(jcs(row.actor))
          }
          if (row.type === 'x/observer/revoke') {
            usageGrant = undefined
            grantActorDigest = undefined
          }
        }
        if (data.channel === 'trajectory' && data.streamId === streamId) {
          if (row.type === 'x/observer/grant' || row.type === 'x/observer/revoke') {
            trajectoryGrant = row.type === 'x/observer/grant' ? (row.data as ObserverGrant) : undefined
            trajectoryActorDigest = trajectoryGrant ? sha256Hex(jcs(row.actor)) : undefined
            trajectoryAcceptedThrough = trajectoryLast = undefined
          } else if (
            trajectoryGrant &&
            data.epoch === trajectoryGrant.epoch &&
            data.destinationId === trajectoryGrant.destinationId &&
            typeof data.batchId === 'string'
          ) {
            if (row.type === 'x/observer/prepared')
              trajectoryLast = { batchId: data.batchId, preparedSeq: row.seq, receiptSeq: null }
            if (row.type === 'x/observer/receipt' && typeof data.acceptedThrough === 'number') {
              trajectoryAcceptedThrough = Math.max(trajectoryAcceptedThrough ?? 0, data.acceptedThrough)
              if (trajectoryLast?.batchId === data.batchId) trajectoryLast.receiptSeq = row.seq
            }
          }
        }
        if (row.type === 'x/observer/prepared' && typeof data.batchId === 'string') prepared.add(data.batchId)
        if (row.type === 'x/observer/receipt' && typeof data.batchId === 'string')
          prepared.delete(data.batchId)
        authoritySeq = row.seq
      }
      seq = page.nextSeq
    }
  } finally {
    await lease?.close()
  }
  return {
    seq: head,
    streamId,
    policyRevision,
    authoritySeq,
    preparedIds: [...prepared],
    ...(usageGrant ? { usageGrant, grantActorDigest } : {}),
    ...(trajectoryGrant
      ? {
          trajectoryGrant,
          trajectoryActorDigest,
          ...(trajectoryAcceptedThrough === undefined ? {} : { trajectoryAcceptedThrough }),
          ...(trajectoryLast ? { trajectoryLast } : {}),
        }
      : {}),
  }
}
