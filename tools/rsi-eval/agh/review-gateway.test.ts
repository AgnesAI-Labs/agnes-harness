import { describe, expect, it } from 'vitest'
import {
  checkReviewBaseUrl,
  DEFAULT_REVIEW_BASE_URL,
  installReviewGateway,
  rewriteReviewUrl,
} from './review-gateway.js'

const target = 'https://gw.example.test/v1'

describe('the review gateway', () => {
  it('moves only requests under the default review address, path and query kept', () => {
    expect(DEFAULT_REVIEW_BASE_URL).toBe('https://api.llm.sg/v1')
    expect(rewriteReviewUrl('https://api.llm.sg/v1/chat/completions', DEFAULT_REVIEW_BASE_URL, target)).toBe(
      `${target}/chat/completions`,
    )
    expect(rewriteReviewUrl('https://api.llm.sg/v1/models?x=1', DEFAULT_REVIEW_BASE_URL, `${target}/`)).toBe(
      `${target}/models?x=1`,
    )
    for (const other of [
      'https://api.llm.sg/v10/chat/completions',
      'http://127.0.0.1:4555/run/a/chat/completions',
      'https://api.llm.sg.evil.test/v1/chat/completions',
    ])
      expect(rewriteReviewUrl(other, DEFAULT_REVIEW_BASE_URL, target)).toBe(other)
  })

  it('refuses a target that is not http(s) or carries credentials', () => {
    expect(checkReviewBaseUrl(`${target}/`)).toBe(target)
    expect(() => checkReviewBaseUrl('ftp://gw.example.test')).toThrow(/http/)
    expect(() => checkReviewBaseUrl('not a url')).toThrow(/http/)
    expect(() => checkReviewBaseUrl('https://user:secret@gw.example.test/v1')).toThrow(/credentials/)
  })

  it('wraps fetch: a Request is rebuilt for the new address with its method, headers and body', async () => {
    const seen: { url: string; method: string; auth: string | null; body: string }[] = []
    const scope = {
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init)
        seen.push({
          url: request.url,
          method: request.method,
          auth: request.headers.get('authorization'),
          body: await request.text(),
        })
        return new Response('ok')
      }) as typeof globalThis.fetch,
    }
    const original = scope.fetch
    const restore = installReviewGateway(target, DEFAULT_REVIEW_BASE_URL, scope)
    await scope.fetch(
      new Request('https://api.llm.sg/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer k' },
        body: '{"a":1}',
      }),
    )
    await scope.fetch('http://127.0.0.1:1/run/x/chat/completions', { method: 'POST', body: 'b' })
    expect(seen).toEqual([
      { url: `${target}/chat/completions`, method: 'POST', auth: 'Bearer k', body: '{"a":1}' },
      { url: 'http://127.0.0.1:1/run/x/chat/completions', method: 'POST', auth: null, body: 'b' },
    ])
    restore()
    expect(scope.fetch).toBe(original)
  })
})
