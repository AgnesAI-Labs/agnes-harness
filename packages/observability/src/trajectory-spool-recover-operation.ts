import { createHash } from 'node:crypto'
import type { TrajectoryDraft, TrajectorySpoolOwner, TrajectoryStored } from './trajectory-spool-contract.js'
import type { trajectoryHeadOwner } from './trajectory-spool-head.js'
import type { openTrajectoryPayload } from './trajectory-spool-payload.js'
import type { TrajectoryTransition } from './trajectory-spool-recovery.js'
import { admission, closed, draft, qKey, same, stored, time, valueDigest } from './trajectory-spool-values.js'
import type { CheckpointedControl } from './usage-checkpoint-contract.js'
import { usageFailure } from './usage-journal.js'

function unknown(): never {
  throw usageFailure('replayWindowUnknown')
}
function original(d: TrajectoryDraft) {
  const { version: _v, kind: _k, intentId: _i, grantDigest: _g, firstPreparedAt: _t, ...value } = d
  return admission(value)
}
/** Deterministic ONE-operation effects. Source callbacks drain before publish or file cleanup. */
export async function finishTrajectoryRecovery(input: {
  transition: TrajectoryTransition
  catalog: CheckpointedControl
  heads: Awaited<ReturnType<typeof trajectoryHeadOwner>>
  files: Awaited<ReturnType<typeof openTrajectoryPayload>>
  owner: TrajectorySpoolOwner
  signal: AbortSignal
  now: number
}): Promise<void> {
  const { transition: t, catalog, heads, files, owner, signal } = input
  const h = heads.current
  if (
    !h ||
    !same(h.catalog, t.pending ? t.previous : t.next) ||
    h.generation < t.next.sequence - (t.pending ? 2 : 1)
  )
    unknown()
  time(input.now, h.maxObservedAt)
  const changes = t.changes,
    byKey = new Map(changes.map((change) => [change.key, change.value]))
  let count = h.unpreparedCount,
    intent = h.intentId,
    cleanup: TrajectoryDraft | TrajectoryStored | undefined
  const only = (keys: readonly string[]) => {
    if (keys.length !== changes.length || keys.some((key) => !byKey.has(key))) unknown()
  }
  const ref = (value: unknown, keys: string) => {
    closed(value, keys)
    return value as { intentId: string; manifestDigest: string; state?: string }
  }
  const verifyRef = (value: unknown, b: TrajectoryStored, state = false) => {
    const v = ref(value, state ? 'intentId,manifestDigest,state' : 'intentId,manifestDigest')
    if (
      v.intentId !== b.intentId ||
      v.manifestDigest !== valueDigest(b) ||
      (state && !['staged', 'prepared'].includes(v.state ?? ''))
    )
      unknown()
    return v
  }
  if (changes.every((change) => change.value === null)) {
    const m = changes.find((change) => change.key.startsWith('m|'))
    if (!m) unknown()
    const prior = t.prior.get(m.key)
    if ((prior as { kind?: string })?.kind === 'draft') {
      const d = draft(prior)
      only([`m|${d.intentId}`])
      cleanup = d
      if (t.pending) {
        if (intent !== d.intentId) unknown()
        count--
        intent = null
      } else if (intent === d.intentId) unknown()
      await owner.verifyAbandonment(d.grant, undefined, signal)
    } else {
      const b = stored(prior)
      only([`m|${b.intentId}`, `b|${b.frame0.batchId}`, qKey(b)])
      verifyRef(t.prior.get(`b|${b.frame0.batchId}`), b)
      const q = verifyRef(t.prior.get(qKey(b)), b, true)
      if (t.pending) count -= q.state === 'staged' ? 1 : 0
      cleanup = b
      try {
        await owner.verifyReceipt(b, undefined, signal)
      } catch (receipt) {
        try {
          await owner.verifyAbandonment(b.grant, undefined, signal)
        } catch (abandoned) {
          throw new AggregateError([receipt, abandoned], 'trajectoryRecoveryUnverified')
        }
      }
    }
  } else if (changes.length === 1 && changes[0]?.key.startsWith('m|')) {
    const d = draft(changes[0].value)
    only([`m|${d.intentId}`])
    if (
      !t.pending ||
      t.prior.get(changes[0].key) !== undefined ||
      intent !== d.intentId ||
      count < 1 ||
      Date.parse(d.firstPreparedAt) > h.maxObservedAt
    )
      unknown()
    time(input.now, h.maxObservedAt, d.firstPreparedAt)
    await owner.verifyStage(original(d), signal)
  } else if (changes.length === 1 && changes[0]?.key.startsWith('q|')) {
    const candidate = changes[0],
      next = ref(candidate.value, 'intentId,manifestDigest,state')
    const b = stored(t.prior.get(`m|${next.intentId}`))
    only([qKey(b)])
    const old = verifyRef(t.prior.get(qKey(b)), b, true)
    verifyRef(candidate.value, b, true)
    if (!t.pending || old.state !== 'staged' || next.state !== 'prepared') unknown()
    await owner.verifyPrepared(b, undefined, signal)
    count--
  } else {
    const candidate = changes.find((change) => change.key.startsWith('m|'))
    if (!candidate) unknown()
    const b = stored(candidate.value),
      d = draft(t.prior.get(`m|${b.intentId}`))
    only([`m|${b.intentId}`, `b|${b.frame0.batchId}`, qKey(b)])
    const q = verifyRef(byKey.get(qKey(b)), b, true)
    verifyRef(byKey.get(`b|${b.frame0.batchId}`), b)
    if (
      !t.pending ||
      q.state !== 'staged' ||
      intent !== d.intentId ||
      b.intentId !== d.intentId ||
      !same(b.grant, d.grant) ||
      b.sessionId !== d.sessionId ||
      b.policyContextDigest !== d.policyContextDigest ||
      b.retentionReason !== d.retentionReason ||
      b.frame0.firstPreparedAt !== d.firstPreparedAt ||
      b.frame0.fromSeq !== d.fromSeq ||
      b.frame0.toSeq > d.target.seq ||
      Date.parse(d.firstPreparedAt) > h.maxObservedAt ||
      t.prior.get(`b|${b.frame0.batchId}`) !== undefined ||
      t.prior.get(qKey(b)) !== undefined
    )
      unknown()
    time(input.now, h.maxObservedAt, d.firstPreparedAt)
    await owner.verifyStage(original(d), signal)
    await owner.verifyStored(b, signal)
    const summary = {
      fromSeq: b.frame0.fromSeq,
      toSeq: b.frame0.toSeq,
      sourceDigest: b.frame0.sourceDigest,
      sourceCount: b.sourceCount,
      payloadBytes: b.payloadBytes,
      payloadDigest: b.frame0.payloadDigest,
      frameCount: b.frameDigests.length,
      frameDigests: b.frameDigests,
    }
    const hash = createHash('sha256')
    for (let index = 0; index < b.frameDigests.length; index++) {
      signal.throwIfAborted()
      hash.update(await files.read(b.intentId, summary, index))
    }
    if (hash.digest('hex') !== b.frame0.payloadDigest) unknown()
    intent = null
  }
  if (count < 0) unknown()
  signal.throwIfAborted()
  if (t.pending) {
    const candidate = catalog.pending
    if (!candidate || !same(candidate.previous, t.previous) || !same(candidate.next, t.next)) unknown()
    await catalog.publish(
      candidate,
      async (next, abort) =>
        heads.write(
          { ...h, generation: h.generation + 1, catalog: next, unpreparedCount: count, intentId: intent },
          abort,
        ),
      signal,
    )
  }
  if (cleanup) {
    await files.remove(cleanup.intentId)
    await owner.releasePin(cleanup, signal)
  }
}

/** One bounded keyset startup check, never a scan in find/stage/reclaim hot operations. */
export async function verifyTrajectoryCatalog(
  catalog: CheckpointedControl,
  head: NonNullable<Awaited<ReturnType<typeof trajectoryHeadOwner>>['current']>,
  signal: AbortSignal,
): Promise<void> {
  let cursor: string | undefined,
    count = 0,
    drafts = 0
  for (;;) {
    signal.throwIfAborted()
    const next = await catalog.next<unknown>('', cursor)
    if (!next) break
    cursor = next[0]
    if (cursor.startsWith('m|')) {
      if ((next[1] as { kind?: string })?.kind === 'draft') {
        const d = draft(next[1])
        if (
          cursor !== `m|${d.intentId}` ||
          head.intentId !== d.intentId ||
          Date.parse(d.firstPreparedAt) > head.maxObservedAt
        )
          unknown()
        count++
        drafts++
      } else {
        const b = stored(next[1])
        if (cursor !== `m|${b.intentId}` || Date.parse(b.frame0.firstPreparedAt) > head.maxObservedAt)
          unknown()
        const q = await catalog.get(qKey(b)),
          r = await catalog.get(`b|${b.frame0.batchId}`)
        closed(q, 'intentId,manifestDigest,state')
        closed(r, 'intentId,manifestDigest')
        if (
          !same(r, { intentId: b.intentId, manifestDigest: valueDigest(b) }) ||
          !same(q, {
            ...(r as { intentId: string; manifestDigest: string }),
            state: (q as { state: string }).state,
          }) ||
          !['staged', 'prepared'].includes((q as { state: string }).state)
        )
          unknown()
      }
    } else if (cursor.startsWith('q|') || cursor.startsWith('b|')) {
      closed(next[1], cursor.startsWith('q|') ? 'intentId,manifestDigest,state' : 'intentId,manifestDigest')
      const r = next[1] as { intentId: string; manifestDigest: string; state?: string },
        b = stored(await catalog.get(`m|${r.intentId}`))
      if (
        r.manifestDigest !== valueDigest(b) ||
        (cursor.startsWith('q|') ? cursor !== qKey(b) : cursor !== `b|${b.frame0.batchId}`)
      )
        unknown()
      if (cursor.startsWith('q|')) {
        if (!['staged', 'prepared'].includes(r.state ?? '')) unknown()
        if (r.state === 'staged') count++
      }
    } else unknown()
  }
  if (drafts > 1 || drafts !== (head.intentId ? 1 : 0) || count !== head.unpreparedCount) unknown()
}
