import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isLoopback } from '../payload-wire.js'

const BLOCKED_ERROR_CODES = new Set(['WEB_BLOCKED_URL', 'WEB_INVALID_URL', 'WEB_PROXY_UNSUPPORTED'])

export function isBlockedDownloadError(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string' &&
    BLOCKED_ERROR_CODES.has((error as { code: string }).code)
  )
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function isPublicIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b, c] = parts as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 100 && b >= 64 && b <= 127) return false // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return false // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false // IETF / TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false // 6to4 relay
  if (a === 192 && b === 168) return false // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return false // Benchmarking
  if (a === 198 && b === 51 && c === 100) return false // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false // TEST-NET-3
  if (a >= 224) return false // Multicast + reserved + broadcast
  return true
}

function expandIpv6(ip: string): number[] | undefined {
  if (ip.includes('%')) return undefined
  const [headStr, tailStr, extra] = ip.split('::')
  if (extra !== undefined) return undefined

  const parseSide = (side: string): number[] | undefined => {
    if (!side) return []
    const out: number[] = []
    const tokens = side.split(':')
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (token === undefined) return undefined
      if (token.includes('.')) {
        if (i !== tokens.length - 1 || isIP(token) !== 4) return undefined
        const octets = token.split('.').map(Number)
        const [o0, o1, o2, o3] = octets
        if (o0 === undefined || o1 === undefined || o2 === undefined || o3 === undefined) return undefined
        out.push(((o0 << 8) | o1) >>> 0, ((o2 << 8) | o3) >>> 0)
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return undefined
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }

  const head = parseSide(headStr ?? '')
  const tail = tailStr === undefined ? [] : parseSide(tailStr)
  if (!head || !tail) return undefined
  if (tailStr === undefined) return head.length === 8 ? head : undefined
  const missing = 8 - head.length - tail.length
  if (missing < 1) return undefined
  return [...head, ...new Array<number>(missing).fill(0), ...tail]
}

/** Fail-closed pure-Node check for globally routable unicast IPv4/IPv6 literals. */
export function isPublicIpLiteral(input: string): boolean {
  const host = stripBrackets(input.trim())
  const family = isIP(host)
  if (family === 4) return isPublicIpv4(host)
  if (family !== 6) return false
  const g = expandIpv6(host)
  if (g?.length !== 8) return false
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  // IPv4-mapped IPv6 (::ffff:0:0/96) -> evaluate the embedded IPv4 address.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const ipv4 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`
    return isPublicIpv4(ipv4)
  }
  // Only allow IANA global unicast (2000::/3), excluding special-use sub-blocks.
  if ((g0 & 0xe000) !== 0x2000) return false
  if (g0 === 0x2001 && g1 === 0x0db8) return false // Documentation 2001:db8::/32
  if (g0 === 0x2001 && g1 === 0x0000) return false // Teredo 2001::/32
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return false // Benchmarking
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return false // ORCHID 2001:10::/28
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return false // ORCHIDv2 2001:20::/28
  if (g0 === 0x2002) return false // 6to4 2002::/16
  return true
}

export type ValidatedMediaDownload = Readonly<{
  url: URL
  isTrustedLocalOrigin: boolean
}>

/**
 * Validates a provider-returned media download URL against scheme, credential, and public-host
 * rules. A loopback destination is permitted only when it shares the exact origin of a loopback
 * provider base URL explicitly configured by the user.
 */
export function validateMediaDownloadUrl(
  raw: string,
  base: URL,
  opts: Readonly<{ requireHttps: boolean; allowTrustedLocal?: boolean }>,
): ValidatedMediaDownload | string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'media download URL is invalid'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return 'media download URL scheme unsupported'
  }
  if (url.username !== '' || url.password !== '') {
    return 'media download URL must not carry credentials'
  }
  const allowTrustedLocal = opts.allowTrustedLocal ?? true
  const isTrustedLocalOrigin = allowTrustedLocal && isLoopback(base.hostname) && url.origin === base.origin
  if (isTrustedLocalOrigin) return { url, isTrustedLocalOrigin: true }
  if (opts.requireHttps && url.protocol !== 'https:') {
    return 'media download URL must use https'
  }
  const host = stripBrackets(url.hostname).toLowerCase().replace(/\.+$/, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost')) {
    return 'media download URL targets a local host'
  }
  if (isIP(host) !== 0 && !isPublicIpLiteral(host)) {
    return 'media download URL targets a non-public IP address'
  }
  return { url, isTrustedLocalOrigin: false }
}

/**
 * Fallback DNS resolution check used when `@agnes/ai` runs directly on `globalThis.fetch` without
 * a host-injected pinned public-network `downloadFetch`.
 */
export async function assertPublicMediaHost(url: URL, signal: AbortSignal): Promise<void> {
  const host = stripBrackets(url.hostname)
  if (isIP(host) !== 0) {
    if (!isPublicIpLiteral(host)) {
      throw Object.assign(new Error('media download URL targets a non-public IP address'), {
        code: 'WEB_BLOCKED_URL',
      })
    }
    return
  }
  if (signal.aborted) {
    throw new Error('media download aborted during hostname resolution')
  }
  const resolved = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
    const onAbort = () => reject(new Error('media download aborted during hostname resolution'))
    signal.addEventListener('abort', onAbort, { once: true })
    lookup(host, { all: true, order: 'verbatim' })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort))
  })
  if (resolved.length === 0) {
    throw Object.assign(new Error('media download hostname resolved to no addresses'), {
      code: 'WEB_BLOCKED_URL',
    })
  }
  for (const entry of resolved) {
    if (!isPublicIpLiteral(entry.address)) {
      throw Object.assign(new Error('media download hostname resolves to a non-public IP address'), {
        code: 'WEB_BLOCKED_URL',
      })
    }
  }
}
