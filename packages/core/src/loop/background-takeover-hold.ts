import { hasDurableReservations } from '@agnes/core-child-control/child/store'
import { CoreError } from '@agnes/core-common/types'
import type {
  TreeBudgetTarget,
  TreeReservationHandle,
  TreeReservationResult,
} from '../child/runtime-budget.js'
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

type Saved = Omit<TakeoverHold, 'transferred' | 'claiming'> & {
  incarnation: string
  writerEpoch: string
  claim?: { effectId: string; quoteHash: string }
}

export async function saveTakeoverHold(s: SessionImpl, hold: TakeoverHold, claim?: Saved['claim']) {
  const incarnation = s.d.log.contextIdentity?.incarnation
  if (!incarnation) throw new CoreError('E_BUDGET', 'takeover escrow requires its original session')
  const { trigger, target, upper, handle } = hold
  let moved = false
  const off = s.d.log.observeCommitted([ESCROW], (rows) => {
    if (rows.some((r) => r.lane === s.lane)) moved = true
  })
  try {
    if (claim) {
      const prior = await savedHold(s, trigger)
      if (
        prior?.saved.handle.permitId !== handle.permitId ||
        prior.saved.claim ||
        prior.record.status !== 'held'
      )
        throw new CoreError('E_CAS', 'takeover escrow already claimed')
    }
    await s.d.log.append(
      [
        s.ev(
          ESCROW,
          {
            incarnation,
            writerEpoch: s.contextWriter.writerEpoch,
            trigger,
            target,
            upper,
            handle,
            ...(claim ? { claim } : {}),
          },
          { ignorable: true },
        ),
      ],
      {
        commitCheck() {
          const op = s.op()
          if (
            moved ||
            s.closingOrClosed ||
            s.ac.signal.aborted ||
            op?.meta.triggerSeq !== trigger ||
            (claim && (op.phase.kind !== 'compaction' || !op.phase.effectIds?.includes(claim.effectId)))
          )
            throw new CoreError('E_CAS', 'takeover escrow owner changed')
        },
      },
    )
  } finally {
    off()
  }
}

async function savedHold(s: SessionImpl, fromSeq?: number) {
  if (!s.d.log.contextIdentity) return
  const [row] = await s.scan({
    type: ESCROW,
    lane: s.lane,
    fromSeq: fromSeq ?? (s.d.log.parent?.boundarySeq ?? 0) + 1,
    toSeq: s.lastSeq,
    order: 'desc',
    limit: 1,
  })
  const saved = row?.data as Saved | undefined
  if (!saved || saved.incarnation !== s.d.log.contextIdentity?.incarnation) return
  if (row?.origin !== 'system' || row.trust !== 'trusted' || !saved.handle?.effectId.startsWith('takeover-'))
    throw new CoreError('E_RELATION', 'unbound takeover escrow')
  const store = s.d.log.storage
  if (!hasDurableReservations(store)) throw new CoreError('E_BUDGET', 'takeover escrow owner unavailable')
  const record = await store.peekReservation(saved.handle.permitId)
  if (
    !record ||
    record.effectId !== saved.handle.effectId ||
    record.rootTaskId !== saved.handle.rootTaskId ||
    record.requestHash !== saved.handle.requestHash ||
    record.writerGeneration !== saved.handle.writerGeneration
  )
    throw new CoreError('E_RELATION', 'takeover escrow no longer binds its tree reservation')
  return { store, saved, record }
}

/** Reopen can recover the money on the original permit, never its candidate or send authority. */
export async function recoverTakeoverHold(
  s: SessionImpl,
  trigger: number,
  effectId: string,
  quoteHash: string,
): Promise<
  { status: 'held'; hold: TakeoverHold } | Extract<TreeReservationResult, { status: 'terminal' }> | undefined
> {
  const prior = await savedHold(s, trigger)
  if (!prior || prior.saved.trigger !== trigger) return
  const { saved, record } = prior
  if (saved.claim && saved.claim.effectId !== effectId) return
  if (saved.claim && saved.claim.quoteHash !== quoteHash)
    throw new CoreError('E_BUDGET', 'takeover claim quote changed')
  if (record.status !== 'held') {
    if (!saved.claim && record.status === 'released') return
    return {
      status: 'terminal' as const,
      durableStatus: record.status,
      permitId: record.permitId,
      effectId,
      requestHash: record.requestHash,
    }
  }
  return {
    status: 'held' as const,
    hold: { ...saved, handle: Object.freeze({ ...saved.handle }), transferred: !!saved.claim },
  }
}

/** An unused hold left by a dead writer belongs to its original tree until released. */
export async function releaseAbandonedTakeover(s: SessionImpl) {
  const prior = await savedHold(s)
  if (!prior || prior.saved.claim || prior.record.status !== 'held') return
  const { record, store } = prior
  if (
    prior.saved.trigger === s.op()?.meta.triggerSeq &&
    prior.saved.writerEpoch === s.contextWriter.writerEpoch &&
    !s.closingOrClosed
  )
    return
  await store.releaseReservation({ permitId: record.permitId, writerGeneration: record.writerGeneration })
}
