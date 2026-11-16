import { inspectJsonData, jcs, type ObserverIdentity, validateEvent } from '@agnes/protocol'
import type { ObserverReadPort } from './observer-contract.js'
import type { ObserverOwnBirth } from './observer-origin-child.js'
import { revalidateObserverOriginHead, walkObserverSource } from './observer-origin-recovery.js'

/** The descriptor is original producer data. This independently verifies its actual native source. */
export async function verifyObserverBirthSource(
  source: ObserverReadPort,
  id: string,
  head: number,
  birth: ObserverOwnBirth,
  signal: AbortSignal,
) {
  if (birth.lane !== 'main') throw Error('observerBirthMismatch')
  const parent = birth.parent
  let parentDigest: string | undefined
  if (parent) {
    if (!source.snapshot) throw Error('observerSourceUnsupported')
    const original = await source.snapshot(parent.sessionId, parent.boundarySeq, signal)
    try {
      parentDigest = await original.integrityAt(parent.boundarySeq, signal)
    } finally {
      await original.close()
    }
  }
  let seen = false,
    policyRevision = 0,
    birthPolicy = 0,
    priorStream: string | undefined,
    identity: ObserverIdentity | undefined,
    identitySeq = 0,
    admitted = false
  let lineage: { throughSeq: number; integrityDigest: string } | undefined
  const integral = await walkObserverSource(
    source,
    id,
    head,
    signal,
    [
      ...(parent && parentDigest ? [{ throughSeq: parent.boundarySeq, integrityDigest: parentDigest }] : []),
      { throughSeq: birth.ownStartSeq, integrityDigest: birth.ownStartDigest },
    ],
    (event) => {
      if (
        event.type.startsWith('x/observer/') &&
        (event.origin !== 'system' ||
          event.trust !== 'trusted' ||
          event.lane !== 'main' ||
          !validateEvent(event).ok)
      )
        throw Error('observerBirthMismatch')
      if (event.type === 'x/observer/grant' || event.type === 'x/observer/revoke')
        policyRevision = Math.max(policyRevision, (event.data as { policyRevision: number }).policyRevision)
      if (event.seq < birth.ownStartSeq) {
        if (event.type === 'x/observer/identity') priorStream = (event.data as ObserverIdentity).streamId
        return
      }
      if (event.seq === birth.ownStartSeq) {
        const data = event.data as { key?: string; parent?: unknown }
        if (
          event.type !== 'session/start' ||
          event.origin !== 'system' ||
          event.trust !== 'trusted' ||
          event.lane !== 'main' ||
          data.key !== id ||
          birth.ownStartSeq !== (parent?.boundarySeq ?? 0) + 1 ||
          jcs(data.parent ?? null) !==
            jcs(parent ? { key: parent.sessionId, boundarySeq: parent.boundarySeq } : null)
        )
          throw Error('observerBirthMismatch')
        seen = true
        birthPolicy = policyRevision
      } else if (event.type === 'session/start' && (event.data as { key?: string }).key === id)
        throw Error('observerBirthMismatch')
      if (event.type === 'x/observer/identity') {
        const next = event.data as ObserverIdentity
        if (next.lineage) {
          if (
            next.lineage.inheritedThrough !== event.seq - 1 ||
            next.lineage.inheritedThrough < birth.ownStartSeq ||
            next.lineage.parentStreamId !== priorStream ||
            next.streamId === priorStream
          )
            throw Error('observerBirthMismatch')
          lineage = {
            throughSeq: next.lineage.inheritedThrough,
            integrityDigest: next.lineage.inheritedDigest,
          }
        } else if (parent && priorStream) throw Error('observerBirthMismatch')
        identity = next
        identitySeq = event.seq
        admitted = false
        priorStream = next.streamId
      }
      if (event.type === 'x/observer/local-admission') {
        const data = event.data as { identitySeq: number; rulesEventSeq: number; rulesDigest: string }
        admitted =
          !!identity &&
          identitySeq > birth.ownStartSeq &&
          data.identitySeq === identitySeq &&
          data.rulesEventSeq === identity.rulesEventSeq &&
          data.rulesDigest === identity.rulesDigest &&
          event.seq > identitySeq
      }
    },
  )
  if (
    !seen ||
    !identity ||
    !admitted ||
    !inspectJsonData({ birth, parentDigest: parentDigest ?? null, lineage: lineage ?? null }, 1024).ok
  )
    throw Error('observerBirthMismatch')
  if (lineage) {
    if (!source.snapshot) throw Error('observerSourceUnsupported')
    const original = await source.snapshot(id, head, signal)
    try {
      if (
        (await original.integrityAt(lineage.throughSeq, signal)) !== lineage.integrityDigest ||
        (await original.integrityAt(head, signal)) !== integral
      )
        throw Error('observerBirthMismatch')
    } finally {
      await original.close()
    }
  }
  const result = {
    prefix: {
      throughSeq: birth.ownStartSeq,
      integrityDigest: birth.ownStartDigest,
      policyRevision: birthPolicy,
    },
    parentProof:
      parent && parentDigest
        ? { sessionId: parent.sessionId, throughSeq: parent.boundarySeq, integrityDigest: parentDigest }
        : undefined,
    streamId: identity.streamId,
    integrityDigest: integral,
    policyRevision,
  }
  if (!inspectJsonData({ birth, ...result, parentProof: result.parentProof ?? null }, 1024).ok)
    throw Error('observerBirthMismatch')
  return result
}
export async function revalidateObserverBirthParent(
  source: ObserverReadPort,
  proof: Awaited<ReturnType<typeof verifyObserverBirthSource>>,
  signal: AbortSignal,
) {
  if (proof.parentProof)
    await revalidateObserverOriginHead(
      source,
      proof.parentProof.sessionId,
      proof.parentProof.throughSeq,
      proof.parentProof.integrityDigest,
      signal,
    )
}
