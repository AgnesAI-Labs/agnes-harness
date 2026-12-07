import { isAcceptableSummaryTerminal, normalizeCallUsage } from '@agnes/core-common/context-pipeline'
import { CoreError, type Event, type Seq } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { Provider } from '@agnes/protocol'
import type { SessionImpl } from '../step/session.js'

type Options = Parameters<Provider['infer']>[1]
type Attempt = Parameters<NonNullable<Options['beforePhysicalSend']>>[0]
type Terminal = Parameters<NonNullable<Options['observeTerminal']>>[0]
export type PaidBinding = { logicalId: string; segment: number }
const BINDING = 'x/core/compaction-attempt'
const RECONCILED = 'x/core/compaction-usage'

/** A pending effect with a durable physical reservation may have crossed the transport.
 * Recovery owns no response and cannot turn an interruption into a zero-cost failure. */
export async function paidEffectsSince(s: SessionImpl, fromSeq: Seq) {
  const effects = new Set<string>()
  if (s.d.log.contextIdentity) {
    const rows = await scanAll((q) => s.scan(q), { type: BINDING, lane: s.lane, fromSeq, toSeq: s.lastSeq })
    for (const row of rows)
      if (row.origin === 'system' && row.trust === 'trusted')
        effects.add((row.data as { effectId: string }).effectId)
  }
  return effects
}

/** Reserves a physical send against its already-open, non-replayable effect.
 * A lost response continues to consume its ordinal and freezes further spending. */
export async function reservePaidAttempt(
  s: SessionImpl,
  effectId: string,
  binding: PaidBinding,
  attempt: Attempt,
  check?: () => void,
) {
  const release = await s.d.sideCallQuota?.({ ...attempt, ...binding, effectId })
  try {
    await recordAttempt(s, effectId, binding, attempt, check)
    return release
  } catch (error) {
    release?.()
    throw error
  }
}

async function recordAttempt(
  s: SessionImpl,
  effectId: string,
  binding: PaidBinding,
  attempt: Attempt,
  check?: () => void,
) {
  const moved = new Error('paid effect ledger advanced')
  for (;;) {
    check?.()
    const cut = s.lastSeq
    const rows = await scanAll((q) => s.scan(q), {
      lane: s.lane,
      toSeq: cut,
      type: [BINDING, RECONCILED, 'x/core/compaction-intent', 'x/core/side-call-intent', 'effect/intent'],
    })
    const bound = rows.some((r) => {
      if (r.trust !== 'trusted' || r.origin !== 'system') return false
      const d = r.data as {
        effectId?: string
        logicalId?: string
        segment?: number
        binding?: { effectId: string; compaction?: PaidBinding }
      }
      if (r.type === 'x/core/compaction-intent')
        return d.effectId === effectId && d.logicalId === binding.logicalId && d.segment === binding.segment
      return (
        r.type === 'x/core/side-call-intent' &&
        d.binding?.effectId === effectId &&
        d.binding.compaction?.logicalId === binding.logicalId &&
        d.binding.compaction.segment === binding.segment
      )
    })
    const prior = rows.filter(
      (row) =>
        row.type === BINDING &&
        row.origin === 'system' &&
        row.trust === 'trusted' &&
        (row.data as PaidBinding).logicalId === binding.logicalId,
    )
    const data = (row: Event) => row.data as { effectId: string; attemptId: string; ordinal: number }
    if (
      !bound ||
      !s.state.pendingEffects.has(effectId) ||
      prior.length >= 4 ||
      prior.some((row, i) => {
        const d = data(row)
        return (
          d.ordinal !== i + 1 ||
          d.attemptId === attempt.attemptId ||
          !rows.some(
            (r) =>
              r.type === RECONCILED &&
              r.trust === 'trusted' &&
              r.origin === 'system' &&
              r.seq > row.seq &&
              data(r).effectId === d.effectId &&
              data(r).attemptId === d.attemptId &&
              completeUsage(r.data),
          )
        )
      })
    )
      throw new CoreError('E_BUDGET', 'compaction attempt limit or unresolved spend')
    try {
      await s.d.log.append(
        [s.ev(BINDING, { ...binding, ...attempt, effectId, ordinal: prior.length + 1 }, { ignorable: true })],
        {
          commitCheck: () => {
            check?.()
            if (s.lastSeq !== cut) throw moved
            if (!s.state.pendingEffects.has(effectId))
              throw new CoreError('E_BUDGET', 'compaction effect closed')
          },
        },
      )
      return
    } catch (error) {
      if (error !== moved) throw error
    }
  }
}

function completeUsage(value: unknown) {
  if (!value || typeof value !== 'object') return false
  const raw = value as Record<string, unknown>
  return (
    typeof raw.provider === 'string' &&
    !!raw.provider &&
    typeof raw.account === 'string' &&
    !!raw.account &&
    [raw.inputTotal, raw.output].every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
  )
}

export class SummaryEvidence {
  private attempts: string[] = []
  private terminal: Terminal[] = []
  private releases: (() => void)[] = []
  releaseQuota() {
    for (const release of this.releases.splice(0)) release()
  }
  readonly dispatched = (attempt: Attempt, release?: void | (() => void)) => {
    if (release) this.releases.push(release)
    this.attempts.push(attempt.attemptId)
  }
  readonly observed = (evidence: Terminal) => {
    this.terminal.push(structuredClone(evidence))
  }
  private associated() {
    const last = this.terminal[0]
    return this.terminal.length === 1 && this.attempts.length === 1 && last?.attemptId === this.attempts[0]
      ? last
      : undefined
  }
  accepted(
    text: string,
    toolCall: boolean,
    deviation: boolean,
    cancelled: boolean,
    failed: boolean,
    done: readonly string[],
  ) {
    const raw = this.associated()
    if (!raw || !completeUsage(raw) || done.length !== 1 || done[0] !== 'stop') return false
    return isAcceptableSummaryTerminal({
      finishReasons: raw.finishReasons,
      text,
      toolCall,
      deviation,
      cancelled,
      failed,
      stale: false,
      attemptId: raw.attemptId,
      usage: normalizeCallUsage({
        provider: raw.provider,
        account: raw.account,
        attemptId: raw.attemptId,
        input: raw.inputTotal,
        output: raw.output,
        stage: 'generate',
        disposition: 'used',
        rawSemantics: 'provider total',
      }),
    })
  }
  reconciliation(s: SessionImpl, effectId: string) {
    const raw = this.associated()
    return raw ? [s.ev(RECONCILED, { effectId, ...raw }, { ignorable: true })] : []
  }
}
