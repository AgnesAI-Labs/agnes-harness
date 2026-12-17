import type { CostLedger } from '@agnes/core-ledger/reduce/shapes'
import type { InferenceEvent } from '@agnes/protocol'
import {
  releaseTreeReservationHandle,
  settleTreeSpendHandle,
  type TreeReservationResult,
} from '../../child/runtime-budget.js'
import { priceObserved } from '../../child/summary-pricing.js'
import { keepRawReceipt } from '../../loop/late-receipt.js'
import { SummaryEvidence } from '../../orchestrator/context-paid-attempt.js'
import type { SessionImpl } from '../../step/session.js'
import type { SummaryFailure } from './compaction-summary.js'
import { estimateTokens } from './inference.js'
import type { Issued } from './structured-compaction.js'

export function summaryEvidence(s: SessionImpl, issued: Issued | undefined, effectId: string) {
  return (
    issued &&
    new SummaryEvidence((value) => {
      keepRawReceipt(
        s,
        issued.plan.ticket,
        { effectId, attemptIds: issued.attemptIds },
        value.reconciliation(s, effectId),
      )
    })
  )
}

export async function recordSummaryUsage(
  s: SessionImpl,
  effect: ReturnType<SessionImpl['effects']['start']>,
  tree: TreeReservationResult,
  evidence: SummaryEvidence | undefined,
  usage: Extract<InferenceEvent, { type: 'usage' }> | undefined,
  text: string,
  model: string,
  op: { turn: number; step: number },
  signal: AbortSignal,
  failure?: SummaryFailure,
) {
  const raw = evidence?.associated()
  const observed =
    raw && raw.inputTotal !== null && raw.output !== null
      ? {
          ...raw,
          inputTotal: raw.inputTotal,
          output: raw.output,
          bucketSource: 'transport' as const,
        }
      : undefined
  const pricing = evidence?.attemptPricing
  const usd = pricing && observed ? priceObserved({ ...pricing, creditsPerUsd: 1 }, observed) : NaN
  const billing =
    usage?.billing?.source !== 'gateway' && Number.isSafeInteger(usd) && usd >= 0
      ? { usdMicros: usd, source: 'estimated' as const, subscription: false }
      : usage?.billing
  const tokens = observed?.buckets
    ? { ...usage?.tokens, ...observed.buckets }
    : (usage?.tokens ?? {
        input: 0,
        output: estimateTokens(text),
        cacheRead: 0,
        cacheWrite: 0,
      })
  const measured =
    usage?.creditSource === 'gateway' && usage.credits !== undefined
      ? Math.round(usage.credits * 1e6)
      : observed
        ? priceObserved(pricing, observed)
        : NaN
  const micro = Number.isSafeInteger(measured) && measured >= 0 ? measured : undefined
  const credits = micro !== undefined ? micro / 1e6 : usage?.credits
  const spend: CostLedger = {
    purpose: 'compaction',
    effectId: effect.effectId,
    model,
    tokens,
    creditSource: usage?.creditSource ?? 'estimated',
    ...(credits === undefined ? {} : { credits }),
    ...(billing ? { billing } : {}),
    ...(signal.aborted ? { interrupted: true } : {}),
  }
  const recorded = await s.d.runtime.billingRecord({
    ...spend,
    sessionKey: s.key,
    lane: s.lane,
    turn: op.turn,
    step: op.step,
  })
  if (!recorded && s.turn) s.turn.ledgerFailed = true
  const receipt = await s.append([
    s.ev('cost/ledger', spend),
    effect.settle(signal.aborted ? 'aborted' : failure ? 'error' : 'ok'),
    ...(recorded && evidence ? evidence.reconciliation(s, effect.effectId) : []),
  ])
  // Leave a managed attempt held while the raw charge is unknown. A later physical receipt uses this same cost origin.
  if (tree.status === 'reserved' && evidence && !evidence.hasAttempt)
    await releaseTreeReservationHandle(s, tree.handle)
  else if (tree.status === 'reserved' && (!evidence || micro !== undefined))
    await settleTreeSpendHandle(
      s,
      tree.handle,
      credits,
      receipt.firstSeq,
      credits === undefined ? 'unknown' : (usage?.creditSource ?? 'estimated'),
      micro,
    )
  return {
    settled: recorded && micro !== undefined,
    tokens,
    ...(credits !== undefined ? { credits } : {}),
    creditSource: usage?.creditSource ?? 'estimated',
    ...(billing ? { billing } : {}),
  }
}
