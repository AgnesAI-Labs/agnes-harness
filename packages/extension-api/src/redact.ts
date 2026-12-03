import { checkSpanBudget } from './redaction-budget.js'
import { containerValueEnd, referenceBindingEdits } from './reference-bindings.js'
import { sanitizationSteps } from './sanitize.js'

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
  [/(?:\b|(?<=_))(?:AKIA|ASIA)[0-9A-Z]{12,}/g, '[REDACTED:aws]'],
  [/(?:\b|(?<=_))(?:github_pat_[A-Za-z0-9_]{10,}|gh[pousr]_[A-Za-z0-9]{36,})/g, '[REDACTED:github]'],
  [/(?:\b|(?<=_))(?:sk|rk|pk)_(?:live|test|proj)_[A-Za-z0-9]{16,}/g, '[REDACTED:sk]'],
  [/(?:\b|(?<=_))sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED:sk]'],
]
const SK_FAMILY = /(?:\b|(?<=_))(?:(?:sk|rk|pk)[-_][A-Za-z0-9][A-Za-z0-9_-]{2,}|sk-[A-Za-z0-9_-]{16,})/g
const VENDOR_EXTRA =
  /(?:\b|(?<=_))(?:(?:ark-|sk-ant-|xox[baprs]-|agh_sk_)[\w-]+|xoxe-[\w-]{10,}|AIza[\w-]{20,}|(?:hf|npm)_[A-Za-z0-9]{20,}|glpat-[\w-]{16,})/g
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^/\s@"'<>]+@/gi
const URL_WITH_QUERY = /\b(?:https?|wss?|ssh|git):\/\/[^\s"'<>]+/gi
// biome-ignore lint/suspicious/noControlCharactersInRegex: Remove ANSI escape sequences before matching credentials.
const ANSI_ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]/g
const PREPROCESS_STEPS = [[ANSI_ESCAPE, ''], ...sanitizationSteps] as const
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

export interface RedactionEdit {
  from: number
  to: number
  replacement: string
  kind: string
  /** Strongest embedded token shape in an overlapping assignment. */
  evidenceKind?: string
  evidenceFrom?: number
  evidenceTo?: number
  credentialField?: boolean
}

// A log window can start inside a PEM block. Recover complete base64 lines before an orphan footer
// while also matching standard 5-dash multi-word PEM headers and closing only on the matching label.
const PEM_MARKER =
  /(?:-{1,5}|\b)(BEGIN|END) ((?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED|ED25519) )?PRIVATE KEY)-{0,5}|-----(BEGIN|END) ((?:[A-Z0-9-]{1,24} ){1,3}PRIVATE KEY)-----/g

function* privateKeyEdits(text: string, maxSpans: number): Generator<RedactionEdit> {
  const labels: string[] = []
  let start = 0
  let lastEnd = 0
  for (const match of text.matchAll(PEM_MARKER)) {
    const kind = match[1] ?? match[3]
    const label = (match[2] ?? match[4])!
    if (kind === 'BEGIN') {
      if (!labels.length) start = match.index
      checkSpanBudget(labels.length, maxSpans)
      labels.push(label)
      continue
    }
    if (labels.length) {
      if (label !== labels.at(-1)) continue
      labels.pop()
      if (labels.length) continue
      const end = match.index + match[0].length
      yield { from: start, to: end, replacement: '[REDACTED:pem]', kind: 'pem' }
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
    yield { from, to: end, replacement: '[REDACTED:pem]', kind: 'pem' }
    lastEnd = end
  }
  if (labels.length) yield { from: start, to: text.length, replacement: '[REDACTED:pem]', kind: 'pem' }
}

function* urlCredentialEdits(text: string): Generator<RedactionEdit> {
  for (const m of text.matchAll(URL_CREDENTIALS)) {
    yield {
      from: m.index! + m[1]!.length,
      to: m.index! + m[0].length - 1,
      replacement: MASK,
      kind: 'secret',
    }
  }
}

function* urlQueryEdits(text: string): Generator<RedactionEdit> {
  for (const m of text.matchAll(URL_WITH_QUERY)) {
    const q = m[0].search(/[?#]/)
    if (q < 0) continue
    yield {
      from: m.index! + q,
      to: m.index! + m[0].length,
      replacement: '?[REDACTED]',
      kind: 'container',
    }
  }
}

// Scan runs once: repeated "eyJ" prefixes without a dot must not restart a suffix search.
function* jwtEdits(text: string): Generator<RedactionEdit> {
  let first: RegExpMatchArray | undefined
  let second: RegExpMatchArray | undefined
  for (const third of text.matchAll(/[A-Za-z0-9_-]+/g)) {
    if (
      first &&
      second &&
      first.index! + first[0].length + 1 === second.index &&
      second.index! + second[0].length + 1 === third.index &&
      text[second.index! - 1] === '.' &&
      text[third.index! - 1] === '.'
    ) {
      const offset = first[0].indexOf('eyJ')
      if (offset >= 0 && offset + 3 < first[0].length)
        yield {
          from: first.index! + offset,
          to: third.index! + third[0].length,
          replacement: '[REDACTED:jwt]',
          kind: 'jwt',
        }
    }
    first = second
    second = third
  }
}

function* matches(
  text: string,
  pattern: RegExp,
  replacement: string,
  kind: string,
  assigned = false,
): Generator<RedactionEdit> {
  for (const m of text.matchAll(pattern)) {
    const prefix = m[1] ?? ''
    let from = m.index! + prefix.length
    let to = m.index! + m[0].length
    let mark = replacement
    if (assigned) {
      const value = m[2]!
      const quote = value.startsWith('\\"') ? '\\"' : /^["']/.test(value) ? value[0]! : ''
      from += quote.length
      to = from + value.length - quote.length
      if (quote && value.endsWith(quote) && value.length > quote.length) to -= quote.length
      else if (quote) mark += quote
      else if (JSON_LITERAL.test(value)) mark = '"' + mark + '"'
    }
    yield {
      from,
      to,
      replacement: mark,
      kind,
      ...(kind === 'assigned'
        ? {
            credentialField:
              /(?:^|[_-])(?:api[_-]?key|token|secret|password|passwd|private[_-]key)(?=[_-]|\b)/i.test(
                prefix,
              ),
          }
        : {}),
    }
  }
}

const CONTAINER =
  /\b(secret:\/\/[^"'\s\\]{1,512}|[A-Za-z0-9_-]{1,512})(?:(\\*)["'])?\s*(?::=|=>|[:=])\s*([[{])/gi

/** Identifies sensitive field names in both structured arguments and serialized containers. */
export function isCredentialFieldName(key: string): boolean {
  return (
    /^secret:\/\//i.test(key) ||
    /(?:^|[_-])(?:password|passwd|token|secret|api[_-]?key|authorization|key)$/i.test(
      key.replace(/([a-z0-9])([A-Z])/g, '$1_$2'),
    )
  )
}

/** Consume the complete assigned JSON structure, including escaped quotes and truncated containers. */
function* containers(text: string, maxSpans: number): Generator<RedactionEdit> {
  if (!text.includes('[') && !text.includes('{')) return
  const pattern = new RegExp(CONTAINER)
  for (;;) {
    const match = pattern.exec(text)
    if (!match) return
    if (!isCredentialFieldName(match[1]!)) continue
    const from = pattern.lastIndex - 1
    // Canonical redaction markers can pass through another boundary. A suffix on a marker is
    // still part of the assigned credential and is masked with it.
    if (
      /^\[REDACTED(?::(?:aws|sk|github|jwt|pem|secret)|_SECRET)?\](?=$|[\s,;}\]])/.test(
        text.slice(from, from + 40),
      )
    )
      continue
    const escaping = match[2] ?? ''
    const to = containerValueEnd(text, from, escaping, maxSpans)
    pattern.lastIndex = to
    const wrapper = escaping + '"'
    yield { from, to, replacement: wrapper + MASK + wrapper, kind: 'container' }
  }
}

const evidenceRank = (kind: string) =>
  ['aws', 'sk', 'github', 'jwt', 'pem', 'vendor'].includes(kind)
    ? 2
    : ['secret', 'basic', 'bearer'].includes(kind)
      ? 1
      : 0

// A fixed number of ordered streams makes union linear in input and output size.
function* merge(streams: Iterable<RedactionEdit>[], maxSpans: number): Generator<void, RedactionEdit[]> {
  let visits = 0
  const iterators = streams.map((s) => s[Symbol.iterator]())
  const heads = iterators.map((it) => it.next())
  const result: RedactionEdit[] = []
  let current: RedactionEdit | undefined
  for (;;) {
    if (visits % 512 === 0) yield
    let index = -1
    for (let i = 0; i < heads.length; i++) {
      const h = heads[i]!
      if (!h.done && (index < 0 || h.value.from < heads[index]!.value.from)) index = i
    }
    if (index < 0) break
    checkSpanBudget(visits++, maxSpans)
    const next: RedactionEdit = heads[index]!.value
    heads[index] = iterators[index]!.next()
    if (!current || next.from >= current.to) {
      current = { ...next }
      result.push(current)
    } else {
      const currentKind = current.evidenceKind ?? current.kind
      const nextKind = next.evidenceKind ?? next.kind
      const evidenceKind = evidenceRank(nextKind) > evidenceRank(currentKind) ? nextKind : currentKind
      const winner = evidenceKind === currentKind ? current : next
      current.evidenceFrom = winner.evidenceFrom ?? winner.from
      current.evidenceTo = winner.evidenceTo ?? winner.to
      current.evidenceKind = evidenceKind
      if (next.credentialField) current.credentialField = true
      if (
        next.to > current.to ||
        (next.from === current.from && next.to === current.to && current.kind === 'syntax')
      ) {
        current.to = Math.max(current.to, next.to)
        current.replacement = next.replacement
        current.kind = next.kind
      }
    }
  }
  return result
}

/** Ordered, disjoint UTF-16 source ranges and their safe replacement text. */
export function* redactionEditSteps(original: string, maxSpans = Infinity): Generator<void, RedactionEdit[]> {
  let text = original
  type Run = { at: number; end: number; from: number; to: number }
  const layers: Run[][] = []
  const streams: Iterable<RedactionEdit>[] = []
  function pointMapper() {
    const cursors = layers.map(() => [0, 0])
    const point = (pos: number, right: boolean) => {
      for (let n = layers.length - 1; n >= 0; n--) {
        const runs = layers[n]!
        const cursor = cursors[n]!
        const edge = Number(right)
        let i = cursor[edge]!
        while (i < runs.length && (right ? runs[i]!.end < pos : runs[i]!.end <= pos)) i++
        cursor[edge] = i
        const run = runs[i]
        if (run && pos > run.at && pos < run.end) pos = right ? run.to : run.from
        else if (run && pos === run.end && right) pos = run.to
        else if (i) pos += runs[i - 1]!.to - runs[i - 1]!.end
      }
      return pos
    }
    return point
  }
  function sourceMap() {
    const point = pointMapper()
    const evidence = pointMapper()
    return (e: RedactionEdit) => ({
      ...e,
      from: point(e.from, false),
      to: point(e.to, true),
      ...(e.evidenceFrom === undefined || e.evidenceTo === undefined
        ? {}
        : { evidenceFrom: evidence(e.evidenceFrom, false), evidenceTo: evidence(e.evidenceTo, true) }),
    })
  }
  for (const [pattern, replacement] of PREPROCESS_STEPS) {
    const map = sourceMap()
    const runs: Run[] = []
    const edits: RedactionEdit[] = []
    let offset = 0
    for (const m of text.matchAll(pattern)) {
      if (runs.length % 512 === 0) yield
      const from = m.index!,
        to = from + m[0].length
      checkSpanBudget(runs.length, maxSpans)
      edits.push(map({ from, to, replacement, kind: 'syntax' }))
      const at = from + offset
      runs.push({ at, end: at + replacement.length, from, to })
      offset += replacement.length - (to - from)
    }
    if (!runs.length) continue
    streams.push(edits)
    layers.push(runs)
    text = text.replace(pattern, replacement)
  }
  yield
  const masks = yield* merge(
    [
      privateKeyEdits(text, maxSpans),
      ...TOKENS.map(([p, mark]) => matches(text, p, mark, mark.slice(10, -1))),
      // Keep typed markers for exact known tokens, and cover the full vendor token on a longer match.
      matches(text, SK_FAMILY, MASK, 'sk'),
      matches(text, VENDOR_EXTRA, MASK, 'vendor'),
      urlCredentialEdits(text),
      urlQueryEdits(text),
      jwtEdits(text),
      containers(text, maxSpans),
      referenceBindingEdits(text, undefined, maxSpans),
      matches(text, BASIC, MASK, 'basic'),
      matches(text, BEARER, MASK, 'bearer'),
      matches(text, ASSIGNED, MASK, 'assigned', true),
    ],
    maxSpans,
  )
  return streams.length ? yield* merge([masks.map(sourceMap()), ...streams], maxSpans) : masks
}

export function redactionEdits(text: string, maxSpans = Infinity): RedactionEdit[] {
  const steps = redactionEditSteps(text, maxSpans)
  for (;;) {
    const next = steps.next()
    if (next.done) return next.value
  }
}

/** Masks credentials and neutralises request framing in untrusted text. */
export function redactSecrets(text: string): string {
  let pos = 0
  const out: string[] = []
  for (const edit of redactionEdits(text)) {
    out.push(text.slice(pos, edit.from), edit.replacement)
    pos = edit.to
  }
  return out.join('') + text.slice(pos)
}

/** Non-secret lexical facts for a masked source span, including one that continues onto another page. */
export function redactionFeatures(text: string, edit: RedactionEdit) {
  const kind = edit.evidenceKind ?? edit.kind
  const value = text.slice(edit.evidenceFrom ?? edit.from, edit.evidenceTo ?? edit.to)
  const token = value.replace(/^(?:Basic|Bearer)\s+/i, '')
  return {
    kind,
    field: edit.credentialField === true,
    length: Math.min(token.length, 20),
    spaced: /\s/.test(token),
    example:
      kind === 'sk'
        ? /^sk-(?:test-placeholder|example|your-api-key)(?:[-_]|$)/i.test(value)
        : /^(?:[<[]{1,2}|(?:your|example|dummy|test|placeholder|changeme)(?:[-_]|$))/i.test(token),
    material:
      kind === 'pem' &&
      /^(?:[ \t]*\d+\t)?(?:[A-Za-z0-9+/]{16,}={0,2}(?:\.{3})?|MII[A-Za-z0-9+/]+\.{3})[ \t\r]*$/m.test(value),
  }
}
