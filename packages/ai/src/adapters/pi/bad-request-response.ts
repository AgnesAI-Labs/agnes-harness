import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import { type BadRequestBody, badRequestMaxBytes, inspectBadRequestBody } from './errors.js'

async function readErrorBody(response: Response, signal: AbortSignal): Promise<string | undefined> {
  const length = response.headers.get('content-length')
  if (signal.aborted || (length !== null && (!/^\d+$/u.test(length) || Number(length) > badRequestMaxBytes)))
    return
  try {
    const reader = response.clone().body?.getReader()
    if (!reader) return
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
        if (bytes > badRequestMaxBytes) return
        text += decoder.decode(value, { stream: true })
      }
      text = (text + decoder.decode()).trim()
    } finally {
      signal.removeEventListener('abort', cancel)
      cancel()
      reader.releaseLock()
    }
    const encoding = response.headers.get('content-encoding')
    if (length !== null && (!encoding || encoding === 'identity') && bytes !== Number(length)) return
    if (signal.aborted || !text || /\[truncated \d+ chars\]$/u.test(text)) return
    if (/\bjson\b/iu.test(response.headers.get('content-type') ?? '') && !text.startsWith('{')) return
    return text
  } catch {
    return undefined
  }
}

const rejectedParameters = new Set([
  'unknown_parameter',
  'unsupported_parameter',
  'missing_required_parameter',
])

function provesAdmissionRefusal(text: string, status: number): boolean {
  try {
    const envelope = JSON.parse(text) as { error?: unknown } | null
    const error = envelope?.error
    if (!envelope || Object.keys(envelope).length !== 1 || !error || typeof error !== 'object') return false
    const fields = Object.keys(error)
    if (!fields.every((key) => ['type', 'code', 'param', 'message'].includes(key))) return false
    // Dropping JSON string literals leaves exactly one colon per property, including duplicates.
    if (text.replace(/"(?:[^"\\]|\\.)*"/gu, '').split(':').length !== fields.length + 2) return false
    const { type, code, param, message } = error as Record<string, unknown>
    if (typeof message !== 'string' || !message.trim()) return false
    if (status === 429)
      return type === 'rate_limit_exceeded' && (code == null || code === type) && param == null
    return (
      status === 400 &&
      type === 'invalid_request_error' &&
      typeof code === 'string' &&
      rejectedParameters.has(code) &&
      typeof param === 'string' &&
      /^[\w.[\]-]+$/u.test(param)
    )
  } catch {
    return false
  }
}

export async function observeAdmissionResponse(
  response: Response,
  model: Model<Api>,
  signal: AbortSignal,
): Promise<{ badRequest?: BadRequestBody; refusedBeforeInference: boolean }> {
  const text = await readErrorBody(response, signal)
  const refusedBeforeInference =
    !!text &&
    /\bjson\b/iu.test(response.headers.get('content-type') ?? '') &&
    provesAdmissionRefusal(text, response.status)
  if (response.status !== 400) return { refusedBeforeInference }
  if (!text) return { badRequest: 'conflict', refusedBeforeInference: false }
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
  return { badRequest: inspectBadRequestBody(message, text), refusedBeforeInference }
}

/** Inspect the original envelope before an SDK extracts only its error member. */
export async function observeBadRequest(response: Response, model: Model<Api>, signal: AbortSignal) {
  return (await observeAdmissionResponse(response, model, signal)).badRequest ?? 'conflict'
}
