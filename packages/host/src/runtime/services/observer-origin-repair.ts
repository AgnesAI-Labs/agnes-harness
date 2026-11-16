import { hasChildControl } from '@agnes/core'
import {
  discoverObserverChildHead,
  isObserverRecoveryAnchor,
  readObserverOriginGap,
  revalidateObserverOriginHead,
  verifyObserverChildBirth,
  verifyObserverOriginSource,
} from '@agnes/observability/observer'
import { jcs } from '@agnes/protocol'
import type { ObserverContext } from './observer-writer.js'

/** Background only: source leases close before child work and before the original private writer. */
export async function repairObserverOrigins(context: ObserverContext, id: string, signal: AbortSignal) {
  const { deps } = context,
    source = deps.source,
    execute = deps.continuity.executeRecovery
  if (!source?.snapshot || !execute || deps.localSourceSupported !== true)
    throw Error('observerOriginRepairRequired')
  const session = await deps.session(id, signal),
    captured = context.dirty.get(session),
    pending = context.pending.get(id)
  if (
    !captured ||
    captured.proof ||
    !pending?.origin ||
    pending.session !== session ||
    deps.ownsSession?.(session) !== true
  )
    throw Error('observerOriginRepairRequired')
  const current = () =>
    !session.closingOrClosed &&
    deps.ownsSession?.(session) === true &&
    context.dirty.get(session) === captured &&
    context.pending.get(id) === pending
  const anchorWork = execute.call(deps.continuity, id, 'anchor', {}, signal)
  let anchor: import('@agnes/observability/contract').ObserverRecoveryAnchor | undefined
  try {
    anchor = await anchorWork.result
  } finally {
    await anchorWork.drained
  }
  if (!isObserverRecoveryAnchor(anchor) || !current()) throw Error('observerOriginRepairRequired')
  const head = session.lastSeq
  let after = anchor.seq,
    gap = await readObserverOriginGap(source, id, head, anchor, after, signal, async () => {
      /* The original private producer verifies retained mixed proofs. */
    })
  while (gap.origin) {
    if (!current() || session.lastSeq !== head) throw Error('observerWriterMoved')
    const origin = gap.origin
    await verifyObserverOriginSource(source, id, head, gap, origin, signal)
    // The source is drained here. A missing live Kernel entry says nothing about its ledger.
    const storage = session.d.log.storage
    if (!hasChildControl(storage)) throw Error('observerOriginRepairRequired')
    const record = await storage.lookupByKey(origin.data.childSessionId)
    if (
      record &&
      (record.parentKey !== id ||
        record.creationId !== origin.data.creationId ||
        record.boundarySeq >= origin.seq)
    )
      throw Error('observerOriginRepairRequired')
    const childHead = await discoverObserverChildHead(source, origin.data.childSessionId, signal)
    if (childHead !== undefined && childHead > 0) {
      if (!record) throw Error('observerOriginRepairRequired')
      const ownBirth = await verifyObserverChildBirth(source, id, origin, childHead, signal, record)
      if (!ownBirth && record.creationPhase === 'committed') throw Error('observerOriginRepairRequired')
    } else if (record?.creationPhase === 'committed') throw Error('observerOriginRepairRequired')
    // Phase never proves absence: the complete discovery above and the unchanged owning row do.
    if (jcs(await storage.lookupByKey(origin.data.childSessionId)) !== jcs(record))
      throw Error('observerOriginRepairRequired')
    await revalidateObserverOriginHead(source, id, head, gap.integrityDigest, signal)
    if (!current() || session.lastSeq !== head) throw Error('observerWriterMoved')
    after = origin.seq
    gap = await readObserverOriginGap(source, id, head, anchor, after, signal, async () => {
      /* The original private producer verifies retained mixed proofs. */
    })
  }
  if (!current() || session.lastSeq !== head || head < captured.requiredSeq)
    throw Error('observerWriterMoved')
  const work = execute.call(
    deps.continuity,
    id,
    'witness',
    {
      anchorDigest: anchor.anchorDigest,
      seq: head,
      integrityDigest: gap.integrityDigest,
      policyRevision: gap.policyRevision,
    },
    signal,
  )
  try {
    await work.result
  } finally {
    await work.drained
  }
  signal.throwIfAborted()
  if (!current() || session.lastSeq !== head) throw Error('observerWriterMoved')
  await revalidateObserverOriginHead(source, id, head, gap.integrityDigest, signal)
  if (
    !current() ||
    session.lastSeq !== head ||
    !context.dirty.complete(session, captured, { throughSeq: head, integrityDigest: gap.integrityDigest })
  )
    throw Error('observerWriterMoved')
  context.pending.delete(id)
  context.clearBlocked(id)
}
