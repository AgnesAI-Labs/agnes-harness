import { ticketId } from '@agnes/core-common/context-pipeline'
import { canonicalJson } from '@agnes/core-common/request/hash'
import { type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import type { CatalogPricing, RequestBody } from '@agnes/protocol'
import { summaryQuote } from '../../child/runtime-budget-quote.js'
import type { SessionImpl } from '../../step/session.js'
import type { SummaryFailure, SummarySegment } from './compaction-summary.js'

const CONFIG_CODES = new Set([
  'AUTH',
  'NO_MODEL',
  'NO_ADAPTER',
  'FORMAT',
  'CONTRACT_MISMATCH',
  'SECRET_UNRESOLVED',
  'INVALID_BASE_URL',
  'DUPLICATE_ROUTE',
  'UNSEALED',
])

/** The class of a provider failure by its code; `retryable` decides only for codes with no class. */
export function classify(code: string | undefined, retryable: boolean, message?: string): SummaryFailure {
  if (code === 'ABORTED') return 'cancelled'
  if (code === 'QUOTA') return 'budget'
  if (code === 'FORMAT' && message === 'status=400 content_refusal') return 'permanent'
  if (code === 'OVERFLOW') return 'permanent'
  if (code !== undefined && CONFIG_CODES.has(code)) return 'config'
  return retryable ? 'retryable' : 'config'
}

/** A throw is treated as transport trouble unless it names a code that says otherwise. */
export function thrownFailure(error: unknown): [kind: SummaryFailure, why: string, disposition: string] {
  const raw = (error as { code?: unknown } | null)?.code
  const code = typeof raw === 'string' && /^[A-Z0-9_]{1,32}$/.test(raw) ? raw : undefined
  return [
    code === 'E_BUDGET' ? 'budget' : classify(code, true, error instanceof Error ? error.message : undefined),
    code ? `summary provider error ${code}` : 'summary transport failed',
    code === 'E_BUDGET'
      ? 'budget'
      : code === 'E_ENVELOPE' || code === 'E_CAS'
        ? 'dispatch-refused'
        : 'transport-error',
  ]
}

/** Writes the summary request's effect intent and adds the effect to the running compaction phase. */
export async function recordSummaryIntent(
  s: SessionImpl,
  segment: SummarySegment,
  effect: ReturnType<SessionImpl['effects']['start']>,
  wire: RequestBody,
  op: OpStateObj,
  signal: AbortSignal,
) {
  const intent = segment.paid
    ? [
        effect.intent,
        s.ev(
          'x/core/compaction-intent',
          {
            ...segment.paid,
            effectId: effect.effectId,
            ticketId: ticketId(segment.issued!.plan.ticket),
            requestHash: wire.derivedHash,
          },
          { ignorable: true },
        ),
      ]
    : [effect.intent]
  await s.transition(intent, (current) => {
    if (
      !current ||
      current.phase.kind !== 'compaction' ||
      current.control.status !== 'running' ||
      current.meta.triggerSeq !== op.meta.triggerSeq ||
      signal.aborted
    )
      throw new CoreError('E_CAS', 'summary operation changed')
    return withPhase(current, {
      ...current.phase,
      effectIds: [...(current.phase.effectIds ?? []), effect.effectId],
    })
  })
}

/**
 * The credits a ticketed summary is admitted at, and the price every physical attempt must still
 * carry. With a deployment credits rate the summary is quoted from that exact price, as before.
 * Without one it is admitted on the estimate primary inference uses, and a send stays allowed only
 * while no rate has appeared; a hard cap still needs the exact price. Undefined means refuse.
 */
export function summaryPrice(
  s: SessionImpl,
  target: { route: string; model: string },
  projected: number,
  input: number,
  output: number,
): { quote: number; sendable(attempt: { pricing?: CatalogPricing }): boolean } | undefined {
  const live = () => s.d.provider.catalogPricing?.(target.route, target.model)
  const pricing = structuredClone(live())
  if (!pricing)
    return s.turn?.hardBudgetCap === undefined
      ? { quote: projected, sendable: () => live() == null }
      : undefined
  try {
    const quote = Math.max(projected, summaryQuote(s, target, input, output, pricing))
    const frozen = canonicalJson(pricing)
    return {
      quote,
      sendable: (attempt) =>
        canonicalJson(attempt.pricing ?? null) === frozen && canonicalJson(live() ?? null) === frozen,
    }
  } catch {
    return undefined
  }
}
