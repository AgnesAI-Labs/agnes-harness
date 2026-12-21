import type { EventInput } from '@agnes/core-common/types'
import type { SessionImpl } from './session.js'

/** Trace edges refer to committed sequence numbers on the same ledger lane. */
export async function linkedTurnStart(s: SessionImpl, data: unknown): Promise<EventInput> {
  if (!s.lastTurnNumber()) return s.ev('turn/start', data)
  const [prior] = await s.scan({ type: 'turn/start', lane: s.lane, order: 'desc', limit: 1 })
  return s.ev('turn/start', data, prior ? { sourceEventSeqs: [prior.seq] } : {})
}

export function executionSource(s: SessionImpl, type: string): Partial<EventInput> {
  if (type !== 'step/start' && type !== 'turn/end' && type !== 'effect/intent' && type !== 'request/header')
    return {}
  const step =
    type === 'effect/intent' || type === 'request/header' ? s.state.openStep.get(s.lane) : undefined
  const parent = step ?? s.state.openTurn.get(s.lane)
  return parent ? { sourceEventSeqs: [parent.startSeq] } : {}
}
