import type { ObserverReadPort } from '@agnes/observability/contract'
import { type EventEnvelope, jcs, type ObserverIdentity, sha256Hex } from '@agnes/protocol'

/** The actual default writer's parent descriptor only selects an inherited cut. */
export async function observerParentPrefix(
  source: ObserverReadPort,
  parent: { key: string; boundarySeq: number } | undefined,
  signal: AbortSignal,
) {
  if (!parent) return
  if (!source.snapshot || !Number.isSafeInteger(parent.boundarySeq) || parent.boundarySeq < 1)
    throw Error('observerSourceUnsupported')
  const lease = await source.snapshot(parent.key, parent.boundarySeq, signal)
  try {
    const integrityDigest = await lease.integrityAt(parent.boundarySeq, signal)
    if (!/^[a-f0-9]{64}$/.test(integrityDigest)) throw Error('observerSourceUnsupported')
    return { throughSeq: parent.boundarySeq, integrityDigest }
  } finally {
    await lease.close()
  }
}

/**
 * Inherited controls remain source evidence; they never supply this root's identity or grants. A delegated
 * child folds only with its committed task record's `delegation`, which its own start must equal.
 */
export function observerOwnBirth(
  id: string,
  parent: { key: string; boundarySeq: number } | undefined,
  delegation?: Readonly<{ kind: 'spawn' | 'fork'; creationId: string }>,
) {
  const ownSeq = (parent?.boundarySeq ?? 0) + 1
  let startDigest: string | undefined,
    requiresContinuity = !!parent,
    priorStream: string | undefined
  let identity: ObserverIdentity | undefined,
    identitySeq = 0,
    admitted = false
  return {
    fold(event: Readonly<EventEnvelope>) {
      if (event.seq < ownSeq) {
        if (event.type === 'x/observer/identity') priorStream = (event.data as ObserverIdentity).streamId
        return false
      }
      if (event.type === 'session/start') {
        const data = event.data as {
          key?: string
          parent?: { key?: string; boundarySeq?: number }
          imported?: unknown
          delegation?: { kind?: unknown; creationId?: unknown }
        }
        if (
          event.seq !== ownSeq ||
          startDigest ||
          data.key !== id ||
          (delegation
            ? !parent ||
              data.delegation?.kind !== delegation.kind ||
              data.delegation.creationId !== delegation.creationId
            : data.delegation !== undefined) ||
          jcs(data.parent ?? null) !== jcs(parent ?? null) ||
          event.origin !== 'system' ||
          event.trust !== 'trusted' ||
          event.lane !== 'main'
        )
          throw Error('observerSourceUnsupported')
        startDigest = sha256Hex(jcs(event))
        requiresContinuity ||= data.imported !== undefined
      }
      if (event.type === 'x/observer/identity') {
        const next = event.data as ObserverIdentity
        if (
          next.lineage &&
          (next.lineage.inheritedThrough !== event.seq - 1 ||
            next.lineage.inheritedThrough < ownSeq ||
            next.lineage.parentStreamId !== priorStream ||
            next.streamId === priorStream)
        )
          throw Error('observerSourceUnsupported')
        identity = next
        identitySeq = event.seq
        admitted = false
        priorStream = next.streamId
        requiresContinuity ||= next.lineage !== undefined
      }
      if (event.type === 'x/observer/local-admission') {
        const data = event.data as { identitySeq: number; rulesEventSeq: number; rulesDigest: string }
        admitted =
          !!identity &&
          data.identitySeq === identitySeq &&
          data.rulesEventSeq === identity.rulesEventSeq &&
          data.rulesDigest === identity.rulesDigest &&
          event.seq > identitySeq
      }
      return true
    },
    result() {
      if (!startDigest || (requiresContinuity && (!identity || identitySeq <= ownSeq || !admitted)))
        throw Error('observerSourceUnsupported')
      return { startDigest, requiresContinuity, lineage: identity?.lineage }
    },
  }
}

/** Check the explicit lineage prefix on its own original lease after the traversal has drained. */
export async function verifyObserverBirthLineage(
  source: ObserverReadPort,
  id: string,
  head: number,
  digest: string,
  lineage: NonNullable<ObserverIdentity['lineage']>,
  signal: AbortSignal,
) {
  if (!source.snapshot || lineage.inheritedThrough > head) throw Error('observerSourceUnsupported')
  const lease = await source.snapshot(id, head, signal)
  try {
    if (
      (await lease.integrityAt(lineage.inheritedThrough, signal)) !== lineage.inheritedDigest ||
      (await lease.integrityAt(head, signal)) !== digest
    )
      throw Error('observerSourceMismatch')
  } finally {
    await lease.close()
  }
}
