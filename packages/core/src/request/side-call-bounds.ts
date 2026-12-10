import type { RequestBody } from '@agnes/protocol'
import { contextWindowFor } from '../execution/turn/gate.js'
import { fallbackImageInputTokens, wireImageCount } from '../execution/turn/image-input-bound.js'
import { attemptProviderCount } from '../step/calibrate.js'
import type { SessionImpl } from '../step/session.js'
import { fitsPrimaryBounds, inputBound, reservationInput } from './model-limits.js'

/** An unbound prepare may have only a text estimate. At admission the history-bound wire can be counted. */
export async function sideCallInputBound(
  s: SessionImpl,
  wire: RequestBody,
  estimate: number,
  counted: boolean,
  localCount: boolean,
  signal: AbortSignal,
) {
  const record = s.d.provider.models().find((r) => r.route === wire.route && r.id === wire.model)
  if (!record || !wire.sampling?.maxTokens || wire.sampling.maxTokens > record.maxTokens) return
  let input = inputBound(s.d.provider, wire, counted ? estimate : undefined)
  if (input === undefined) {
    const result = await attemptProviderCount(s, wire, estimate, signal, false)
    if (result.kind === 'counted') {
      input = inputBound(s.d.provider, wire, result.count.tokens)
      localCount = result.count.source === 'local-tokenizer'
    }
  }
  if (input === undefined && wireImageCount(wire))
    input =
      (await fallbackImageInputTokens(s, wire, undefined, wireImageCount(wire), estimate, signal)) ??
      undefined
  const window = contextWindowFor(s, wire.route, wire.model, wire.slot)
  if (input !== undefined && fitsPrimaryBounds(s.d.provider, wire, record, input, window))
    return { input, reservation: reservationInput(s.d.provider, wire, input, localCount) }
}
