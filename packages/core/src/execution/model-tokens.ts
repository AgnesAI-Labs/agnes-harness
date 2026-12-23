import { estimateRequestTokens } from '@agnes/extension-api/host'
import type { RequestBody as WireBody } from '@agnes/protocol'

export { estimateTokens } from '@agnes/extension-api'

/** Financial quotes may include encoded media bytes. Use the model's context estimate for tokens. */
export function interruptedInputTokens(request: WireBody, measured?: number, quote?: number) {
  if (measured !== undefined && Number.isSafeInteger(measured) && measured > 0) return measured
  if (request.messages.some((message) => message.content.some((block) => block.type === 'image')))
    return estimateRequestTokens(request)
  return quote ?? 0
}
