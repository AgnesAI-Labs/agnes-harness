import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  CHANNEL_MEDIA_FETCH_ERROR_CODES,
  ChannelMediaFetchError,
  isChannelMediaFetchError,
  type ResolvedAddress,
  type SafeFetchPublicMediaRequestInput,
  type SafeFetchPublicMediaResponse,
  safeFetchPublicMedia,
  splitChannelText,
} from '../src/channel-contract.js'

function streamOf(chunks: Uint8Array[]): SafeFetchPublicMediaResponse['body'] {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield chunk
      }
    },
  }
}

describe('channel-contract helpers', () => {
  it('re-exports splitChannelText and error helpers from @agnes/plugin-runtime/channel-contract', () => {
    expect(CHANNEL_MEDIA_FETCH_ERROR_CODES).toContain('private-address')
    expect(splitChannelText('a\n\nb', 2)).toEqual(['a\n', '\nb'])
  })

  describe('safeFetchPublicMedia', () => {
    const publicIpv4: readonly ResolvedAddress[] = [{ address: '93.184.216.34', family: 4 }]
    const publicIpv6: readonly ResolvedAddress[] = [
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]

    it('rejects malformed URLs, URL credentials, and non-HTTPS schemes without echoing URL details', async () => {
      const secretQuery = 'https://cdn.example.com/private/file.png?sig=sensitive-query-value-999'
      const invalidCases: readonly [string, string][] = [
        ['not a url', 'invalid-url'],
        ['https://user:pass@cdn.example.com/file.png', 'invalid-url'],
        ['https://user@cdn.example.com/file.png', 'invalid-url'],
        ['http://cdn.example.com/file.png?sig=sensitive-query-value-999', 'insecure-protocol'],
        ['file:///etc/passwd', 'insecure-protocol'],
        ['data:image/png;base64,AAAA', 'insecure-protocol'],
        ['ftp://cdn.example.com/file.png', 'insecure-protocol'],
      ]
      for (const [url, expectedCode] of invalidCases) {
        let caught: unknown
        try {
          await safeFetchPublicMedia(url, {
            maxBytes: 1024,
            signal: new AbortController().signal,
            resolveDns: async () => publicIpv4,
          })
        } catch (error) {
          caught = error
        }
        expect(isChannelMediaFetchError(caught), url).toBe(true)
        expect((caught as ChannelMediaFetchError).code, url).toBe(expectedCode)
        expect((caught as Error).message, url).not.toContain('cdn.example.com')
        expect((caught as Error).message, url).not.toContain('sensitive-query-value-999')
        expect((caught as Error).message, url).not.toContain('pass')
      }
      // Also verify error message on a valid URL that fails never leaks the secret query.
      let caughtDns: unknown
      try {
        await safeFetchPublicMedia(secretQuery, {
          maxBytes: 1024,
          signal: new AbortController().signal,
          headers: { Authorization: 'Custom auth-header-value-777' },
          resolveDns: async () => {
            throw new Error(`ENOTFOUND ${secretQuery}`)
          },
        })
      } catch (error) {
        caughtDns = error
      }
      expect(isChannelMediaFetchError(caughtDns)).toBe(true)
      expect((caughtDns as ChannelMediaFetchError).code).toBe('dns-failed')
      expect((caughtDns as Error).message).not.toContain('sensitive-query-value-999')
      expect((caughtDns as Error).message).not.toContain('auth-header-value-777')
      expect((caughtDns as Error).message).not.toContain('cdn.example.com')
    })

    it.each([
      '127.0.0.1',
      '127.255.255.254',
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '10.255.255.255',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '100.127.255.254',
      '192.0.0.1',
      '192.0.2.1',
      '198.18.0.1',
      '198.19.255.254',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:192.168.1.1',
      '64:ff9b::10.0.0.1',
      '2001:db8::1',
    ])('rejects non-public resolved address %s fail-closed', async (ip) => {
      const family: 4 | 6 = ip.includes(':') ? 6 : 4
      const requestCalled = { value: false }
      let caught: unknown
      try {
        await safeFetchPublicMedia('https://media.example.com/a.bin', {
          maxBytes: 1024,
          signal: new AbortController().signal,
          resolveDns: async () => [{ address: ip, family }],
          request: async () => {
            requestCalled.value = true
            throw new Error('must not be called')
          },
        })
      } catch (error) {
        caught = error
      }
      expect(requestCalled.value).toBe(false)
      expect(isChannelMediaFetchError(caught)).toBe(true)
      expect((caught as ChannelMediaFetchError).code).toBe('private-address')
    })

    it('rejects direct non-public IP literals and localhost before DNS lookup', async () => {
      let dnsCalled = false
      for (const url of [
        'https://127.0.0.1/a.png',
        'https://[::1]/a.png',
        'https://169.254.169.254/latest/meta-data/',
        'https://[::ffff:127.0.0.1]/a.png',
        'https://localhost/a.png',
        'https://sub.localhost/a.png',
      ]) {
        await expect(
          safeFetchPublicMedia(url, {
            maxBytes: 1024,
            signal: new AbortController().signal,
            resolveDns: async () => {
              dnsCalled = true
              return publicIpv4
            },
          }),
        ).rejects.toMatchObject({ code: 'private-address' })
      }
      expect(dnsCalled).toBe(false)
    })

    it('fails closed on mixed public + private DNS results and empty DNS results', async () => {
      await expect(
        safeFetchPublicMedia('https://dual.example.com/photo.jpg', {
          maxBytes: 1024,
          signal: new AbortController().signal,
          resolveDns: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: '10.0.0.5', family: 4 },
          ],
          request: async () => {
            throw new Error('must not connect')
          },
        }),
      ).rejects.toMatchObject({ code: 'private-address' })

      await expect(
        safeFetchPublicMedia('https://empty.example.com/photo.jpg', {
          maxBytes: 1024,
          signal: new AbortController().signal,
          resolveDns: async () => [],
        }),
      ).rejects.toMatchObject({ code: 'dns-failed' })
    })

    it('blocks 3xx redirects and non-2xx HTTP statuses without following or echoing headers', async () => {
      let aborted = false
      for (const statusCode of [301, 302, 303, 307, 308]) {
        aborted = false
        await expect(
          safeFetchPublicMedia('https://cdn.example.com/file.png?q=hidden-secret-param', {
            maxBytes: 1024,
            signal: new AbortController().signal,
            resolveDns: async () => publicIpv4,
            request: async () => ({
              statusCode,
              body: streamOf([]),
              abort: () => {
                aborted = true
              },
            }),
          }),
        ).rejects.toMatchObject({ code: 'redirect-blocked', status: statusCode })
        expect(aborted).toBe(true)
      }

      await expect(
        safeFetchPublicMedia('https://cdn.example.com/missing.png', {
          maxBytes: 1024,
          signal: new AbortController().signal,
          resolveDns: async () => publicIpv4,
          request: async () => ({
            statusCode: 403,
            body: streamOf([]),
          }),
        }),
      ).rejects.toMatchObject({ code: 'http-error', status: 403 })
    })

    it('enforces Content-Length and streaming maxBytes cap and aborts oversized streams immediately', async () => {
      let abortedHeader = false
      await expect(
        safeFetchPublicMedia('https://cdn.example.com/huge.bin', {
          maxBytes: 10,
          signal: new AbortController().signal,
          resolveDns: async () => publicIpv4,
          request: async () => ({
            statusCode: 200,
            contentLength: 11,
            contentType: 'application/octet-stream',
            body: streamOf([]),
            abort: () => {
              abortedHeader = true
            },
          }),
        }),
      ).rejects.toMatchObject({ code: 'too-large' })
      expect(abortedHeader).toBe(true)

      let abortedStream = false
      let chunksYielded = 0
      await expect(
        safeFetchPublicMedia('https://cdn.example.com/stream.bin', {
          maxBytes: 10,
          signal: new AbortController().signal,
          resolveDns: async () => publicIpv4,
          request: async () => ({
            statusCode: 200,
            contentType: 'image/png',
            body: {
              async *[Symbol.asyncIterator]() {
                chunksYielded++
                yield new Uint8Array(6)
                chunksYielded++
                yield new Uint8Array(6)
                chunksYielded++
                yield new Uint8Array(6)
              },
            },
            abort: () => {
              abortedStream = true
            },
          }),
        }),
      ).rejects.toMatchObject({ code: 'too-large' })
      expect(abortedStream).toBe(true)
      expect(chunksYielded).toBe(2)

      await expect(
        safeFetchPublicMedia('https://cdn.example.com/a.bin', {
          maxBytes: 0,
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(RangeError)
    })

    it('passes IP-pinned resolved addresses and returns bytes with sanitized MIME for public IPv4 and IPv6', async () => {
      const captured: SafeFetchPublicMediaRequestInput[] = []
      const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      const result = await safeFetchPublicMedia('https://cdn.example.com/pic.png?v=1', {
        maxBytes: 1024,
        signal: new AbortController().signal,
        headers: { 'X-Trace': 'ok', Host: 'spoofed.evil.invalid' },
        resolveDns: async () => [...publicIpv4, ...publicIpv6],
        request: async (input) => {
          captured.push(input)
          return {
            statusCode: 200,
            contentType: 'Image/PNG; charset=utf-8',
            body: streamOf([payload.subarray(0, 2), payload.subarray(2)]),
          }
        },
      })
      expect(captured).toHaveLength(1)
      expect(captured[0]?.addresses).toEqual([...publicIpv4, ...publicIpv6])
      expect(captured[0]?.url.hostname).toBe('cdn.example.com')
      expect(captured[0]?.headers).toEqual({ 'X-Trace': 'ok' })
      expect(result.mime).toBe('image/png')
      expect(result.bytes).toEqual(payload)

      const fallbackMime = await safeFetchPublicMedia('https://cdn.example.com/raw', {
        maxBytes: 1024,
        signal: new AbortController().signal,
        resolveDns: async () => publicIpv6,
        request: async () => ({
          statusCode: 200,
          contentType: 'not a valid mime type',
          body: streamOf([new Uint8Array([1, 2, 3])]),
        }),
      })
      expect(fallbackMime.mime).toBe('application/octet-stream')
      expect(fallbackMime.bytes).toEqual(new Uint8Array([1, 2, 3]))
    })

    it('respects AbortSignal and timeoutMs', async () => {
      const ac = new AbortController()
      ac.abort()
      await expect(
        safeFetchPublicMedia('https://cdn.example.com/file.bin', {
          maxBytes: 1024,
          signal: ac.signal,
          resolveDns: async () => publicIpv4,
        }),
      ).rejects.toMatchObject({ code: 'aborted' })

      await expect(
        safeFetchPublicMedia('https://cdn.example.com/slow.bin', {
          maxBytes: 1024,
          timeoutMs: 25,
          signal: new AbortController().signal,
          resolveDns: async () => publicIpv4,
          request: ({ signal }) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            }),
        }),
      ).rejects.toMatchObject({ code: 'timeout' })
    })

    it('rejects mid-body timeout, abort, and truncated incomplete streams instead of resolving partial bytes', async () => {
      const cleanAbortStream = (firstChunk: Uint8Array, signal: AbortSignal) => {
        let release!: () => void
        const wait = new Promise<void>((resolve) => {
          release = resolve
        })
        const abort = () => release()
        signal.addEventListener('abort', abort, { once: true })
        const body: SafeFetchPublicMediaResponse['body'] = {
          async *[Symbol.asyncIterator]() {
            yield firstChunk
            await wait
            // Simulates a Node stream whose destroy() ends iteration cleanly without throwing.
          },
        }
        return { body, abort }
      }

      // Mid-body timeout after headers + first chunk when stream ends cleanly on abort.
      await expect(
        safeFetchPublicMedia('https://cdn.example.com/stalled-timeout.bin', {
          maxBytes: 1024,
          timeoutMs: 25,
          signal: new AbortController().signal,
          resolveDns: async () => publicIpv4,
          request: async ({ signal }) => ({
            statusCode: 200,
            contentType: 'application/octet-stream',
            ...cleanAbortStream(new Uint8Array([1, 2, 3]), signal),
          }),
        }),
      ).rejects.toMatchObject({ code: 'timeout' })

      // Mid-body caller abort after first chunk must reject with 'aborted', not return partial bytes.
      const callerAbort = new AbortController()
      await expect(
        safeFetchPublicMedia('https://cdn.example.com/stalled-abort.bin', {
          maxBytes: 1024,
          timeoutMs: 5_000,
          signal: callerAbort.signal,
          resolveDns: async () => publicIpv4,
          request: async ({ signal }) => {
            setTimeout(() => callerAbort.abort(), 15)
            return {
              statusCode: 200,
              contentType: 'application/octet-stream',
              ...cleanAbortStream(new Uint8Array([4, 5, 6]), signal),
            }
          },
        }),
      ).rejects.toMatchObject({ code: 'aborted' })

      // Premature EOF on a Node IncomingMessage-like stream (complete === false) must fail closed.
      await expect(
        safeFetchPublicMedia('https://cdn.example.com/truncated.bin', {
          maxBytes: 1024,
          timeoutMs: 5_000,
          signal: new AbortController().signal,
          resolveDns: async () => publicIpv4,
          request: async () => {
            const stream = new PassThrough() as PassThrough & { complete?: boolean }
            stream.complete = false
            stream.end(new Uint8Array([7, 8]))
            return {
              statusCode: 200,
              contentType: 'application/octet-stream',
              body: stream as AsyncIterable<Uint8Array>,
            }
          },
        }),
      ).rejects.toMatchObject({ code: 'network-error' })
    })
  })
})
