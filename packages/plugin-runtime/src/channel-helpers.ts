import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import {
  ChannelMediaFetchError,
  type ResolvedAddress,
  type SafeFetchPublicMediaOptions,
  type SafeFetchPublicMediaRequestInput,
  type SafeFetchPublicMediaResponse,
  type SafeFetchPublicMediaResult,
} from '@agnes/extension-api'

const DEFAULT_TIMEOUT_MS = 15_000
const MIME_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/

function parseIpv4(address: string): readonly [number, number, number, number] | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null
    const value = Number(part)
    if (value < 0 || value > 255) return null
    octets.push(value)
  }
  const [a, b, c, d] = octets
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null
  return [a, b, c, d]
}

function isPublicIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false
  if (a === 192 && b === 88 && c === 99) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a === 198 && b === 51 && c === 100) return false
  if (a === 203 && b === 0 && c === 113) return false
  return true
}

function parseIpv6HexGroups(segment: string): number[] | null {
  if (segment === '') return []
  const parts = segment.split(':')
  const groups: number[] = []
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]
    if (part === undefined) return null
    if (index === parts.length - 1 && part.includes('.')) {
      const ipv4 = parseIpv4(part)
      if (!ipv4) return null
      groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3])
      continue
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null
    groups.push(Number.parseInt(part, 16))
  }
  return groups
}

function parseIpv6(address: string): readonly number[] | null {
  if (address.includes('%')) return null
  const halves = address.split('::')
  if (halves.length > 2) return null
  const left = parseIpv6HexGroups(halves[0] ?? '')
  if (!left) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const right = parseIpv6HexGroups(halves[1] ?? '')
  if (!right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

function isPublicIpv6(groups: readonly number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPublicIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff])
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return false
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return false
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return false
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return false
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return false
  if (g0 === 0x2001 && (g1 === 0x0db8 || g1 === 0x0000)) return false
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return false
  if (g0 === 0x2001 && ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) return false
  if (g0 === 0x2002) {
    return isPublicIpv4([(g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff])
  }
  if ((g0 & 0xfe00) === 0xfc00) return false
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return false
  if ((g0 & 0xff00) === 0xff00) return false
  return true
}

function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) {
    const octets = parseIpv4(address)
    return octets !== null && isPublicIpv4(octets)
  }
  if (family === 6) {
    const groups = parseIpv6(address)
    return groups !== null && isPublicIpv6(groups)
  }
  return false
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '')
  return normalized === 'localhost' || normalized.endsWith('.localhost')
}

function sanitizeHeaders(raw: Record<string, string> | undefined): Record<string, string> {
  const headers: Record<string, string> = {}
  if (!raw) return headers
  for (const [key, value] of Object.entries(raw)) {
    if (key.toLowerCase() === 'host') continue
    headers[key] = value
  }
  return headers
}

function sanitizeMime(contentType: string | undefined): string {
  if (typeof contentType !== 'string') return 'application/octet-stream'
  const base = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return MIME_TYPE_PATTERN.test(base) ? base : 'application/octet-stream'
}

function parseContentLength(header: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(header) ? header[0] : header
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return undefined
  const value = Number(raw.trim())
  return Number.isSafeInteger(value) ? value : undefined
}

async function defaultResolveDns(hostname: string): Promise<readonly ResolvedAddress[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true })
  return records
    .filter((entry): entry is { address: string; family: 4 | 6 } => entry.family === 4 || entry.family === 6)
    .map((entry) => ({ address: entry.address, family: entry.family }))
}

function defaultHttpsRequest(input: SafeFetchPublicMediaRequestInput): Promise<SafeFetchPublicMediaResponse> {
  const { url, addresses, headers, signal } = input
  const rawHost = stripIpv6Brackets(url.hostname)
  const ipLiteral = isIP(rawHost) !== 0
  return new Promise<SafeFetchPublicMediaResponse>((resolve, reject) => {
    if (signal.aborted) {
      reject(new ChannelMediaFetchError('aborted'))
      return
    }
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: rawHost,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers,
        agent: false,
        rejectUnauthorized: true,
        ...(ipLiteral ? {} : { servername: rawHost }),
        lookup(_hostname, lookupOptions, callback) {
          if (typeof lookupOptions === 'object' && lookupOptions !== null && lookupOptions.all) {
            callback(
              null,
              addresses.map((entry) => ({ address: entry.address, family: entry.family })),
            )
            return
          }
          const first = addresses[0]
          if (!first) {
            callback(new ChannelMediaFetchError('dns-failed'), '', 4)
            return
          }
          callback(null, first.address, first.family)
        },
      },
      (res) => {
        if (settled || signal.aborted) {
          res.destroy()
          req.destroy()
          return
        }
        res.on('error', () => {})
        const abortResponse = (reason?: Error) => {
          res.destroy(reason)
          req.destroy()
        }
        const onResponseAbort = () => abortResponse(new ChannelMediaFetchError('aborted'))
        signal.addEventListener('abort', onResponseAbort, { once: true })
        res.once('close', () => signal.removeEventListener('abort', onResponseAbort))
        const contentType =
          typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : undefined
        const contentLength = parseContentLength(res.headers['content-length'])
        finish(() =>
          resolve({
            statusCode: res.statusCode ?? 0,
            ...(contentType !== undefined ? { contentType } : {}),
            ...(contentLength !== undefined ? { contentLength } : {}),
            body: res as AsyncIterable<Uint8Array>,
            abort: () => abortResponse(),
          }),
        )
      },
    )
    const onAbort = () => {
      req.destroy()
      finish(() => reject(new ChannelMediaFetchError('aborted')))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    req.on('error', () => {
      finish(() => reject(new ChannelMediaFetchError('network-error')))
    })
    req.end()
  })
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new ChannelMediaFetchError('aborted'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new ChannelMediaFetchError('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

async function resolvePublicAddresses(
  rawHost: string,
  resolveDns: (hostname: string) => Promise<readonly ResolvedAddress[]>,
  signal: AbortSignal,
  isTimedOut: () => boolean,
): Promise<readonly ResolvedAddress[]> {
  if (rawHost.includes('%') || isLocalHostname(rawHost)) {
    throw new ChannelMediaFetchError('private-address')
  }
  const literalFamily = isIP(rawHost)
  if (literalFamily === 4 || literalFamily === 6) {
    if (!isPublicAddress(rawHost)) throw new ChannelMediaFetchError('private-address')
    return [{ address: rawHost, family: literalFamily }]
  }

  let resolved: readonly ResolvedAddress[]
  try {
    resolved = await raceWithAbort(resolveDns(rawHost), signal)
  } catch (error) {
    if (isTimedOut()) throw new ChannelMediaFetchError('timeout')
    if (signal.aborted) throw new ChannelMediaFetchError('aborted')
    if (error instanceof ChannelMediaFetchError) throw error
    throw new ChannelMediaFetchError('dns-failed')
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new ChannelMediaFetchError('dns-failed')
  }
  const normalized: ResolvedAddress[] = []
  for (const entry of resolved) {
    const address = typeof entry?.address === 'string' ? entry.address : ''
    const detected = isIP(address)
    if ((detected !== 4 && detected !== 6) || !isPublicAddress(address)) {
      throw new ChannelMediaFetchError('private-address')
    }
    normalized.push({ address, family: detected })
  }
  return normalized
}

async function readBoundedBody(
  response: SafeFetchPublicMediaResponse,
  maxBytes: number,
  signal: AbortSignal,
  isTimedOut: () => boolean,
): Promise<Uint8Array> {
  const checkAborted = (): void => {
    if (isTimedOut()) {
      response.abort?.()
      throw new ChannelMediaFetchError('timeout')
    }
    if (signal.aborted) {
      response.abort?.()
      throw new ChannelMediaFetchError('aborted')
    }
  }
  checkAborted()
  if (response.contentLength !== undefined && response.contentLength > maxBytes) {
    response.abort?.()
    throw new ChannelMediaFetchError('too-large')
  }
  const chunks: Uint8Array[] = []
  let total = 0
  const iterator = response.body[Symbol.asyncIterator]()
  let finished = false
  try {
    while (true) {
      checkAborted()
      const next = await raceWithAbort(iterator.next(), signal)
      if (next.done) {
        finished = true
        break
      }
      checkAborted()
      const rawChunk = next.value
      const chunk = rawChunk instanceof Uint8Array ? rawChunk : new Uint8Array(rawChunk as ArrayBufferLike)
      total += chunk.byteLength
      if (total > maxBytes) {
        response.abort?.()
        throw new ChannelMediaFetchError('too-large')
      }
      chunks.push(chunk)
    }
  } catch (error) {
    if (!finished) {
      response.abort?.()
      void Promise.resolve(iterator.return?.()).catch(() => {})
    }
    if (isTimedOut()) throw new ChannelMediaFetchError('timeout')
    if (signal.aborted) throw new ChannelMediaFetchError('aborted')
    if (error instanceof ChannelMediaFetchError) throw error
    throw new ChannelMediaFetchError('network-error')
  }
  checkAborted()
  if (
    (response as { complete?: unknown }).complete === false ||
    (response.body as { complete?: unknown }).complete === false
  ) {
    throw new ChannelMediaFetchError('network-error')
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

/**
 * Fetch bounded media over HTTPS with fail-closed public DNS/IP filtering, IP-pinned TLS
 * connections, disabled redirects, streaming byte caps, and sanitized error codes.
 */
export async function safeFetchPublicMedia(
  url: string,
  opts: SafeFetchPublicMediaOptions,
): Promise<SafeFetchPublicMediaResult> {
  if (!Number.isSafeInteger(opts.maxBytes) || opts.maxBytes < 1) {
    throw new RangeError('maxBytes must be a positive integer')
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
    throw new RangeError('timeoutMs must be a positive number')
  }
  if (opts.signal.aborted) throw new ChannelMediaFetchError('aborted')

  let parsed: URL
  try {
    if (typeof url !== 'string' || url.trim() === '') throw new Error('empty')
    parsed = new URL(url)
  } catch {
    throw new ChannelMediaFetchError('invalid-url')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ChannelMediaFetchError('invalid-url')
  }
  if (parsed.protocol !== 'https:') {
    throw new ChannelMediaFetchError('insecure-protocol')
  }
  const rawHost = stripIpv6Brackets(parsed.hostname)
  if (!rawHost) throw new ChannelMediaFetchError('invalid-url')

  const controller = new AbortController()
  let timedOut = false
  const onCallerAbort = () => controller.abort()
  opts.signal.addEventListener('abort', onCallerAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  timer.unref?.()

  try {
    const addresses = await resolvePublicAddresses(
      rawHost,
      opts.resolveDns ?? defaultResolveDns,
      controller.signal,
      () => timedOut,
    )
    const sendRequest = opts.request ?? defaultHttpsRequest
    let response: SafeFetchPublicMediaResponse
    try {
      response = await raceWithAbort(
        sendRequest({
          url: parsed,
          addresses,
          headers: sanitizeHeaders(opts.headers),
          signal: controller.signal,
        }),
        controller.signal,
      )
    } catch (error) {
      if (timedOut) throw new ChannelMediaFetchError('timeout')
      if (controller.signal.aborted) throw new ChannelMediaFetchError('aborted')
      if (error instanceof ChannelMediaFetchError) throw error
      throw new ChannelMediaFetchError('network-error')
    }

    const status = response.statusCode
    if (status >= 300 && status < 400) {
      response.abort?.()
      throw new ChannelMediaFetchError('redirect-blocked', status)
    }
    if (status < 200 || status >= 300) {
      response.abort?.()
      throw new ChannelMediaFetchError('http-error', status)
    }

    const bytes = await readBoundedBody(response, opts.maxBytes, controller.signal, () => timedOut)
    return { bytes, mime: sanitizeMime(response.contentType) }
  } finally {
    clearTimeout(timer)
    opts.signal.removeEventListener('abort', onCallerAbort)
  }
}
