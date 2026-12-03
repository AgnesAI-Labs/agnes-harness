import { conservativeSerializedTokens } from '@agnes/core-child-control/child/credits'
import { withTimeout } from '@agnes/core-effects/effects/wrap'
import { estimateRequestTokens } from '@agnes/extension-api/host'
import type { RequestBody as WireBody } from '@agnes/protocol'
import type { RequestHeaderData } from '../request/derive.js'
import type { SessionImpl } from '../step/session.js'

export { estimateTokens } from '@agnes/extension-api'

/** Financial quotes may include encoded media bytes. Use the model's context estimate for tokens. */
export function interruptedInputTokens(request: WireBody, measured?: number, quote?: number) {
  if (measured !== undefined && Number.isSafeInteger(measured) && measured > 0) return measured
  if (request.messages.some((message) => message.content.some((block) => block.type === 'image')))
    return estimateRequestTokens(request)
  return quote ?? 0
}

/** UTF-8 serialized text bound used for ordinary tree quotes. Paid hard caps require a bound provider count. */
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

export function wireImageCount(wire: WireBody): number {
  let count = 0
  for (const message of wire.messages)
    for (const block of message.content) if (block.type === 'image') count++
  return count
}

export async function fallbackImageInputTokens(
  s: SessionImpl,
  wire: WireBody,
  media: RequestHeaderData['media'],
  imageCount: number,
  estimate: number,
): Promise<number | null> {
  const fallback = s.d.imageInputTokenFallback
  if (!fallback) return null
  try {
    const bound = await withTimeout(
      Promise.resolve(fallback({ wire, ...(media ? { media } : {}), imageCount, signal: s.ac.signal })),
      5000,
      'imageInputTokenFallback',
      s.ac.signal,
    )
    return bound &&
      bound.imageCount === imageCount &&
      Number.isSafeInteger(bound.imageCount) &&
      Number.isSafeInteger(bound.tokens) &&
      bound.tokens > 0
      ? bound.tokens
      : null
  } catch (error) {
    await s.diag('budget-recount', {
      failed: true,
      estimate,
      message: `image token fallback failed: ${error instanceof Error ? error.message : String(error)}`,
    })
    return null
  }
}
