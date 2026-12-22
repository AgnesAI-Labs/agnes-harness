export const CHANNEL_MEDIA_FETCH_ERROR_CODES = Object.freeze([
  'invalid-url',
  'insecure-protocol',
  'private-address',
  'dns-failed',
  'redirect-blocked',
  'too-large',
  'http-error',
  'timeout',
  'aborted',
  'network-error',
] as const)

export type ChannelMediaFetchErrorCode = (typeof CHANNEL_MEDIA_FETCH_ERROR_CODES)[number]

const ERROR_MESSAGES: Readonly<Record<ChannelMediaFetchErrorCode, string>> = Object.freeze({
  'invalid-url': 'Media fetch rejected: invalid URL',
  'insecure-protocol': 'Media fetch rejected: HTTPS is required',
  'private-address': 'Media fetch rejected: non-public destination address',
  'dns-failed': 'Media fetch failed: DNS resolution failed',
  'redirect-blocked': 'Media fetch rejected: redirects are not allowed',
  'too-large': 'Media fetch rejected: media exceeds byte limit',
  'http-error': 'Media fetch failed: upstream HTTP error',
  timeout: 'Media fetch failed: request timed out',
  aborted: 'Media fetch failed: request aborted',
  'network-error': 'Media fetch failed: network error',
})

/** Sanitized error thrown by `safeFetchPublicMedia`; never echoes URLs, headers, or credentials. */
export class ChannelMediaFetchError extends Error {
  readonly code: ChannelMediaFetchErrorCode
  readonly status?: number

  constructor(code: ChannelMediaFetchErrorCode, status?: number) {
    const base = ERROR_MESSAGES[code]
    const message =
      status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599
        ? `${base} (${status})`
        : base
    super(message)
    this.name = 'ChannelMediaFetchError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

export function isChannelMediaFetchError(value: unknown): value is ChannelMediaFetchError {
  return value instanceof ChannelMediaFetchError
}

export type ResolvedAddress = Readonly<{
  address: string
  family: 4 | 6
}>

export interface SafeFetchPublicMediaRequestInput {
  url: URL
  addresses: readonly ResolvedAddress[]
  headers: Record<string, string>
  signal: AbortSignal
}

export interface SafeFetchPublicMediaResponse {
  statusCode: number
  contentType?: string
  contentLength?: number
  body: AsyncIterable<Uint8Array>
  abort?: () => void
}

export interface SafeFetchPublicMediaOptions {
  maxBytes: number
  timeoutMs?: number
  signal: AbortSignal
  headers?: Record<string, string>
  resolveDns?: (hostname: string) => Promise<readonly ResolvedAddress[]>
  request?: (input: SafeFetchPublicMediaRequestInput) => Promise<SafeFetchPublicMediaResponse>
}

export interface SafeFetchPublicMediaResult {
  bytes: Uint8Array
  mime: string
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function findWhitespaceCut(text: string, offset: number, windowEnd: number): number {
  for (let index = windowEnd - 1; index > offset; index--) {
    const ch = text[index]
    if (ch === ' ' || ch === '\t') return index + 1
  }
  return -1
}

function selectCut(text: string, offset: number, windowEnd: number): number {
  if (windowEnd - offset >= 2) {
    const paragraph = text.lastIndexOf('\n\n', windowEnd - 2)
    if (paragraph >= offset) return paragraph + 2
  }

  const newline = text.lastIndexOf('\n', windowEnd - 1)
  if (newline >= offset) return newline + 1

  const space = findWhitespaceCut(text, offset, windowEnd)
  if (space > offset) return space

  let cut = windowEnd
  if (
    cut > offset &&
    cut < text.length &&
    isHighSurrogate(text.charCodeAt(cut - 1)) &&
    isLowSurrogate(text.charCodeAt(cut))
  ) {
    cut--
  }
  // Never split a surrogate pair even when maxChars === 1 and the chunk starts on an astral char.
  if (cut <= offset) {
    if (
      offset + 1 < text.length &&
      isHighSurrogate(text.charCodeAt(offset)) &&
      isLowSurrogate(text.charCodeAt(offset + 1))
    ) {
      return offset + 2
    }
    return offset + 1
  }
  return cut
}

/**
 * Split channel text into chunks bounded by `maxChars` without splitting UTF-16 surrogate pairs.
 * Prefers paragraph (`\n\n`), line (`\n`), then whitespace boundaries while preserving exact text.
 */
export function splitChannelText(text: string, maxChars: number): string[] {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new RangeError('maxChars must be a positive integer')
  }
  if (text.length === 0) return []
  if (text.length <= maxChars) return [text]

  const chunks: string[] = []
  let offset = 0
  while (offset < text.length) {
    if (text.length - offset <= maxChars) {
      chunks.push(text.slice(offset))
      break
    }
    const cut = selectCut(text, offset, offset + maxChars)
    chunks.push(text.slice(offset, cut))
    offset = cut
  }
  return chunks
}
