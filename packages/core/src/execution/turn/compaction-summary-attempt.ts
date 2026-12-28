import { ticketId } from '@agnes/core-common/context-pipeline'
import { type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import type { RequestBody } from '@agnes/protocol'
import type { SessionImpl } from '../../step/session.js'
import type { SummaryFailure, SummarySegment } from './compaction-summary.js'
import { summaryTextRow } from './request-texts.js'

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
  // First: the receipt of a paid attempt is found by the row right after its intent.
  const told = summaryTextRow(s, wire, !segment.wide, effect.effectId)
  const intent = segment.paid
    ? [
        told,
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
    : [told, effect.intent]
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
