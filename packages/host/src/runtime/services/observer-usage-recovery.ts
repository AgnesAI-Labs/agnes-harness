import type { ObserverContinuityPort, ObserverReadPort } from '@agnes/observability/contract'
import {
  type EventEnvelope,
  jcs,
  type ObserverGrant,
  type ObserverPrepared,
  type ObserverReceipt,
} from '@agnes/protocol'
import type { HostSession } from '../lifecycle/host.js'
import { createControlReader } from './observer-control-read.js'
import { observerFacts } from './observer-facts.js'

/** One original ledger batch per page. Control reconstruction alone never proves receipt durability. */
export async function readUsageDeliveryRecovery(
  session: HostSession,
  source: ObserverReadPort,
  continuity: ObserverContinuityPort,
  input: { grant: ObserverGrant; afterSeq?: number },
  signal: AbortSignal,
) {
  const head = session.lastSeq,
    id = session.key
  if (
    !input ||
    input.grant?.channel !== 'usage' ||
    (input.afterSeq !== undefined && (!Number.isSafeInteger(input.afterSeq) || input.afterSeq < 0))
  )
    throw Error('observerRecoveryUnavailable')
  const facts = await observerFacts(session, signal, {}, head)
  if (jcs(facts.grant('usage')) !== jcs(input.grant)) throw Error('observerGrantInactive')
  const reader = createControlReader(session, head, signal)
  const prepared = await reader.find(
    ['x/observer/prepared'],
    (row) => {
      const data = row.data as ObserverPrepared
      return (
        data.channel === 'usage' &&
        data.streamId === input.grant.streamId &&
        data.epoch === input.grant.epoch &&
        data.destinationId === input.grant.destinationId &&
        data.rulesDigest === input.grant.rulesDigest
      )
    },
    (input.afterSeq ?? 0) + 1,
    'asc',
  )
  const manifest = prepared?.data as Extract<ObserverPrepared, { channel: 'usage' }> | undefined
  const accepted = manifest
    ? await reader.find(
        ['x/observer/receipt'],
        (row) => {
          const data = row.data as ObserverReceipt
          return data.channel === 'usage' && data.batchId === manifest.batchId && data.accepted.length > 0
        },
        prepared!.seq + 1,
        'desc',
      )
    : undefined
  const lease = head ? await source.snapshot?.(id, head, signal) : undefined
  let integrityDigest: string
  try {
    let fromSeq = prepared?.seq ?? 1
    for (const row of [prepared, accepted].filter((row): row is EventEnvelope => !!row)) {
      // A snapshot is a sequential verified reader. New source rows can separate a retained
      // preparation from its later receipt; consume those gaps without retaining their contents.
      while (fromSeq <= row.seq) {
        const query = {
          fromSeq,
          toSeq: row.seq,
          limit: Math.min(64, row.seq - fromSeq + 1),
          maxBytes: 1024 * 1024,
          maxEventBytes: 4 * 1024 * 1024,
        }
        const page = lease ? await lease.scan(query, signal) : await source.scan(id, query, signal)
        if (
          !page.events.length ||
          page.nextSeq !== fromSeq + page.events.length ||
          page.nextSeq > row.seq + 1 ||
          page.events.some((event, index) => event.seq !== fromSeq + index)
        )
          throw Error('observerSourceMismatch')
        if (page.nextSeq === row.seq + 1 && jcs(page.events.at(-1)) !== jcs(row))
          throw Error('observerSourceMismatch')
        fromSeq = page.nextSeq
      }
    }
    integrityDigest = lease
      ? await lease.integrityAt(head, signal)
      : await source.integrityAt(id, head, signal)
    if (!/^[0-9a-f]{64}$/.test(integrityDigest)) throw Error('observerSourceMismatch')
  } finally {
    await lease?.close()
  }
  // Close our read lease before the outside witness performs its own verified source inspection.
  const proof = await continuity.inspect(id, signal)
  if (proof.state !== 'continuous' || proof.continuityId !== input.grant.continuityId)
    throw Error('observerContinuityUnavailable')
  if (session.lastSeq !== head) throw Error('observerSourceChanged')
  signal.throwIfAborted()
  return {
    ...(manifest ? { manifest, cursor: prepared!.seq } : {}),
    ...(accepted ? { receipt: accepted.data as Extract<ObserverReceipt, { channel: 'usage' }> } : {}),
    sourceProof: { throughSeq: head, integrityDigest },
  }
}
