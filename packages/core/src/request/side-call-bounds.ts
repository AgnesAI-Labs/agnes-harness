import type { RequestBody } from '@agnes/protocol'
import { contextWindowFor } from '../execution/turn/gate.js'
import { attemptProviderCount } from '../step/calibrate.js'
import type { SessionImpl } from '../step/session.js'
import { fitsPrimaryBounds, inputBound } from './model-limits.js'

/** An unbound prepare may have only a text estimate. At admission the history-bound wire can be counted. */
export async function sideCallInputBound(
  s: SessionImpl,
  wire: RequestBody,
  estimate: number,
  counted: boolean,
  signal: AbortSignal,
) {
  const record = s.d.provider.models().find((r) => r.route === wire.route && r.id === wire.model)
  if (!record || !wire.sampling?.maxTokens || wire.sampling.maxTokens > record.maxTokens) return
  let input = inputBound(s.d.provider, wire, counted ? estimate : undefined)
  if (input === undefined) {
    const result = await attemptProviderCount(s, wire, estimate, signal, false)
    if (result.kind === 'counted') input = inputBound(s.d.provider, wire, result.count.tokens)
  }
  const window = contextWindowFor(s, wire.route, wire.model, wire.slot)
  if (input !== undefined && fitsPrimaryBounds(s.d.provider, wire, record, input, window)) return input
}
