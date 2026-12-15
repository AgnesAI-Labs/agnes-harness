import type { CostLedger } from '@agnes/core-ledger/reduce/shapes'
import type { InferenceEvent } from '@agnes/protocol'
import { settleTreeSpendHandle, type TreeReservationResult } from '../../child/runtime-budget.js'
import type { SessionImpl } from '../../step/session.js'
import type { SummaryFailure } from './compaction-summary.js'
import { estimateTokens } from './inference.js'

export async function recordSummaryUsage(
  s: SessionImpl,
  effect: ReturnType<SessionImpl['effects']['start']>,
  tree: TreeReservationResult,
  usage: Extract<InferenceEvent, { type: 'usage' }> | undefined,
  text: string,
  model: string,
  op: { turn: number; step: number },
  signal: AbortSignal,
  failure?: SummaryFailure,
) {
  const billing = usage?.billing
  const tokens = usage?.tokens ?? { input: 0, output: estimateTokens(text), cacheRead: 0, cacheWrite: 0 }
  const measured =
    usage?.creditSource === 'gateway' && usage.credits !== undefined ? Math.round(usage.credits * 1e6) : NaN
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
  ])
  if (tree.status === 'reserved')
    await settleTreeSpendHandle(
      s,
      tree.handle,
      credits,
      receipt.firstSeq,
      credits === undefined ? 'unknown' : (usage?.creditSource ?? 'estimated'),
      micro,
    )
  return {
    tokens,
    ...(credits !== undefined ? { credits } : {}),
    creditSource: usage?.creditSource ?? 'estimated',
    ...(billing ? { billing } : {}),
  }
}
