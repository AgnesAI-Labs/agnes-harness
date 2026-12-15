import { type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import type { SessionImpl } from '../../step/session.js'
import type { SummaryFailure } from './compaction-summary.js'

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
export function thrownFailure(error: unknown): [kind: SummaryFailure, why: string] {
  const raw = (error as { code?: unknown } | null)?.code
  const code = typeof raw === 'string' && /^[A-Z0-9_]{1,32}$/.test(raw) ? raw : undefined
  return [
    code === 'E_BUDGET' ? 'budget' : classify(code, true, error instanceof Error ? error.message : undefined),
    code ? `summary provider error ${code}` : 'summary transport failed',
  ]
}

/** Writes the summary request's effect intent and adds the effect to the running compaction phase. */
export async function recordSummaryIntent(
  s: SessionImpl,
  effect: ReturnType<SessionImpl['effects']['start']>,
  op: OpStateObj,
  signal: AbortSignal,
) {
  await s.transition([effect.intent], (current) => {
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
