import { type EventEnvelope, jcs, type ObserverGrant } from '@agnes/protocol'

/** Admission uses only a backend-verified committed prefix and a writer-issued grant.
 * Resumes/settlements never replace the first physical start or its bound projection rules. */
export function observerTurnAdmission(
  events: Iterable<Readonly<EventEnvelope>>,
  grant: Readonly<ObserverGrant>,
  lane: string,
  turn: number,
): { eligible: boolean; firstStartSeq?: number; rulesDigest?: string; rulesEventSeq?: number } {
  const rules = new Map<string, number>()
  const physical = new Map<
    number,
    { eligible: boolean; firstStartSeq?: number; rulesDigest?: string; rulesEventSeq?: number }
  >()
  let digest: string | undefined,
    streamId: string | undefined,
    lastSeq = 0
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq !== lastSeq + 1)
      throw new Error('observerSourceOrderInvalid')
    lastSeq = event.seq
    const trusted = event.origin === 'system' && event.trust === 'trusted'
    const data = event.data as Record<string, unknown>
    // Imported starts still make later resumes historical; they can never authorize a turn.
    if (event.type === 'turn/start' && event.lane === lane) {
      const number = data.turn
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 || physical.has(number))
        throw new Error('observerPhysicalTurnConflict')
      let binding: { eligible: boolean; firstStartSeq?: number; rulesDigest?: string; rulesEventSeq?: number }
      if (data.trigger === 'approval-resume') {
        const parent = (data.continues as { turn?: unknown } | undefined)?.turn
        const original = typeof parent === 'number' ? physical.get(parent) : undefined
        if (!original) throw new Error('observerLogicalTurnRequired')
        binding = { ...original, eligible: trusted && original.eligible }
      } else {
        const rulesEventSeq = digest ? rules.get(digest) : undefined
        binding = originalStart(event, grant, streamId, digest, rulesEventSeq)
      }
      physical.set(number, binding)
      if (number === turn) return binding
    }
    if (!trusted) continue
    if (event.type === 'x/observer/rules' && event.lane === 'main' && typeof data.rulesDigest === 'string') {
      rules.set(data.rulesDigest, event.seq)
    }
    if (event.type === 'x/observer/identity' && event.lane === 'main') {
      digest = String(data.rulesDigest)
      streamId = String(data.streamId)
    }
    if (event.type === 'x/observer/rules-boundary' && event.lane === 'main') {
      if (data.effectiveAfterSeq !== event.seq - 1) throw new Error('observerRulesBoundaryInvalid')
      digest = String(data.rulesDigest)
    }
  }
  return { eligible: false }
}

type Admission = ReturnType<typeof observerTurnAdmission>
function originalStart(
  event: Readonly<EventEnvelope>,
  grant: Readonly<ObserverGrant>,
  streamId: string | undefined,
  digest: string | undefined,
  rulesEventSeq: number | undefined,
): Admission {
  return {
    eligible:
      event.origin === 'system' &&
      event.trust === 'trusted' &&
      event.seq > grant.grantCut &&
      streamId === grant.streamId &&
      digest === grant.rulesDigest &&
      rulesEventSeq === grant.rulesEventSeq,
    firstStartSeq: event.seq,
    ...(digest ? { rulesDigest: digest } : {}),
    ...(rulesEventSeq === undefined ? {} : { rulesEventSeq }),
  }
}

/** Bounded TARGET-original mode, only for a Core original cut bound to the SAME verified source.
 * The caller fetches the exact original row first, closes that lease, then streams this fixed head.
 * Other physical turns cannot confer authority here; only the exact non-resume original can match.
 */
export function createOriginalObserverTurnAdmission(
  grant: Readonly<ObserverGrant>,
  lane: string,
  original: Readonly<EventEnvelope>,
  throughSeq: number,
) {
  const expected = jcs(original),
    physical = (original.data as { turn?: unknown }).turn
  if (
    !Number.isSafeInteger(original.seq) ||
    original.seq < 1 ||
    !Number.isSafeInteger(throughSeq) ||
    throughSeq < original.seq ||
    !Number.isSafeInteger(physical) ||
    (physical as number) < 1
  )
    throw Error('observerPhysicalTurnConflict')
  let lastSeq = 0,
    rulesEventSeq: number | undefined,
    digest: string | undefined,
    streamId: string | undefined
  let result: Admission = { eligible: false }
  return {
    fold(events: Iterable<Readonly<EventEnvelope>>) {
      for (const event of events) {
        if (!Number.isSafeInteger(event.seq) || event.seq !== lastSeq + 1 || event.seq > throughSeq)
          throw Error('observerSourceOrderInvalid')
        lastSeq = event.seq
        const data = event.data as Record<string, unknown>
        if (event.type === 'turn/start' && event.lane === lane && data.turn === physical) {
          if (event.seq !== original.seq || jcs(event) !== expected)
            throw Error('observerPhysicalTurnConflict')
          if (data.trigger !== 'approval-resume')
            result = originalStart(
              event,
              grant,
              streamId,
              digest,
              digest === grant.rulesDigest ? rulesEventSeq : undefined,
            )
        }
        if (event.origin !== 'system' || event.trust !== 'trusted') continue
        if (
          event.type === 'x/observer/rules' &&
          event.lane === 'main' &&
          data.rulesDigest === grant.rulesDigest
        )
          rulesEventSeq = event.seq
        if (event.type === 'x/observer/identity' && event.lane === 'main') {
          streamId = String(data.streamId)
          digest = String(data.rulesDigest)
        }
        if (event.type === 'x/observer/rules-boundary' && event.lane === 'main') {
          if (data.effectiveAfterSeq !== event.seq - 1) throw Error('observerRulesBoundaryInvalid')
          digest = String(data.rulesDigest)
        }
      }
    },
    result(): Admission {
      if (lastSeq !== throughSeq) throw Error('observerSourceOrderInvalid')
      return { ...result }
    },
  }
}
