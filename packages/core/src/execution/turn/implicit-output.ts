import { conservativeSerializedTokens } from '@agnes/core-child-control/child/credits'
import type { RequestHeader, RequestBody as WireBody } from '@agnes/protocol'
import { inputBound } from '../../request/model-limits.js'
import { attemptProviderCount } from '../../step/calibrate.js'
import type { SessionImpl } from '../../step/session.js'
import { fallbackImageInputTokens, wireImageCount } from './image-input-bound.js'

// Preparation may clamp the catalogue cap before admission measures the input. Keep the
// original caller limit so the window check can distinguish it from a fitted default.
const requestedLimits = new WeakMap<object, number | undefined>()

export function rememberOutputLimit(request: object, requested: number | undefined) {
  requestedLimits.set(request, requested)
}

export function requestedOutputLimit(request: object, wire: WireBody) {
  return requestedLimits.has(request) ? requestedLimits.get(request) : wire.sampling?.maxTokens
}

/**
 * Conservative upper bound on the input tokens of the wire body that will be sent: one per serialized
 * UTF-16 unit, so a reservation made from it is never short. Not an estimate (that is
 * `estimateTokens`). Null when a field has no supported bound.
 */
export function wireInputUpperBound(wire: WireBody): number | null {
  for (const message of wire.messages) {
    for (const block of message.content) {
      if (block.type !== 'text' && block.type !== 'thinking') return null
    }
  }
  try {
    const tokens = conservativeSerializedTokens({
      system: wire.system,
      messages: wire.messages,
      tools: wire.tools,
    })
    return Number.isSafeInteger(tokens) ? tokens : null
  } catch {
    return null
  }
}

export async function fitImplicitOutput(
  s: SessionImpl,
  remint: (cap: number) => WireBody,
  window: number,
  initialInput: number,
  estimate: number,
  media: RequestHeader['media'],
  strict: boolean,
) {
  let cap = window - initialInput
  for (let pass = 1; ; pass++) {
    const wire = remint(cap)
    const count = await attemptProviderCount(s, wire, estimate)
    const images = wireImageCount(wire)
    const input =
      inputBound(s.d.provider, wire, count.kind === 'counted' ? count.count.tokens : undefined) ??
      (images
        ? await fallbackImageInputTokens(s, wire, media, images, estimate)
        : strict
          ? null
          : wireInputUpperBound(wire))
    if (input === null || input + cap <= window || input >= window || pass === 4)
      return { wire, count, input }
    cap = window - input
  }
}
