import { type CostLedger, type EventEnvelope, type Timing, validateAgainst } from '@agnes/protocol'
import { CostLedger as CostSchema } from '@agnes/protocol/gen/session-v1'

const fields = [
  'ttftMs',
  'durationMs',
  'providerCallMs',
  'prepareMs',
  'captureMs',
  'dispatchMs',
  'firstOutputMs',
  'firstPublicTextMs',
  'outputMs',
  'finalizeMs',
] as const satisfies readonly (keyof Timing)[]

/** Project call observations without leaking ledger-only turn-gap fields or inventing zeroes. */
export function callTiming(timing: NonNullable<CostLedger['timing']>): Timing {
  return {
    ...(timing.publicText ? { publicText: timing.publicText } : {}),
    ...Object.fromEntries(
      fields.flatMap((key) => (typeof timing[key] === 'number' ? [[key, timing[key]]] : [])),
    ),
  }
}

/** Timing refinements use the existing owning cost adjustment, never generic extension payloads. */
export function costTimingRefinement(event: Readonly<EventEnvelope>, row: CostLedger): Timing | undefined {
  if (!row.adjustment || row.timing === undefined) return undefined
  if (event.origin !== 'system' || event.trust !== 'trusted' || !validateAgainst(CostSchema, row).ok)
    throw new Error('observerTimingInvalid')
  return callTiming(row.timing)
}
