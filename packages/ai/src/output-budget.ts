import { estimateTokens } from '@agnes/extension-api'
import { estimateRequestTokens } from '@agnes/extension-api/host'
import type { RequestBody } from '@agnes/protocol'

function admittedInput(count: number | undefined, request: RequestBody): number {
  return count !== undefined && Number.isSafeInteger(count) && count > 0
    ? count
    : estimateRequestTokens(request)
}

/** Leave room for framing and the input. Small explicit output limits stay small. */
export function outputBudget(
  req: RequestBody,
  window: number,
  cap: number | undefined,
  modelMax: number,
  inputTokens?: number,
): number | undefined {
  const available = Math.max(0, Math.floor(window - admittedInput(inputTokens, req) - 64))
  if (cap !== undefined) return Math.min(cap, modelMax, available)
  return modelMax > available ? available : undefined
}

export function estimatedUsage(
  event: Extract<import('@agnes/protocol').InferenceEvent, { type: 'usage' }>,
  request: RequestBody,
  message: import('@earendil-works/pi-ai').AssistantMessage,
  inputTokens?: number,
) {
  const output = message.content
    .map((block) =>
      block.type === 'text'
        ? block.text
        : block.type === 'thinking'
          ? block.thinking
          : JSON.stringify(block.arguments),
    )
    .join('')
  return {
    ...event,
    tokens: {
      input: admittedInput(inputTokens, request),
      output: estimateTokens(output),
      cacheRead: 0,
      cacheWrite: 0,
    },
    creditSource: 'estimated' as const,
  }
}
