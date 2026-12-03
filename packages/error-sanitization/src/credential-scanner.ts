import { quotedValueEnd } from './reference-bindings.js'
import { VENDOR_CREDENTIALS, VENDOR_SHAPE } from './secret-shapes.js'

// Anchored branches require an exact key match, `token$` / `credentials?$` a key suffix
// (`NPM_TOKEN`, `githubToken`, `awsCredentials`); the rest match anywhere in the key name. Kept
// narrow (vs. a bare `token`/`key` substring) so `maxTokens`, `tokenizer`, `sessionKey`,
// `credentialRef` and similar counts/refs survive structural redaction untouched; a non-string
// under a matching key (e.g. an integer `firstToken`) is kept by redactSecretField.
export const SECRET_KEY =
  /^(authorization|proxy-authorization|bearer|cookie|set-cookie)$|token$|credentials?$|api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret/i

const NAMES =
  'api[_-]?key|token|secret|password|passwd|pwd|passphrase|credentials?|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?(?:access[_-]?)?key|cookie|[_-]key'
// Up to 40 identifier characters may precede a name (`DB_PASSWORD`, `STRIPE_SECRET_KEY`,
// `githubToken`, `AGNES_KEY`). The name must still sit right before the `:`/`=`, so
// `passwordless=`, `tokenizer:`, `cookieConsent:` or `hotkey:` never match. `\b` alone cannot do
// this: `_` is a word character, so there is no boundary inside `DB_PASSWORD`.
const PREFIX = '[A-Za-z0-9_-]{0,40}'
export const JSON_TEXT_SECRET_KEY = new RegExp(`^${PREFIX}(?:${NAMES})$`, 'i')

const EXTRA = [
  {
    pattern: String.raw`(?<=\bAuthorization\s{0,16}:\s{0,16}(?:Bearer|Basic)\s{1,16})[^\s"'<>]+`,
    flags: 'i',
  },
  { pattern: String.raw`\bxox[baprs]-[A-Za-z0-9-]{12,}` },
  { pattern: String.raw`\bAIza[0-9A-Za-z_-]{20,}` },
  // A (Set-)Cookie header's whole `;`-joined value, not just the first pair the next rule stops at.
  { pattern: String.raw`(?<=\bcookie\s{0,16}:\s{0,16})[^\s"'<>][^\r\n"'<>]*`, flags: 'i' },
  { pattern: String.raw`(?<=\b${PREFIX}(?:${NAMES})\s{0,16}[:=]\s{0,16}["']?)[^"'\s,;}]+`, flags: 'i' },
  { pattern: String.raw`(?<="${PREFIX}(?:${NAMES})"\s{0,16}:\s{0,16}")(?:\\.|[^"\\])+`, flags: 'i' },
]

const CONTROLS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex lint/suspicious/noMisleadingCharacterClass: Strip individual display controls and complete ANSI escapes before scanning.
  /\x1b\[[0-?]*[ -/]*[@-~]|[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]|[\u{1D173}-\u{1D17A}]|[\u{E0000}-\u{E0FFF}]/gu
// Replace matched spans in rendered text while retaining each block's unrelated text and metadata.
function replaceAcrossChunks(chunks: string[], pattern: RegExp, replacement: string): string[] {
  const matches = chunks.join('').matchAll(pattern)
  let match = matches.next().value
  if (!match) return chunks
  let offset = 0
  return chunks.map((chunk) => {
    const start = offset
    offset += chunk.length
    let cursor = 0,
      result = ''
    while (match && match.index < offset) {
      if (match.index >= start) result += chunk.slice(cursor, match.index - start) + replacement
      cursor = Math.min(offset, match.index + match[0].length) - start
      if (match.index + match[0].length > offset) break
      match = matches.next().value
    }
    return result + chunk.slice(cursor)
  })
}

const vendorTokens = new RegExp(VENDOR_SHAPE.source, 'g')
function isTextBlock(value: unknown): value is { type: 'text'; text: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'text' &&
    'text' in value &&
    typeof value.text === 'string'
  )
}

export function redactVendorTextBlocks(values: unknown[], mask: string): unknown[] {
  const blocks = values.filter(isTextBlock)
  if (blocks.length < 2) return values
  const chunks = replaceAcrossChunks(
    blocks.map((block) => block.text),
    CONTROLS,
    '',
  )
  const safe = replaceAcrossChunks(chunks, vendorTokens, mask)
  if (safe === chunks) return values
  let index = 0
  return values.map((value) => (isTextBlock(value) ? { ...value, text: safe[index++] } : value))
}

type Range = { start: number; end: number; kind: string }
const patterns: ReadonlyArray<readonly [string, RegExp]> = [
  ...VENDOR_CREDENTIALS,
  ['secret', /\bBearer\s+([^\s"',;<>]+)/gi],
]

// A log window can start inside a PEM block. Recover its complete base64 lines before an orphan footer.
const PEM_MARKER =
  /(?:-{1,5}|\b)(BEGIN|END) ((?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED|ED25519) )?PRIVATE KEY)-{0,5}|-----(BEGIN|END) ((?:[A-Z0-9-]{1,24} ){1,3}PRIVATE KEY)-----/g

function* privateKeyRanges(text: string) {
  const labels: string[] = []
  let start = 0
  let lastEnd = 0
  for (const match of text.matchAll(PEM_MARKER)) {
    const kind = match[1] ?? match[3]
    const label = (match[2] ?? match[4])!
    if (kind === 'BEGIN') {
      if (!labels.length) start = match.index
      labels.push(label)
      continue
    }
    if (labels.length) {
      if (label !== labels.at(-1)) continue
      labels.pop()
      if (labels.length) continue
      const end = match.index + match[0].length
      yield { start, end }
      lastEnd = end
      continue
    }
    let from = match.index
    while (from > lastEnd && text[from - 1] === '\n') {
      const previous = from <= 1 ? 0 : text.lastIndexOf('\n', from - 2) + 1
      if (previous < lastEnd || !/^[A-Za-z0-9+/=_-]+\r?$/.test(text.slice(previous, from - 1))) break
      from = previous
    }
    const end = match.index + match[0].length
    yield { start: from, end }
    lastEnd = end
  }
  if (labels.length) yield { start, end: text.length }
}

const fieldPatterns = EXTRA.map((rule) => new RegExp(rule.pattern, (rule.flags ?? '') + 'g'))

const redactQueryPair = (pair: string, placeholder: string): string =>
  pair.includes('=') ? `${pair.slice(0, pair.indexOf('=') + 1)}${placeholder}` : pair && placeholder

function stripUrlSecrets(match: string, offset: number, text: string, placeholder: string): string {
  // In mixed console text, an escaped quote terminating a serialized URL can border the match.
  // Keep its escape sequence outside the query and fragment rewrite.
  let end = match.length
  if (text[offset + end] === '"' || text[offset + end] === "'") while (match[end - 1] === '\\') end--
  const escapedQuote = match.slice(end)
  const hashIndex = match.indexOf('#')
  const url = match.slice(0, hashIndex < 0 ? end : hashIndex)
  const queryIndex = url.indexOf('?')
  const [path, query] = queryIndex < 0 ? [url] : [url.slice(0, queryIndex), url.slice(queryIndex + 1)]
  const kept =
    query === undefined
      ? path
      : `${path}?${query
          .split('&')
          .map((pair) => redactQueryPair(pair, placeholder))
          .join('&')}`
  return (hashIndex < 0 ? kept : `${kept}#${placeholder}`) + escapedQuote
}

/** Match on display text, then merge the ranges before replacing whole source spans. */
export function scanCredentials(source: string, placeholder?: string) {
  const text = source.replace(CONTROLS, '')
  const ranges: Range[] = []
  function collect(kind: string, pattern: RegExp) {
    for (const m of text.matchAll(pattern)) {
      const token = m[1] ?? m[0]
      // The backslash before a JSON-escaped quote is a delimiter. The decoded
      // field and its quoted content are scanned separately.
      if (
        token === '\\' &&
        text[m.index + m[0].length] === '"' &&
        ['[REDACTED:secret]', '***REDACTED***', ...(placeholder ? [placeholder] : [])].some((mask) =>
          text.startsWith('"' + mask + '\\"', m.index + m[0].length),
        )
      )
        continue
      if (token.startsWith('//') && text.slice(Math.max(0, m.index - 7), m.index).toLowerCase() === 'secret:')
        continue
      if (token === '***REDACTED***' || token === (placeholder ?? '[REDACTED:' + kind + ']')) continue
      const end = m.index + m[0].length
      ranges.push({ start: end - token.length, end, kind })
    }
  }
  const quotedField = new RegExp(String.raw`\b${PREFIX}(?:${NAMES})["']?\s{0,16}[:=]\s{0,16}(["'])`, 'gi')
  for (let match = quotedField.exec(text); match; match = quotedField.exec(text)) {
    const start = quotedField.lastIndex
    const end = quotedValueEnd(text, start - 1)
    quotedField.lastIndex = end + 1
    const value = text.slice(start, end)
    if (value && value !== (placeholder ?? '[REDACTED:secret]')) ranges.push({ start, end, kind: 'secret' })
  }
  if (text.includes('@')) {
    const userinfo = /\b([a-z][a-z0-9+.-]{0,20}):\/\/([^\s/@?#"'<>]+)@/gi
    for (const match of text.matchAll(userinfo)) {
      const user = match[2]!
      if (user === (placeholder ?? '[REDACTED:secret]')) continue
      const colon = user.indexOf(':')
      if (colon < 0 && !/^https?$/i.test(match[1]!)) continue
      const end = match.index + match[0].length - 1
      const start = end - user.length
      if (start < end && text.slice(start, end) !== (placeholder ?? '[REDACTED:secret]'))
        ranges.push({ start, end, kind: 'secret' })
    }
  }
  // Advance over complete JWT segments even when the signature or separator is missing.
  if (text.includes('eyJ')) {
    for (const run of text.matchAll(/[A-Za-z0-9_.-]+/g)) {
      let offset = run.index
      const segments = run[0].split('.')
      for (let i = 0; i + 2 < segments.length; i++) {
        const header = segments[i]!
        const at = header.indexOf('eyJ')
        if (at >= 0 && at + 3 < header.length && segments[i + 1] && segments[i + 2]) {
          const end = offset + header.length + segments[i + 1]!.length + segments[i + 2]!.length + 2
          ranges.push({ start: offset + at, end, kind: 'jwt' })
          i += 2
          offset = end + 1
        } else offset += header.length + 1
      }
    }
  }
  for (const [kind, pattern] of patterns) collect(kind, pattern)
  if (/[:=]|xox|AIza/i.test(text)) for (const pattern of fieldPatterns) collect('secret', pattern)
  for (const range of privateKeyRanges(text)) ranges.push({ ...range, kind: 'secret' })
  const hits: Record<string, number> = {}
  const output: string[] = []
  let cursor = 0
  ranges.sort((a, b) => a.start - b.start || b.end - a.end)
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]!
    while (ranges[i + 1] && ranges[i + 1]!.start < r.end) r.end = Math.max(r.end, ranges[++i]!.end)
    const start = r.start
    const end = r.end
    output.push(text.slice(cursor, start), placeholder ?? '[REDACTED:' + r.kind + ']')
    cursor = end
    hits[r.kind] = (hits[r.kind] ?? 0) + 1
  }
  let safe = output.join('') + text.slice(cursor)
  if (safe.includes('?') || safe.includes('#')) {
    safe = safe.replace(/(?:https?|wss?|ssh|git):\/\/[^\s"'<>]+/gi, (url, offset, input) => {
      const replacement = stripUrlSecrets(url, offset, input, placeholder ?? '[REDACTED:url]')
      if (replacement !== url) hits.secret = (hits.secret ?? 0) + 1
      return replacement
    })
  }
  return { text: safe, hits }
}

export function sanitizeGitUrl(raw: string): string {
  if (/\s/.test(raw)) return '[REDACTED:url]'
  if (/^git@[\w.-]+:[\w./-]+$/.test(raw)) return raw
  try {
    const url = new URL(raw)
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return '[REDACTED:url]'
    url.username = url.protocol === 'ssh:' && url.username === 'git' ? 'git' : ''
    url.password = url.search = url.hash = ''
    return url.toString()
  } catch {
    return '[REDACTED:url]'
  }
}
