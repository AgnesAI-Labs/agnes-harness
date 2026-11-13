import type { EventEnvelope, ObserverGrant } from '@agnes/protocol'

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
        binding = {
          eligible:
            trusted &&
            event.seq > grant.grantCut &&
            streamId === grant.streamId &&
            digest === grant.rulesDigest &&
            rulesEventSeq === grant.rulesEventSeq,
          firstStartSeq: event.seq,
          ...(digest ? { rulesDigest: digest } : {}),
          ...(rulesEventSeq === undefined ? {} : { rulesEventSeq }),
        }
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
