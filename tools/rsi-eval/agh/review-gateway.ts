// Points the `on` arm's review calls at another OpenAI-compatible gateway than the host's default.
//
// The host offers only its listed review gateways (`REFINEMENT_ENDPOINTS` in packages/distribution) and the
// runner saves the refinement settings without an address, so every review goes to the default one,
// `https://api.llm.sg/v1`. An evaluation whose key belongs to another gateway (an internal test gateway
// that is not on the list) sends the same requests there instead: the runner embeds the host in its own
// process, and the host's model transport calls `globalThis.fetch` at request time, so a wrapper of that
// function moves exactly the requests under the default address to the given one, path and query kept.
// Nothing else is touched: the conversation goes through the usage proxy at 127.0.0.1, other hosts
// pass through as they are. The product is not changed; the host still believes it talks to its default.
import { DEFAULT_REFINEMENT_BASE_URL } from '../../../packages/distribution/src/refinement-model.js'

/** The address the host sends reviews to when the settings name none. */
export const DEFAULT_REVIEW_BASE_URL = DEFAULT_REFINEMENT_BASE_URL

const trimSlash = (url: string): string => url.replace(/\/+$/, '')

/**
 * The address a request goes to: `target` plus the rest of the path when `url` is under `from`, else
 * `url` unchanged. `from` matches on a path boundary, so `https://api.llm.sg/v10` is not under `/v1`.
 */
export function rewriteReviewUrl(url: string, from: string, target: string): string {
  const base = trimSlash(from)
  if (url !== base && !url.startsWith(`${base}/`) && !url.startsWith(`${base}?`)) return url
  return `${trimSlash(target)}${url.slice(base.length)}`
}

/** Checks the target is an http(s) address without credentials in it. */
export function checkReviewBaseUrl(target: string): string {
  let parsed: URL
  try {
    parsed = new URL(target)
  } catch {
    throw new Error(`--review-base-url must be an http(s) address, got "${target}"`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    throw new Error(`--review-base-url must be an http(s) address, got "${target}"`)
  if (parsed.username !== '' || parsed.password !== '')
    throw new Error('--review-base-url must not carry credentials; the key comes from the environment')
  return trimSlash(target)
}

/**
 * Wraps `globalThis.fetch` so requests under the default review address go to `target`; returns the
 * function that puts the original back. A `Request` input is rebuilt with its method, headers, body and
 * signal; the caller's init (the host passes its own dispatcher and signal there) is passed on.
 */
export function installReviewGateway(
  target: string,
  from: string = DEFAULT_REVIEW_BASE_URL,
  scope: { fetch: typeof globalThis.fetch } = globalThis,
): () => void {
  const original = scope.fetch
  const wrapped: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const moved = rewriteReviewUrl(url, from, target)
    if (moved === url) return original(input, init)
    if (!(input instanceof Request)) return original(moved, init)
    const body = input.method === 'GET' || input.method === 'HEAD' ? undefined : await input.arrayBuffer()
    return original(moved, {
      method: input.method,
      headers: input.headers,
      signal: input.signal,
      ...(body === undefined ? {} : { body }),
      ...init,
    })
  }
  scope.fetch = wrapped
  return () => {
    if (scope.fetch === wrapped) scope.fetch = original
  }
}
