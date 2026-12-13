import { isAcceptableSummaryTerminal, normalizeCallUsage } from '@agnes/core-common/context-pipeline'
import { canonicalJson } from '@agnes/core-common/request/hash'
import { CoreError, type Event, type Seq } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { Provider } from '@agnes/protocol'
import { sessionIdentity } from '../loop/scope.js'
import type { SessionImpl } from '../step/session.js'

type Options = Parameters<Provider['infer']>[1]
type Attempt = Parameters<NonNullable<Options['beforePhysicalSend']>>[0]
type Terminal = Parameters<NonNullable<Options['observeTerminal']>>[0] & { cachedRead?: number | null }
export type PaidBinding = { logicalId: string; segment: number }
export const NOT_SENT = 'x/core/compaction-not-sent'
export function excludedAttempts(rows: readonly Event[]) {
  const proofs = new Map(
    rows
      .filter((r) => r.type === NOT_SENT && r.origin === 'system' && r.trust === 'trusted')
      .map((r) => [r.sourceEventSeqs?.[0], r]),
  )
  return new Set(
    rows
      .filter((r) => {
        if (r.type !== BINDING) return false
        const proof = proofs.get(r.seq)
        const d = r.data as { effectId: string; attemptId: string }
        const p = proof?.data as typeof d | undefined
        return proof && proof.seq > r.seq && p?.effectId === d.effectId && p?.attemptId === d.attemptId
      })
      .map((r) => r.seq),
  )
}
const BINDING = 'x/core/compaction-attempt'
const RECONCILED = 'x/core/compaction-usage'

/** A pending effect with a durable physical reservation may have crossed the transport.
 * Recovery owns no response and cannot turn an interruption into a zero-cost failure. */
export async function paidEffectsSince(s: SessionImpl, fromSeq: Seq) {
  const effects = new Set<string>()
  if (s.d.log.contextIdentity) {
    const rows = await scanAll((q) => s.scan(q), {
      type: [BINDING, NOT_SENT],
      lane: s.lane,
      fromSeq,
      toSeq: s.lastSeq,
    })
    const excluded = excludedAttempts(rows)
    for (const row of rows)
      if (
        row.type === BINDING &&
        !excluded.has(row.seq) &&
        row.origin === 'system' &&
        row.trust === 'trusted'
      )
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
  tree?: {
    effectId?: string
    permitId: string
    writerGeneration: number
    requestHash: string
    rootTaskId: string
  },
) {
  await s.catchUpSummaryReceipts?.()
  let reservedSeq: number | undefined
  let proof: Promise<void> | undefined
  const owner = sessionIdentity(s) as SessionImpl
  const request = {
    ...attempt,
    ...binding,
    effectId,
    notSent() {
      if (reservedSeq === undefined) return
      const row = owner.ev(
        NOT_SENT,
        { effectId, attemptId: attempt.attemptId },
        {
          ignorable: true,
          sourceEventSeqs: [reservedSeq],
        },
      )
      proof ??= owner.d.log.append([row]).then(() => {})
      return proof
    },
  }
  const release = await s.d.sideCallQuota?.(request)
  try {
    reservedSeq = await recordAttempt(s, effectId, binding, attempt, check, tree)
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
  tree?: {
    effectId?: string
    permitId: string
    writerGeneration: number
    requestHash: string
    rootTaskId: string
  },
) {
  const moved = new Error('paid effect ledger advanced')
  for (;;) {
    check?.()
    const cut = s.lastSeq
    const rows = await scanAll((q) => s.scan(q), {
      lane: s.lane,
      toSeq: cut,
      type: [
        BINDING,
        NOT_SENT,
        RECONCILED,
        'x/core/compaction-takeover',
        'x/core/compaction-intent',
        'x/core/side-call-intent',
        'effect/intent',
      ],
    })
    const bound = rows.find((r) => {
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
    const excluded = excludedAttempts(rows)
    const prior = rows.filter(
      (row) =>
        row.type === BINDING &&
        !excluded.has(row.seq) &&
        row.origin === 'system' &&
        row.trust === 'trusted' &&
        (row.data as PaidBinding).logicalId === binding.logicalId,
    )
    // A real overflow can supersede one background send. Its original reservation
    // remains charged. A capped tree must have funded the separate takeover permit.
    const trigger = s.op()?.meta.triggerSeq
    const phase = s.op()?.phase
    const takeover =
      phase?.kind === 'compaction' &&
      phase.reason === 'overflow' &&
      bound?.type === 'x/core/compaction-intent' &&
      rows.findLast(
        (r) =>
          r.type === 'x/core/compaction-takeover' &&
          r.origin === 'system' &&
          r.trust === 'trusted' &&
          r.seq < bound.seq &&
          (r.data as { trigger: number; reason: string }).trigger === trigger &&
          (r.data as { reason: string }).reason === 'provider-overflow',
      )
    const data = (row: Event) => row.data as { effectId: string; attemptId: string; ordinal: number }
    if (
      !bound ||
      !s.state.pendingEffects.has(effectId) ||
      prior.length >= 4 ||
      rows.some((r) => r.type === BINDING && data(r).attemptId === attempt.attemptId) ||
      prior.some((row, i) => {
        const d = data(row)
        if (d.ordinal !== i + 1 || d.attemptId === attempt.attemptId) return true
        const supersedesBackground =
          takeover && prior.length === 1 && row.seq < takeover.seq && d.effectId.startsWith('side:')
        if (supersedesBackground) {
          if (tree?.effectId?.startsWith('takeover-')) return false
          if (!tree && s.turn && s.turnBudgetCap() === null && s.preset.treeBudgetCredits === null)
            return false
        }
        return !rows.some(
          (r) =>
            r.type === RECONCILED &&
            r.trust === 'trusted' &&
            r.origin === 'system' &&
            r.seq > row.seq &&
            data(r).effectId === d.effectId &&
            data(r).attemptId === d.attemptId &&
            completeUsage(r.data),
        )
      })
    )
      throw new CoreError('E_BUDGET', 'compaction attempt limit or unresolved spend')
    try {
      const committed = await s.d.log.append(
        [
          s.ev(
            BINDING,
            {
              ...binding,
              // An unpriced deployment may report no pricing; the row stores only what was bound.
              ...(attempt.pricing === undefined ? (({ pricing: _, ...rest }) => rest)(attempt) : attempt),
              ...(tree
                ? {
                    tree: {
                      ...(tree.effectId ? { effectId: tree.effectId } : {}),
                      permitId: tree.permitId,
                      rootTaskId: tree.rootTaskId,
                      requestHash: tree.requestHash,
                      writerGeneration: tree.writerGeneration,
                    },
                  }
                : {}),
              effectId,
              ordinal: prior.length + 1,
            },
            { ignorable: true },
          ),
        ],
        {
          commitCheck: () => {
            check?.()
            if (s.lastSeq !== cut) throw moved
            if (!s.state.pendingEffects.has(effectId))
              throw new CoreError('E_BUDGET', 'compaction effect closed')
          },
        },
      )
      return committed.firstSeq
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
  constructor(private readonly onTerminal?: (value: SummaryEvidence) => void) {}
  private attempts: Attempt[] = []
  get hasAttempt() {
    return this.attempts.length > 0
  }
  private terminal: Terminal[] = []
  private releases: (() => void)[] = []
  releaseQuota() {
    for (const release of this.releases.splice(0)) release()
  }
  readonly dispatched = (attempt: Attempt, release?: void | (() => void)) => {
    if (release) this.releases.push(release)
    this.attempts.push(structuredClone(attempt))
  }
  private delivered?: Terminal
  private collect = (evidence: Terminal) => {
    const prior = this.terminal[0]
    if (this.terminal.some((raw) => canonicalJson(raw) === canonicalJson(evidence))) return
    const priorHits = prior?.cachedRead ?? prior?.buckets?.cacheRead
    const nextHits = evidence.cachedRead ?? evidence.buckets?.cacheRead
    // A finish-only frame and its cumulative usage frame describe one physical response.
    if (
      prior &&
      this.terminal.length === 1 &&
      prior.attemptId === evidence.attemptId &&
      prior.provider === evidence.provider &&
      prior.account === evidence.account &&
      (!prior.finishReasons.length ||
        !evidence.finishReasons.length ||
        canonicalJson(prior.finishReasons) === canonicalJson(evidence.finishReasons)) &&
      (prior.inputTotal === null ||
        evidence.inputTotal === null ||
        prior.inputTotal === evidence.inputTotal) &&
      (prior.output === null || evidence.output === null || prior.output === evidence.output) &&
      (priorHits == null || nextHits == null || priorHits === nextHits) &&
      (!prior.buckets ||
        !evidence.buckets ||
        canonicalJson(prior.buckets) === canonicalJson(evidence.buckets))
    ) {
      // A complete split already proves the hit count. A matching partial frame
      // must not rewrite its immutable spooled receipt.
      if (prior.buckets && prior.finishReasons.length && completeUsage(prior) && !evidence.buckets) return
      const buckets = evidence.buckets ?? prior.buckets
      const cachedRead = evidence.cachedRead ?? prior.cachedRead
      this.terminal[0] = structuredClone({
        ...evidence,
        finishReasons: evidence.finishReasons.length ? evidence.finishReasons : prior.finishReasons,
        inputTotal: evidence.inputTotal ?? prior.inputTotal,
        output: evidence.output ?? prior.output,
        ...(buckets ? { buckets } : {}),
        ...(cachedRead == null ? {} : { cachedRead }),
      })
    } else this.terminal.push(structuredClone(evidence))
    this.onTerminal?.(this)
  }
  readonly observed = Object.assign(
    (evidence: Terminal) => {
      this.delivered = structuredClone(evidence)
      this.collect(evidence)
    },
    { observeLateUsage: this.collect },
  )
  get sentHash() {
    return this.associated() && this.attempts[0]?.sentHash
  }
  get attemptPricing() {
    return this.attempts.length === 1 ? this.attempts[0]?.pricing : undefined
  }
  associated() {
    const last = this.terminal[0]
    return this.terminal.length === 1 &&
      this.attempts.length === 1 &&
      last?.attemptId === this.attempts[0]?.attemptId &&
      (!last?.buckets || last.cachedRead == null || last.cachedRead === last.buckets.cacheRead)
      ? last
      : undefined
  }
  endedAtLength() {
    const raw = this.associated()
    return (
      raw !== undefined &&
      completeUsage(raw) &&
      raw.finishReasons.length === 1 &&
      raw.finishReasons[0] === 'length'
    )
  }
  accepted(
    text: string,
    toolCall: boolean,
    deviation: boolean,
    cancelled: boolean,
    failed: boolean,
    done: readonly string[],
  ) {
    const raw = this.delivered
    if (!this.associated() || !raw || !completeUsage(raw) || done.length !== 1 || done[0] !== 'stop')
      return false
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
  get hasBuckets() {
    return this.associated()?.buckets !== undefined
  }
  reconciliation(s: SessionImpl, effectId: string) {
    const raw = this.associated()
    return raw
      ? [
          s.ev(
            RECONCILED,
            {
              effectId,
              ...raw,
              ...(raw.buckets || raw.cachedRead != null ? { bucketSource: 'transport' } : {}),
            },
            { ignorable: true },
          ),
        ]
      : []
  }
}
