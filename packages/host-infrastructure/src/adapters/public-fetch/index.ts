import type { PublicFetch } from '@agnes/extension-api'
import { assertDirect, fetchUrl, LIMITS, WebFetchError } from './policy.js'
import { header, readResponse } from './read.js'
import { type PublicTransport, requestPublic } from './transport.js'

const REDIRECTS = new Set([301, 302, 303, 307, 308])

/** Transport injection is for focused tests, never a deployment/model-controlled policy bypass. */
export function createPublicFetch(
  env: NodeJS.ProcessEnv = process.env,
  transport: PublicTransport = requestPublic,
): PublicFetch {
  return async (input, options) => {
    options.signal.throwIfAborted()
    let url = fetchUrl(input)
    assertDirect(env)
    const budget = Math.min(options.timeoutMs, LIMITS.timeoutMs)
    if (!Number.isFinite(budget) || budget <= 0)
      throw new WebFetchError('Public web retrieval timed out', 'WEB_FETCH_TIMEOUT')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), budget)
    const signal = AbortSignal.any([options.signal, controller.signal])
    try {
      for (let hops = 0; ; hops++) {
        signal.throwIfAborted()
        const response = await transport(url, signal)
        try {
          signal.throwIfAborted()
          if (!REDIRECTS.has(response.statusCode)) {
            try {
              return await readResponse(response, url, signal, options.responseType)
            } catch (error) {
              if (
                !options.publicHttpsRedirects ||
                response.statusCode < 400 ||
                !(error instanceof WebFetchError) ||
                error.code !== 'WEB_UNSUPPORTED_CONTENT_TYPE'
              )
                throw error
              signal.throwIfAborted()
              return {
                url: url.href,
                statusCode: response.statusCode,
                contentType: header(response, 'content-type').slice(0, 256),
                body: { kind: 'text', content: '[Unsupported response body omitted.]' },
                truncation: { bytes: false, decoded: false },
              }
            }
          }
          if (hops >= LIMITS.hops) throw new WebFetchError('Too many redirects', 'WEB_REDIRECT_BLOCKED')
          const location = header(response, 'location')
          if (!location) throw new WebFetchError('Redirect has no Location', 'WEB_REDIRECT_BLOCKED')
          let target: URL
          try {
            target = new URL(location, url)
            if (options.publicHttpsRedirects ? target.protocol !== 'https:' : target.origin !== url.origin)
              throw new WebFetchError(
                'Public network policy refused the redirect destination',
                'WEB_BLOCKED_URL',
              )
            target = fetchUrl(target.href)
          } catch (error) {
            if (error instanceof WebFetchError && error.code === 'WEB_BLOCKED_URL') throw error
            throw new WebFetchError('Invalid redirect target', 'WEB_REDIRECT_BLOCKED')
          }
          url = target
        } finally {
          await response.close()
        }
      }
    } catch (error) {
      if (options.signal.aborted) throw options.signal.reason
      if (controller.signal.aborted)
        throw new WebFetchError('Public web retrieval timed out', 'WEB_FETCH_TIMEOUT')
      if (error instanceof WebFetchError) throw error
      throw new WebFetchError(
        'Public web retrieval failed (DNS, TLS, connection or response stream)',
        'WEB_NETWORK_ERROR',
      )
    } finally {
      clearTimeout(timer)
    }
  }
}
