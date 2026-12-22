import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import { type BadRequestBody, badRequestMaxBytes, inspectBadRequestBody } from './errors.js'

/** Inspect the original envelope before an SDK extracts only its error member. */
export async function observeBadRequest(
  response: Response,
  model: Model<Api>,
  signal: AbortSignal,
): Promise<BadRequestBody> {
  const length = response.headers.get('content-length')
  if (signal.aborted || (length !== null && (!/^\d+$/u.test(length) || Number(length) > badRequestMaxBytes)))
    return 'conflict'
  try {
    const reader = response.clone().body?.getReader()
    if (!reader) return 'conflict'
    // A tee's cancellation can wait for the SDK to consume the other branch.
    const cancel = () => {
      void reader.cancel().catch(() => undefined)
    }
    signal.addEventListener('abort', cancel, { once: true })
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let bytes = 0
    let text = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.byteLength
        if (bytes > badRequestMaxBytes) return 'conflict'
        text += decoder.decode(value, { stream: true })
      }
      text = (text + decoder.decode()).trim()
    } finally {
      signal.removeEventListener('abort', cancel)
      cancel()
      reader.releaseLock()
    }
    const encoding = response.headers.get('content-encoding')
    if (length !== null && (!encoding || encoding === 'identity') && bytes !== Number(length))
      return 'conflict'
    if (signal.aborted || !text || /\[truncated \d+ chars\]$/u.test(text)) return 'conflict'
    if (/\bjson\b/iu.test(response.headers.get('content-type') ?? '') && !text.startsWith('{'))
      return 'conflict'
    // The SDK overflow predicate takes an assistant message. An HTTP refusal produced no tokens.
    const message: AssistantMessage = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: [],
      stopReason: 'error',
      timestamp: 0,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    }
    return inspectBadRequestBody(message, text)
  } catch {
    return 'conflict'
  }
}
