import { setImmediate } from 'node:timers/promises'
import { type EventEnvelope, type ObserverChildOrigin, validateEvent } from '@agnes/protocol'
import type { ObserverReadPort, ObserverReadSnapshot, ObserverRecoveryAnchor } from './observer-contract.js'

type Origin = Readonly<{ seq: number; data: ObserverChildOrigin }>
function denied(): never {
  throw Error('observerOriginRepairRequired')
}
export async function walkObserverSource(
  source: ObserverReadPort,
  id: string,
  head: number,
  signal: AbortSignal,
  prefixes: readonly { throughSeq: number; integrityDigest: string }[],
  fold: (event: Readonly<EventEnvelope>) => void | Promise<void>,
  capture?: { throughSeq: number; digest?: string },
) {
  if (!source.snapshot) denied()
  const lease = await source.snapshot(id, head, signal)
  try {
    for (const prefix of [...prefixes, ...(capture ? [capture] : [])].sort(
      (a, b) => a.throughSeq - b.throughSeq,
    )) {
      if (prefix.throughSeq > head) denied()
      const digest = await lease.integrityAt(prefix.throughSeq, signal)
      if (
        !/^[a-f0-9]{64}$/.test(digest) ||
        ('integrityDigest' in prefix && digest !== prefix.integrityDigest)
      )
        denied()
      if (prefix === capture) capture.digest = digest
    }
    for (let from = 1; from <= head; ) {
      const page = await lease.scan(
        { fromSeq: from, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 },
        signal,
      )
      if (
        !page.events.length ||
        page.nextSeq !== from + page.events.length ||
        page.events.length > 64 ||
        page.nextSeq > head + 1 ||
        page.sourceBytes > (page.events.length === 1 ? 4 : 1) * 1024 * 1024
      )
        denied()
      for (const [index, event] of page.events.entries()) {
        if (event.seq !== from + index) denied()
        await fold(event)
      }
      from = page.nextSeq
      await setImmediate(undefined, { signal })
    }
    const integrityDigest = await lease.integrityAt(head, signal)
    if (!/^[a-f0-9]{64}$/.test(integrityDigest)) denied()
    return integrityDigest
  } finally {
    await lease.close()
  }
}

/** Bounded source data only. The original private witness producer remains the authority. */
export async function readObserverOriginGap(
  source: ObserverReadPort,
  id: string,
  head: number,
  anchor: Pick<ObserverRecoveryAnchor, 'seq' | 'streamId' | 'integrityDigest' | 'policyRevision'>,
  after: number,
  signal: AbortSignal,
  mixed?: (event: Readonly<EventEnvelope>) => Promise<void>,
  certified?: { throughSeq: number; integrityDigest?: string; policyRevision: number },
) {
  let origin: Origin | undefined,
    streamId: string | undefined,
    policyRevision = 0
  const integrityDigest = await walkObserverSource(
    source,
    id,
    head,
    signal,
    [
      { throughSeq: anchor.seq, integrityDigest: anchor.integrityDigest },
      ...(certified?.throughSeq && certified.integrityDigest
        ? [{ throughSeq: certified.throughSeq, integrityDigest: certified.integrityDigest }]
        : []),
    ],
    async (event) => {
      if (!event.type.startsWith('x/observer/')) {
        if (event.seq === certified?.throughSeq && policyRevision !== certified.policyRevision) denied()
        return
      }
      if (
        event.origin !== 'system' ||
        event.trust !== 'trusted' ||
        event.lane !== 'main' ||
        !validateEvent(event).ok
      )
        denied()
      if (event.type === 'x/observer/identity') streamId = (event.data as { streamId: string }).streamId
      if (event.type === 'x/observer/grant' || event.type === 'x/observer/revoke')
        policyRevision = Math.max(policyRevision, (event.data as { policyRevision: number }).policyRevision)
      if (event.seq === certified?.throughSeq && policyRevision !== certified.policyRevision) denied()
      if (event.type === 'x/observer/child-origin') {
        if (!origin && event.seq > after && event.seq > (certified?.throughSeq ?? anchor.seq))
          origin = { seq: event.seq, data: structuredClone(event.data) as ObserverChildOrigin }
        return
      }
      if (event.seq <= anchor.seq) return
      // Mixed preparation and receipt require an original retained proof, never a replayed issuer.
      if (event.type !== 'x/observer/child-origin') {
        if (mixed && (event.type === 'x/observer/prepared' || event.type === 'x/observer/receipt')) {
          await mixed(event)
          return
        }
        denied()
      }
    },
  )
  if (streamId !== anchor.streamId || policyRevision < anchor.policyRevision) denied()
  return { integrityDigest, policyRevision, origin }
}

/** Verify the exact committed normal receipt and its turn/step/call in a separately drained cut. */
export async function verifyObserverOriginSource(
  source: ObserverReadPort,
  id: string,
  head: number,
  proof: { integrityDigest: string },
  origin: Origin,
  signal: AbortSignal,
) {
  const fact = origin.data
  const committed: { throughSeq: number; digest?: string } = { throughSeq: origin.seq }
  if (
    fact.parentSourceCut !== fact.source.intentSeq ||
    fact.parentSourceCut >= origin.seq ||
    fact.parentTurnStartSeq >= fact.parentSourceCut ||
    (fact.parentStepStartSeq !== null &&
      (fact.parentStepStartSeq <= fact.parentTurnStartSeq || fact.parentStepStartSeq >= fact.parentSourceCut))
  )
    denied()
  let start = false,
    step = fact.parentStepStartSeq === null,
    intent = false,
    call = fact.source.kind === 'loop',
    physicalTurn: number | undefined
  await walkObserverSource(
    source,
    id,
    head,
    signal,
    [
      { throughSeq: fact.parentSourceCut, integrityDigest: fact.parentSourceDigest },
      { throughSeq: head, integrityDigest: proof.integrityDigest },
    ],
    (event) => {
      if (event.seq > fact.parentSourceCut) return
      if (event.lane !== fact.parentLane) return
      if (event.type === 'turn/start') physicalTurn = (event.data as { turn: number }).turn
      if (event.seq === fact.parentTurnStartSeq)
        start =
          event.type === 'turn/start' &&
          event.ts === fact.parentTurnStartedAt &&
          event.origin === 'system' &&
          event.trust === 'trusted'
      if (event.seq === fact.parentStepStartSeq)
        step =
          event.type === 'step/start' &&
          (event.data as { turn: number }).turn === fact.parentPhysicalTurn &&
          event.origin === 'system' &&
          event.trust === 'trusted'
      if (fact.source.kind === 'tool' && event.seq === fact.source.toolCallSeq)
        call = event.type === 'tool/call' && event.origin === 'model' && event.trust === 'trusted'
      if (
        event.seq !== fact.source.intentSeq ||
        event.ts !== fact.parentIntentRecordedAt ||
        physicalTurn !== fact.parentPhysicalTurn ||
        event.origin !== 'system' ||
        event.trust !== 'trusted'
      )
        return
      const data = event.data as {
        kind?: string
        effectId?: string
        argsSeq?: number
        invocationId?: string
        childId?: string
        providerId?: string
      }
      intent =
        fact.source.kind === 'tool'
          ? event.type === 'effect/intent' &&
            data.kind === 'tool' &&
            data.effectId === fact.source.effectId &&
            data.argsSeq === fact.source.toolCallSeq
          : event.type === 'x/core/loop-child-start' &&
            data.invocationId === fact.source.invocationId &&
            data.childId === undefined &&
            data.providerId === undefined
    },
    committed,
  )
  if (!start || !step || !intent || !call || !committed.digest) denied()
  return committed.digest
}

/** A candidate head selects a cut; only this original child source establishes its own birth. */
export async function verifyObserverChildBirth(
  source: ObserverReadPort,
  parentId: string,
  origin: Origin,
  childHead: number,
  signal: AbortSignal,
  expected?: { kind: 'fork' | 'spawn'; boundarySeq: number },
) {
  let own = false
  await walkObserverSource(source, origin.data.childSessionId, childHead, signal, [], (event) => {
    if (event.type !== 'session/start') return
    const data = event.data as {
      key?: string
      parent?: { key?: string; boundarySeq?: number }
      delegation?: { creationId?: string; kind?: string }
      imported?: unknown
    }
    if (data.key !== origin.data.childSessionId) return // Inherited starts confer no identity.
    if (
      own ||
      event.origin !== 'system' ||
      event.trust !== 'trusted' ||
      !validateEvent(event).ok ||
      data.imported !== undefined ||
      (expected && data.delegation?.kind !== expected.kind) ||
      (data.parent
        ? event.seq !== (data.parent.boundarySeq ?? 0) + 1 ||
          (expected && data.parent.boundarySeq !== expected.boundarySeq)
        : event.seq !== 1) ||
      data.delegation?.creationId !== origin.data.creationId ||
      !['fork', 'spawn'].includes(data.delegation.kind ?? '') ||
      (data.parent &&
        (data.parent.key !== parentId ||
          !Number.isSafeInteger(data.parent.boundarySeq) ||
          (data.parent.boundarySeq as number) >= origin.seq))
    )
      denied()
    own = true
  })
  return own
}

/** Original parent revalidation happens only after every child lease has actually closed. */
export async function revalidateObserverOriginHead(
  source: ObserverReadPort,
  id: string,
  head: number,
  integrityDigest: string,
  signal: AbortSignal,
) {
  if (!source.snapshot) denied()
  const lease: ObserverReadSnapshot = await source.snapshot(id, head, signal)
  try {
    if ((await lease.integrityAt(head, signal)) !== integrityDigest) denied()
  } finally {
    await lease.close()
  }
}

/** A bounded discovery cursor selects only a candidate; it establishes neither birth nor authority. */
export async function discoverObserverChildHead(
  source: ObserverReadPort,
  childId: string,
  signal: AbortSignal,
) {
  let cursor: string | undefined
  do {
    const page = await source.list(cursor, 64, signal)
    if (page.items.length > 64 || (page.cursor !== undefined && page.cursor === cursor)) denied()
    const found = page.items.find((item) => item.sessionId === childId)
    if (found) {
      if (!Number.isSafeInteger(found.lastSeq) || found.lastSeq < 0) denied()
      return found.lastSeq
    }
    cursor = page.cursor
    await setImmediate(undefined, { signal })
  } while (cursor !== undefined)
}
