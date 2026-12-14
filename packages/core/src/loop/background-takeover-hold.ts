import { type ChildControlStore, hasDurableReservations } from '@agnes/core-child-control/child/store'
import { CoreError } from '@agnes/core-common/types'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type {
  TreeBudgetTarget,
  TreeReservationHandle,
  TreeReservationResult,
} from '../child/runtime-budget.js'
import { paidEffectsSince } from '../orchestrator/context-paid-attempt.js'
import type { SessionImpl } from '../step/session.js'

const ESCROW = 'x/core/compaction-escrow'
export type TakeoverHold = {
  trigger: number
  target: TreeBudgetTarget
  upper: number
  handle: TreeReservationHandle
  claiming?: string
  transferred: boolean
}
type Reserve = Parameters<ChildControlStore['reserve']>[0]
type Owner = Pick<TakeoverHold, 'trigger' | 'target' | 'upper'>
type Claim = { effectId: string; quoteHash: string }
type Saved = Owner & {
  incarnation: string
  admissionSeq?: number
  maxTokens?: number
  quote?: NonNullable<TreeReservationHandle['quote']>
  handle?: TreeReservationHandle
  reservation?: Omit<Reserve, 'qMicro'> & { qMicro: string }
  claim?: Claim & { intentSeq?: number }
  released?: true
}

async function latestEscrow(s: SessionImpl) {
  const [row] = await s.scan({
    type: ESCROW,
    lane: s.lane,
    fromSeq: (s.d.log.parent?.boundarySeq ?? 0) + 1,
    toSeq: s.lastSeq,
    order: 'desc',
    limit: 1,
  })
  const saved = row?.data as Saved | undefined
  if (!row || !saved || saved.incarnation !== s.d.log.contextIdentity?.incarnation) return
  const key = saved.reservation ?? saved.handle
  if (row.origin !== 'system' || row.trust !== 'trusted' || !key?.effectId.startsWith('takeover-'))
    throw new CoreError('E_RELATION', 'unbound takeover escrow')
  return { saved, key, seq: row.seq }
}

async function writeEscrow(s: SessionImpl, saved: Saved, check: () => void) {
  await s.d.log.append([s.ev(ESCROW, saved, { ignorable: true })], { commitCheck: check })
}

/** Persist the complete idempotent store operation before it can debit an ancestor. */
export async function prepareTakeoverHold(
  s: SessionImpl,
  owner: Owner,
  request: Reserve,
  maxTokens?: number,
  quote?: TreeReservationHandle['quote'],
) {
  const incarnation = s.d.log.contextIdentity?.incarnation
  if (!incarnation) throw new CoreError('E_BUDGET', 'takeover escrow requires its original session')
  const prior = await latestEscrow(s)
  if (prior && !prior.saved.released && prior.saved.trigger === owner.trigger) {
    if (
      prior.key.effectId === request.effectId &&
      prior.key.requestHash === request.requestHash &&
      !prior.saved.claim
    )
      return
    throw new CoreError('E_CAS', 'takeover escrow already belongs to this operation')
  }
  await writeEscrow(
    s,
    {
      ...owner,
      incarnation,
      admissionSeq: s.latestAdmissionSeq,
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(quote ? { quote } : {}),
      reservation: { ...request, qMicro: String(request.qMicro) },
    },
    () => {
      if (s.closingOrClosed || s.ac.signal.aborted || s.op()?.meta.triggerSeq !== owner.trigger)
        throw new CoreError('E_CAS', 'takeover escrow owner changed')
    },
  )
}

async function boundReservation(
  s: SessionImpl,
  prior: NonNullable<Awaited<ReturnType<typeof latestEscrow>>>,
  complete: boolean,
) {
  const store = s.d.log.storage
  if (!hasDurableReservations(store)) throw new CoreError('E_BUDGET', 'takeover escrow store unavailable')
  const { saved, key } = prior
  const lookup = () => store.lookupReservationByIdentity(key.rootTaskId, key.effectId, key.requestHash)
  let record = await lookup()
  if (!record && complete && saved.reservation && !saved.released) {
    const result = await store.reserve({ ...saved.reservation, qMicro: BigInt(saved.reservation.qMicro) })
    if (!result.ok) throw new CoreError('E_BUDGET', 'takeover reservation unavailable')
    record = await lookup()
  }
  if (!record && !complete && !saved.handle) return
  if (
    !record ||
    record.writerGeneration !== key.writerGeneration ||
    (saved.handle && saved.handle.permitId !== record.permitId)
  )
    throw new CoreError('E_RELATION', 'unbound takeover reservation')
  return { store, record }
}

export async function saveTakeoverHold(s: SessionImpl, hold: TakeoverHold, claim: Claim) {
  await s.locked(async () => {
    const prior = await latestEscrow(s)
    if (
      !prior ||
      prior.saved.released ||
      prior.saved.claim ||
      prior.key.effectId !== hold.handle.effectId ||
      prior.key.requestHash !== hold.handle.requestHash ||
      prior.saved.trigger !== hold.trigger ||
      (await boundReservation(s, prior, true))?.record.status !== 'held'
    )
      throw new CoreError('E_CAS', 'takeover escrow already transferred or released')
    const intent = s.state.pendingEffects.get(claim.effectId)
    if (intent?.kind !== 'compaction' || intent.lane !== s.lane)
      throw new CoreError('E_RELATION', 'takeover claim lacks its original compaction intent')
    await writeEscrow(
      s,
      { ...prior.saved, handle: hold.handle, claim: { ...claim, intentSeq: intent.intentSeq } },
      () => {
        const op = s.op()
        if (
          s.closingOrClosed ||
          s.ac.signal.aborted ||
          op?.meta.triggerSeq !== hold.trigger ||
          op.phase.kind !== 'compaction' ||
          !op.phase.effectIds?.includes(claim.effectId) ||
          s.state.pendingEffects.get(claim.effectId)?.intentSeq !== intent.intentSeq
        )
          throw new CoreError('E_CAS', 'takeover claimant changed')
      },
    )
  })
}

export async function recoverTakeoverHold(
  s: SessionImpl,
  trigger: number,
  effectId: string,
  quoteHash: string,
): Promise<
  { status: 'held'; hold: TakeoverHold } | Extract<TreeReservationResult, { status: 'terminal' }> | undefined
> {
  const prior = await latestEscrow(s)
  if (!prior || prior.saved.trigger !== trigger || prior.saved.released) return
  const { saved } = prior
  if (!saved.claim && saved.admissionSeq !== undefined && s.latestAdmissionSeq > saved.admissionSeq) return
  if (saved.claim && saved.claim.effectId !== effectId) return
  if (saved.claim && saved.claim.quoteHash !== quoteHash)
    throw new CoreError('E_BUDGET', 'takeover quote changed')
  const bound = await boundReservation(s, prior, true)
  if (!bound) throw new CoreError('E_BUDGET', 'takeover escrow unavailable')
  const { record } = bound
  if (record.status !== 'held') {
    if (!saved.claim && record.status === 'released') return
    return {
      status: 'terminal',
      durableStatus: record.status,
      permitId: record.permitId,
      effectId,
      requestHash: record.requestHash,
    }
  }
  if (
    record.owner &&
    (record.owner.sessionKey !== s.key ||
      record.owner.lane !== s.lane ||
      record.owner.incarnation !== saved.incarnation)
  )
    throw new CoreError('E_RELATION', 'takeover escrow belongs to a different owner')
  if (!record.owner) {
    const reservation = saved.reservation
    const pending = s.state.pendingEffects.get(effectId)
    if (
      !reservation ||
      reservation.owner ||
      pending?.kind !== 'compaction' ||
      pending.lane !== s.lane ||
      (saved.claim?.intentSeq !== undefined && saved.claim.intentSeq !== pending.intentSeq) ||
      String(record.qMicro) !== reservation.qMicro ||
      JSON.stringify(record.scopeIds) !== JSON.stringify(reservation.scopeIds)
    )
      throw new CoreError('E_RELATION', 'historical takeover escrow lacks its original reservation or intent')
    for await (const page of scanPages((q) => s.scan(q), {
      type: 'x/core/compaction-attempt',
      lane: s.lane,
      fromSeq: trigger,
      toSeq: s.lastSeq,
    })) {
      if (
        page.some((row) => {
          const d = row.data as { effectId: string; tree?: { permitId: string } }
          return (
            row.trust === 'trusted' &&
            row.origin === 'system' &&
            (d.effectId === effectId || d.tree?.permitId === record.permitId)
          )
        })
      )
        throw new CoreError('E_BUDGET', 'historical takeover escrow has a physical attempt')
    }
    if (
      !bound.store.bindUnusedTakeover?.(record.permitId, record.writerGeneration, {
        sessionKey: s.key,
        lane: s.lane,
        incarnation: saved.incarnation,
        writerEpoch: s.contextWriter.writerEpoch,
      })
    )
      throw new CoreError('E_BUDGET', 'historical takeover escrow unavailable')
  }
  const handle = Object.freeze({
    ...(saved.quote ? { quote: saved.quote } : {}),
    ...(saved.maxTokens === undefined ? {} : { maxTokens: saved.maxTokens }),
    ...saved.handle,
    effectId: record.effectId,
    rootTaskId: record.rootTaskId,
    writerGeneration: record.writerGeneration,
    requestHash: record.requestHash,
    permitId: record.permitId,
  }) as TreeReservationHandle
  return { status: 'held', hold: { ...saved, handle, transferred: !!saved.claim } }
}

/** A recovery settlement is durable even if this process dies before releasing its store permit. */
async function claimedButUnsent(s: SessionImpl, effectId: string, claimSeq: number, intentSeq: number) {
  if (s.state.pendingEffects.has(effectId)) return false
  for await (const page of scanPages((q) => s.scan(q), {
    lane: s.lane,
    type: 'effect/settled',
    fromSeq: claimSeq,
    toSeq: s.lastSeq,
  })) {
    if (
      page.some((r) => {
        const d = r.data as { effectId: string; outcome: string }
        return (
          r.origin === 'system' && r.trust === 'trusted' && d.effectId === effectId && d.outcome === 'error'
        )
      })
    )
      return !(await paidEffectsSince(s, intentSeq)).has(effectId)
  }
  return false
}

/** Retire ownership before releasing funds. A terminal release interrupted here is replayable. */
export async function releaseAbandonedTakeover(s: SessionImpl, expected?: TreeReservationHandle) {
  if (s.d.log.contextIdentity?.metadata.contextPipeline.summary !== 'structured-async') return
  await s.locked(async () => {
    const prior = await latestEscrow(s)
    if (!prior || (expected && expected.effectId !== prior.key.effectId)) return
    if (
      prior.saved.claim &&
      !prior.saved.released &&
      !(await claimedButUnsent(
        s,
        prior.saved.claim.effectId,
        prior.seq,
        prior.saved.claim.intentSeq ?? prior.saved.trigger,
      ))
    )
      return
    const op = s.op()
    const resumable =
      !prior.saved.claim &&
      op?.meta.triggerSeq === prior.saved.trigger &&
      op.control.status !== 'cancel_requested' &&
      (prior.saved.admissionSeq === undefined || s.latestAdmissionSeq <= prior.saved.admissionSeq)
    if (!prior.saved.released && resumable && (!expected || s.closingOrClosed)) return
    if (!prior.saved.released)
      await writeEscrow(s, { ...prior.saved, released: true }, () => {
        if (s.closingOrClosed && resumable) throw new CoreError('E_CAS', 'takeover remains resumable')
      })
    const bound = await boundReservation(s, prior, false)
    if (bound?.record.status === 'held')
      await bound.store.releaseReservation({
        permitId: bound.record.permitId,
        writerGeneration: bound.record.writerGeneration,
      })
  })
}
