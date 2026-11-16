import { hasChildControl } from '@agnes/core'
import {
  discoverObserverChildHead,
  isObserverRecoveryAnchor,
  readObserverOriginGap,
  revalidateObserverOriginHead,
  verifyObserverChildBirth,
  verifyObserverOriginSource,
} from '@agnes/observability/contract'
import { jcs } from '@agnes/protocol'
import type { ObserverContext } from './observer-writer.js'

/** Background only: source leases close before child work and before the original private writer. */
export async function repairObserverOrigins(
  context: ObserverContext,
  id: string,
  signal: AbortSignal,
  probe = false,
) {
  const { deps } = context,
    source = deps.source,
    execute = deps.continuity.executeRecovery
  if (!source?.snapshot || !execute || deps.localSourceSupported !== true)
    throw Error('observerOriginRepairRequired')
  const session = await deps.session(id, signal)
  let captured = context.dirty.get(session),
    pending = context.pending.get(id)
  const owns = () => !session.closingOrClosed && deps.ownsSession?.(session) === true
  if (!owns() || !context.recovery) throw Error('observerOriginRepairRequired')
  const anchorWork = execute.call(deps.continuity, id, 'anchor', { version: 2 }, signal)
  let anchor: import('@agnes/observability/contract').ObserverRecoveryAnchor | undefined
  try {
    anchor = await anchorWork.result
  } finally {
    await anchorWork.drained
  }
  if (probe && (!isObserverRecoveryAnchor(anchor) || anchor.version !== 2 || !anchor.originSeal)) return
  if (!isObserverRecoveryAnchor(anchor) || anchor.version !== 2 || !owns())
    throw Error('observerOriginRepairRequired')
  const head = session.lastSeq
  const baseline = context.recovery.baseline(session, anchor)
  let after = baseline.throughSeq
  let gap = await readObserverOriginGap(source, id, head, anchor, after, signal, async () => {}, baseline)
  if (!owns() || session.lastSeq !== head) throw Error('observerWriterMoved')
  if (!context.recovery.owner(session)) {
    if (gap.origin) throw Error('observerOriginIssuerRequired')
    context.recovery.restore(session, anchor)
    captured = context.dirty.mark(session, baseline.throughSeq)
  } else captured = context.dirty.get(session)
  if (!captured || captured.proof || (pending && !pending.origin)) throw Error('observerOriginRepairRequired')
  if (pending?.session !== session) {
    pending = { seq: captured.requiredSeq, session, origin: true }
    context.pending.set(id, pending)
    context.blocked.add(id)
  }
  const current = () =>
    owns() && context.dirty.get(session) === captured && context.pending.get(id) === pending
  const completed = context.recovery.begin(
    session,
    head,
    baseline.throughSeq,
    () =>
      owns() &&
      context.pending.get(id) === pending &&
      context.dirty.get(session)?.generation === captured.generation,
  )
  while (gap.origin) {
    if (!current() || session.lastSeq !== head) throw Error('observerWriterMoved')
    const origin = gap.origin
    const originDigest = await verifyObserverOriginSource(source, id, head, gap, origin, signal)
    if (
      !completed.verify({
        originSeq: origin.seq,
        originDigest,
        childSessionId: origin.data.childSessionId,
        creationId: origin.data.creationId,
      })
    )
      throw Error('observerOriginIssuerRequired')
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
    gap = await readObserverOriginGap(source, id, head, anchor, after, signal, async () => {}, baseline)
  }
  if (!current() || session.lastSeq !== head || head < captured.requiredSeq)
    throw Error('observerWriterMoved')
  const originSeal = completed.prepareSeal({
    sessionId: id,
    lane: session.lane,
    streamId: anchor.streamId,
    continuityId: anchor.continuityId,
    bindingDigest: anchor.bindingDigest,
    coveredSeq: head,
    integrityDigest: gap.integrityDigest,
    policyRevision: gap.policyRevision,
  })
  const work = execute.call(
    deps.continuity,
    id,
    'witness',
    {
      version: 2,
      originSeal,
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
  completed.complete()
  context.pending.delete(id)
  context.clearBlocked(id)
}
