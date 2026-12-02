import { redactReferenceBindings } from './reference-bindings.js'
import { sanitize } from './sanitize.js'

// The narrow credential shapes, after `@agnes/error-sanitization`'s secret rules (copied: Core does
// not depend on that package). Long base64 or hex runs are deliberately not masked, so commit SHAs,
// ULIDs and content hashes stay readable evidence.
//
// Every pattern runs in linear time. A bounded run (the name prefix) is the only repetition in front
// of another that could match the same characters, and every quoted-value alternative always
// succeeds once it has started (it ends at its closing quote or at the end of the text), so an
// attempt never backtracks through what it read. That is also what makes redaction fail closed: a
// quoted value that never closes, however long, is masked to the end of the text.

// A `secret://` reference names a secret and stays; the value bound to it is masked. These run
// first, as in the original (which binds with `=`; `:` is accepted too).
const TOKENS: ReadonlyArray<readonly [RegExp, string]> = [
  [/AKIA[0-9A-Z]{16}/g, '[REDACTED:aws]'],
  [/gh[pousr]_[A-Za-z0-9]{36,}/g, '[REDACTED:github]'],
  [/sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED:sk]'],
]
const BEARER = /\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi
/** `Basic` only after an authorization name: the word alone is ordinary prose. */
const BASIC = /(\bauthorization["']?\s*[:=]\s*["']?basic\s+)[A-Za-z0-9+/=._~-]{4,}/gi
/**
 * A credential-named key, as a whole word or as the last of at most six `_`/`-` joined parts.
 * `secret://` is a reference, not an assignment to a `secret` name; every other name followed by
 * `//` (`password=//x`, `token://x`) is still an assignment.
 */
const NAME = String.raw`\b(?:[A-Za-z0-9]{1,64}[_-]){0,6}(?:api[_-]?key|apikey|key|token|secret(?!:\/\/)|password|passwd|authorization)\b`
/**
 * A value assigned to such a name: `API_KEY=…`, `token: …`, `"password": "…"`, `'password' => '…'`
 * (Ruby, PHP, Perl), `password := "…"` (Go), and the same inside a
 * JSON string where the quotes are escaped once or more (`\"password\":\"…\"`). A quoted value runs to its
 * closing quote across lines, or to the end of the text. A bare value stops at a separator, and at
 * `{` or `[`, which start a structure whose values the argument walk masks on its own.
 */
const ESCAPED = String.raw`\\+"(?:[^"\\]|\\[^"])*(?:\\*"|\\*$)`
const DOUBLE = String.raw`"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)`
const SINGLE = String.raw`'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)`
const ASSIGNED = new RegExp(
  String.raw`(${NAME}(?:\\?["'])?\s*(?::=|=>|[:=])\s*)(${ESCAPED}|${DOUBLE}|${SINGLE}|[^\s,;}&"'\\{\[]+)`,
  'gi',
)
const MASK = '[REDACTED]'
/** A bare JSON value: masked as a quoted string, so a JSON document stays JSON. */
const JSON_LITERAL = /^(?:-?\d[\d.eE+-]*|true|false|null)$/

// A log window can start inside a PEM block. Recover its complete base64 lines before an orphan footer.
function* privateKeyRanges(text: string): Generator<{ start: number; end: number }> {
  const marker = /(?:-{1,5}|\b)(BEGIN|END) (?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED|ED25519) )?PRIVATE KEY-{0,5}/g
  let start: number | undefined
  for (const match of text.matchAll(marker)) {
    if (match[1] === 'BEGIN') {
      start ??= match.index
      continue
    }
    let from = start ?? match.index
    if (start === undefined) {
      while (from > 0 && text[from - 1] === '\n') {
        const previous = from <= 1 ? 0 : text.lastIndexOf('\n', from - 2) + 1
        if (!/^[A-Za-z0-9+/=_-]+\r?$/.test(text.slice(previous, from - 1))) break
        from = previous
      }
    }
    yield { start: from, end: match.index + match[0].length }
    start = undefined
  }
  if (start !== undefined) yield { start, end: text.length }
}

function redactPrivateKeys(text: string): string {
  let at = 0
  const parts: string[] = []
  for (const range of privateKeyRanges(text)) {
    parts.push(text.slice(at, range.start), MASK)
    at = range.end
  }
  return parts.join('') + text.slice(at)
}
/** Masks credentials and neutralises request framing in untrusted text. */
export function redactSecrets(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Remove ANSI escape sequences before matching credentials.
  let out = redactPrivateKeys(sanitize(text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')))
    .replace(/(?:ark-|xox[baprs]-|sk-ant-)[\w-]+/g, MASK)

    .replace(/(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^/\s@"'<>]+@/gi, '$1[REDACTED]@')
    .replace(/\b(?:https?|wss?|ssh|git):\/\/[^\s"'<>]+/gi, (url) => url.replace(/[?#].*$/, '?[REDACTED]'))
  out = redactReferenceBindings(out).text
  out = out.replace(/[A-Za-z0-9_.-]+/g, (run) => {
    if (!run.includes('eyJ')) return run
    const segments = run.split('.')
    const kept: string[] = []
    for (let i = 0; i < segments.length; i++) {
      const part = segments[i]!
      const at = part.indexOf('eyJ')
      if (at >= 0 && at + 3 < part.length && segments[i + 1] && segments[i + 2]) {
        kept.push(part.slice(0, at) + '[REDACTED:jwt]')
        i += 2
      } else kept.push(part)
    }
    return kept.join('.')
  })
  for (const [pattern, mark] of TOKENS) out = out.replace(pattern, mark)
  return out
    .replace(BASIC, '$1[REDACTED]')
    .replace(BEARER, '$1[REDACTED]')
    .replace(ASSIGNED, (_whole, before: string, value: string) => {
      // The value's own quotes are kept, so a JSON document stays JSON.
      const quote = value.startsWith('\\"')
        ? '\\"'
        : value[0] === '"' || value[0] === "'"
          ? value[0]
          : JSON_LITERAL.test(value)
            ? '"'
            : ''
      return `${before}${quote}${MASK}${quote}`
    })
}
