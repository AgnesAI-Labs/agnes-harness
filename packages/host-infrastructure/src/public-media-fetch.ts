import { Agent, request } from 'undici'
import {
  type AddressResolver,
  createPinnedLookup,
  resolvePublicAddresses,
} from './adapters/public-fetch/network.js'
import { WebFetchError } from './adapters/public-fetch/policy.js'

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export type PublicMediaFetchOptions = Readonly<{
  resolver?: AddressResolver
}>

/**
 * Fetch-compatible downloader for provider-returned media URLs (images and videos).
 * Resolves the target hostname once, rejects any non-public unicast / NAT64-private IP, and pins
 * the validated IP set onto a dedicated per-request undici `Agent` so DNS rebinding and pooled
 * connections cannot cross network boundaries. Never follows redirects automatically.
 */
export function createPublicMediaFetch(options: PublicMediaFetchOptions = {}): typeof globalThis.fetch {
  const resolver = options.resolver
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const reqObj = input instanceof Request ? input : undefined
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      throw new WebFetchError('Invalid media download URL', 'WEB_INVALID_URL')
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new WebFetchError('Only HTTP(S) media download URLs are supported', 'WEB_INVALID_URL')
    }
    if (url.username || url.password) {
      throw new WebFetchError('Credentials in media download URLs are not allowed', 'WEB_BLOCKED_URL')
    }

    const signal = init?.signal ?? reqObj?.signal ?? new AbortController().signal
    const method = init?.method ?? reqObj?.method ?? 'GET'
    const redirect = init?.redirect ?? reqObj?.redirect ?? 'manual'
    signal.throwIfAborted()

    const addresses = await resolvePublicAddresses(url.hostname, signal, resolver)
    signal.throwIfAborted()

    const reqHeaders: Record<string, string> = { 'accept-encoding': 'identity' }
    const sourceHeaders = init?.headers ?? reqObj?.headers
    if (sourceHeaders) {
      new Headers(sourceHeaders).forEach((value, key) => {
        if (key.toLowerCase() !== 'accept-encoding') reqHeaders[key] = value
      })
    }

    const dispatcher = new Agent({
      maxHeaderSize: 16 * 1024,
      autoSelectFamily: true,
      connect: { lookup: createPinnedLookup(addresses) },
    })

    try {
      const result = await request(url, {
        dispatcher,
        method,
        headers: reqHeaders,
        signal,
        headersTimeout: 30_000,
        bodyTimeout: 60_000,
      })
      result.body.on('error', () => {})

      const status = result.statusCode
      if (redirect === 'error' && REDIRECT_STATUSES.has(status)) {
        result.body.destroy()
        await dispatcher.destroy()
        throw new WebFetchError('Unexpected redirect during media download', 'WEB_BLOCKED_URL')
      }

      const headers = new Headers()
      for (const [key, value] of Object.entries(result.headers)) {
        if (value === undefined) continue
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item)
        } else {
          headers.set(key, value)
        }
      }

      if (status === 204 || status === 205 || status === 304 || REDIRECT_STATUSES.has(status)) {
        result.body.destroy()
        await dispatcher.destroy()
        return new Response(null, { status, headers })
      }

      const rawBody = result.body
      const iterator = rawBody[Symbol.asyncIterator]()
      let cleaned = false
      const cleanup = () => {
        if (cleaned) return
        cleaned = true
        signal.removeEventListener('abort', cleanup)
        rawBody.destroy()
        void dispatcher.destroy().catch(() => undefined)
      }
      rawBody.once('close', cleanup)
      signal.addEventListener('abort', cleanup, { once: true })
      if (signal.aborted) cleanup()

      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await iterator.next()
            if (next.done) {
              controller.close()
              cleanup()
              return
            }
            const chunk = next.value
            controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))
          } catch (error) {
            cleanup()
            controller.error(error)
          }
        },
        cancel() {
          cleanup()
        },
      })

      return new Response(stream, { status, headers })
    } catch (error) {
      await dispatcher.destroy().catch(() => undefined)
      throw error
    }
  }) as typeof globalThis.fetch
}
