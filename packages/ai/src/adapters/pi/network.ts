import type { InferenceEvent } from '@agnes/protocol'

import { streamDisconnect } from '../../retry.js'
import { finishGrace } from './stream-watchdog.js'

type Failure = { phase: 'connect' | 'body' | 'stream'; code: string; retryable: boolean }
const TRANSIENT = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EPIPE',
  'ECONNABORTED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
])
const PERMANENT = new Set([
  'ENOTFOUND',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
])

/**
 * A name that does not resolve while connecting is retried like EAI_AGAIN: resolvers drop answers for
 * a moment, and one blip used to end a whole unattended turn. The adapter's retries are bounded, so a
 * host that never resolves still ends with this same error once they are spent.
 */
function retryable(code: string, phase: Failure['phase']): boolean {
  return TRANSIENT.has(code) || (code === 'ENOTFOUND' && phase === 'connect')
}

/** Structured DNS or socket setup failures can precede any application bytes. */
export function failedBeforeConnect(error: unknown): boolean {
  for (let depth = 0; depth < 8 && error && typeof error === 'object'; depth++) {
    const { code, syscall, cause } = error as { code?: unknown; syscall?: unknown; cause?: unknown }
    if (syscall === 'getaddrinfo' && code === 'EAI_AGAIN') return true
    if (syscall === 'connect' && (code === 'ECONNREFUSED' || code === 'ENETUNREACH' || code === 'ETIMEDOUT'))
      return true
    error = cause
  }
  return false
}

/** Keep only known transport facts. Neither exception bodies nor URLs enter stored events. */
export function networkFailure(error: unknown, phase: Failure['phase']): Failure | undefined {
  let disconnected = false
  const seen = new Set<unknown>()
  const pending: unknown[] = [error]
  for (let inspected = 0; pending.length && inspected < 16; inspected++) {
    const next = pending.shift()
    if (!next || typeof next !== 'object' || seen.has(next)) continue
    seen.add(next)
    const value = next as { code?: unknown; cause?: unknown; errors?: unknown }
    if (
      value.code === 'TRANSPORT' ||
      (next instanceof Error && next.name !== 'AbortError' && streamDisconnect.test(next.message))
    )
      disconnected = true
    if (typeof value.code === 'string' && (TRANSIENT.has(value.code) || PERMANENT.has(value.code)))
      return { phase, code: value.code, retryable: retryable(value.code, phase) }
    pending.push(value.cause)
    if (Array.isArray(value.errors)) pending.push(...value.errors.slice(0, 8))
  }
  return disconnected ? { phase, code: 'TRANSPORT', retryable: true } : undefined
}
export function networkEvent(failure: Failure): Extract<InferenceEvent, { type: 'error' }> {
  return {
    type: 'error',
    reason: 'error',
    code: failure.code === 'ETIMEDOUT' || failure.code.includes('TIMEOUT') ? 'TIMEOUT' : 'TRANSPORT',
    message: `network phase=${failure.phase} code=${failure.code}`,
    retryable: failure.retryable,
  }
}

/** Observe the consumer's body reads without teeing or retaining response bytes. */
export function watchResponse(
  response: Response,
  failed: (error: unknown) => void,
  finishGraceMs?: number,
  onFinish?: (() => void) | undefined,
  onUsage?: (() => void) | undefined,
): Response {
  if (!response.body) return response
  const finish =
    finishGraceMs !== undefined && response.headers.get('content-type')?.includes('text/event-stream')
      ? finishGrace(onUsage)
      : undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let ended = false
  const reader = response.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (ended) return
        if (next.done) {
          clearTimeout(timer)
          controller.close()
          reader.releaseLock()
        } else {
          controller.enqueue(next.value)
          if (finish?.(next.value) && !timer) {
            onFinish?.()
            timer = setTimeout(() => {
              ended = true
              controller.close()
              void reader
                .cancel()
                .catch(() => {})
                .finally(() => reader.releaseLock())
            }, finishGraceMs)
          }
        }
      } catch (error) {
        if (ended) return
        clearTimeout(timer)
        // The transport also owns a body-idle deadline. After a valid terminal frame,
        // a silent peer can trip it just before the completion-grace callback.
        if (timer) {
          controller.close()
          reader.releaseLock()
          return
        }
        failed(error)
        controller.error(error)
        reader.releaseLock()
      }
    },
    async cancel(reason) {
      ended = true
      clearTimeout(timer)
      try {
        await reader.cancel(reason)
      } finally {
        reader.releaseLock()
      }
    },
  })
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

/** Whether the network ended an attempt, rather than a deadline or the caller. */
export function connectionDropped(error: unknown, signal: AbortSignal, recorded: boolean): boolean {
  return !signal.aborted && (recorded || networkFailure(error, 'stream') !== undefined)
}

/**
 * Counts the requests of one call that ended with output that was never forwarded, such as reasoning
 * still being held back, and says when there were too many. That output is discarded and may be billed
 * each time, so the bound is tighter than the transport budget. A dropped connection is a moment of the
 * network and gets more requests than a response the far end itself ended early.
 */
export function discardedOutput(): (dropped: boolean) => boolean {
  let count = 0
  return (dropped) => ++count >= (dropped ? 4 : 2)
}
