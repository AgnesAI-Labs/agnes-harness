import type { KeepDecision, ResultPolicy } from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'
import type { ToolResult } from '@agnes/extension-api'
import { sanitize } from '@agnes/extension-api/host'
import { declaredEvidence } from './result-evidence.js'

type Content = ToolResult['content']
export type RetentionAttempt = {
  policy: ResultPolicy
  limit(): number
  charge(bytes: number): void
  isolate?(text: string): Promise<void>
  cut: boolean
  incompleteEvidence: boolean
  ambiguous: boolean
  isolationFailed: boolean
  observedAt?: string
  sourceVersion?: string
  currentRead?: string
  dispatchedView?: string
  singleLimit?: number
  reserved?: number
  allocated?: number
  now(): string
}

const attempts = new WeakMap<object, RetentionAttempt>()
const sourceGuard = Symbol.for('agnes.context.resultGuard.v1')
const textBlock = (text: string) => ({ type: 'text' as const, text })
const encoded = (blocks: Content) => Buffer.byteLength(JSON.stringify(blocks))
export const unknownResultPolicy: ResultPolicy = Object.freeze({
  volatility: 'transient',
  rereadCost: 'unavailable',
})

export function retentionDecision(
  policy: ResultPolicy,
  partial: boolean,
  archived: boolean,
  missing: boolean,
  ageMs = 0,
): KeepDecision {
  if (missing) return 'unavailable'
  if (policy.volatility === 'volatile' || (policy.maxAgeMs !== undefined && ageMs >= policy.maxAgeMs))
    return 'require-source'
  if (policy.volatility === 'transient' || policy.rereadCost !== 'cheap') return 'protected'
  if (partial && archived) return 'excerpt-with-ref'
  return 'inline'
}

function excerpt(text: string, n: number, tail: boolean) {
  if (!n) return ''
  if (n >= text.length) return text
  let i = tail ? text.length - n : n
  const code = text.charCodeAt(i)
  if (code >= 0xdc00 && code <= 0xdfff) i += tail ? 1 : -1
  return tail ? text.slice(i) : text.slice(0, i)
}

function retainedContent(
  content: Content,
  attempt: RetentionAttempt,
  limit: number,
  force = false,
  maxBlocks = 256,
): Content {
  const fields = attempt.policy.evidenceFields
  const { matches, ambiguous } = declaredEvidence(content, fields)
  attempt.ambiguous ||= ambiguous
  if (!force && content.length <= maxBlocks && encoded(content) <= limit) return content
  attempt.cut = true
  const mandatory: Content = []
  const json = new Map<number, string[]>()
  for (const match of matches) {
    const block = content[match.block]
    if (block?.type !== 'text') continue
    const value = block.text.slice(match.start, match.end)
    if (!match.json) mandatory.push(textBlock(value))
    else {
      const entries = json.get(match.block) ?? []
      entries.push(value)
      json.set(match.block, entries)
    }
  }
  for (const entries of json.values()) mandatory.push(textBlock('{' + entries.join(',') + '}'))
  mandatory.push(
    textBlock(
      ambiguous
        ? '[Partial output. Declared evidence is ambiguous. Do not act on it.]'
        : '[Partial tool output.]',
    ),
  )
  if (mandatory.length > maxBlocks || encoded(mandatory) > limit) {
    attempt.incompleteEvidence = true
    const notice = [textBlock('[Partial output. Insufficient space for the observation.]')]
    return encoded(notice) <= limit ? notice : []
  }
  // Retain whole image/link blocks or omit them. Never insert data into a JSON value.
  for (const block of content) {
    if (block.type !== 'text' && mandatory.length < maxBlocks && encoded([...mandatory, block]) <= limit)
      mandatory.push(block)
  }
  // The protected lines already appear verbatim. Exclude their source region from the
  // optional excerpts so a repeated key in our own view does not introduce ambiguity.
  const texts = content.flatMap((b, i) => (b.type === 'text' ? [{ text: b.text, i }] : []))
  const first = texts[0],
    last = texts.at(-1)
  if (!first || !last || mandatory.length + 2 > maxBlocks || ambiguous) return mandatory
  let prefix = first.text.trimStart().startsWith('{')
    ? ''
    : first.text.slice(0, matches.find((m) => m.block === first.i)?.start ?? first.text.length)
  let suffix = last.text.trimStart().startsWith('{')
    ? ''
    : last.text.slice(matches.filter((m) => m.block === last.i).at(-1)?.end ?? 0)
  if (force) {
    prefix = excerpt(prefix, limit, false).split('\n', 950).join('\n')
    suffix = excerpt(suffix, limit, true).split('\n').slice(-950).join('\n')
  }
  const view = (n: number) => {
    const head = excerpt(prefix, Math.ceil(n / 2), false)
    const tail = excerpt(
      suffix,
      Math.min(Math.floor(n / 2), first === last ? last.text.length - head.length : suffix.length),
      true,
    )
    if (content.every((b) => b.type === 'text') && !matches.some((m) => m.json)) {
      return [
        textBlock(
          [head, ...mandatory.map((b) => (b.type === 'text' ? b.text : '')), tail].filter(Boolean).join('\n'),
        ),
      ]
    }
    return [
      ...(head ? [textBlock(head + '\n')] : []),
      ...mandatory,
      ...(tail ? [textBlock('\n' + tail)] : []),
    ]
  }
  let lo = 0,
    hi = Math.min(limit, prefix.length + suffix.length)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (encoded(view(mid)) <= limit) lo = mid
    else hi = mid - 1
  }
  return view(lo)
}

// A link and the longest alias footer are charged before optional text. Two slots are
// reserved for these blocks; the freshness note has its own slot and exact encoded size.
const ARCHIVE_DISPLAY_BYTES = 320
function planContent(
  input: Content,
  attempt: RetentionAttempt,
  limit: number,
  observedAt: string,
  force = false,
) {
  const content = input.map((b) =>
    b.type === 'text' ? textBlock(sanitize(Buffer.from(b.text, 'utf8').toString('utf8'))) : b,
  )
  const declaration = declaredEvidence(content, attempt.policy.evidenceFields)
  if (declaration.ambiguous) {
    attempt.ambiguous = true
    const warning = '\n[Declared evidence is ambiguous. Do not act on it.]'
    if (!content.some((b) => b.type === 'text' && b.text === warning)) content.push(textBlock(warning))
  }
  const note = freshnessNote(attempt, observedAt)
  const maxBlocks = note ? 255 : 256
  const noteBytes = note ? encoded([note]) : 0
  const bodyLimit = Math.max(0, limit - noteBytes)
  const over = force || content.length > maxBlocks || encoded(content) > bodyLimit
  const cut = attempt.cut || over
  const reserve = cut ? ARCHIVE_DISPLAY_BYTES : 0
  const body = retainedContent(
    content,
    attempt,
    Math.max(0, bodyLimit - reserve),
    force,
    maxBlocks - (cut ? 2 : 0),
  )
  return { body, note, over, charge: Math.min(limit, encoded(body) + noteBytes + reserve) }
}

async function isolate(attempt: RetentionAttempt, content: Content) {
  try {
    if (!attempt.isolate) throw new Error('no private spill store')
    const only = content[0]
    await attempt.isolate(content.length === 1 && only?.type === 'text' ? only.text : JSON.stringify(content))
  } catch {
    attempt.isolationFailed = true
  }
}

export function bindResultRetention<T extends { signal: AbortSignal }>(
  context: T,
  attempt?: RetentionAttempt,
): T {
  if (!attempt) return context
  attempts.set(context, attempt)
  context.signal.addEventListener(
    'abort',
    () => {
      attempt.charge(-(attempt.reserved ?? 0))
      attempt.reserved = 0
    },
    { once: true },
  )
  Object.defineProperty(context, sourceGuard, {
    enumerable: true, // Host capability projections copy the invocation context.
    value: async (content: Content, force = false, transport?: { extraBytes: number; original: Content }) => {
      context.signal.throwIfAborted()
      const total = availableBytes(attempt)
      const extra = Math.min(total, Math.max(0, transport?.extraBytes ?? 0))
      const { body, over, charge } = planContent(content, attempt, total - extra, attempt.now(), force)
      const reserve = Math.min(total, charge + extra)
      if (!over) return { content: body, cut: false }
      if (reserve > (attempt.reserved ?? 0)) {
        attempt.charge(reserve - (attempt.reserved ?? 0))
        attempt.reserved = reserve
      }
      await isolate(attempt, transport?.original ?? content)
      return { content: body, cut: true }
    },
  })
  return context
}

export function retentionOf(context: object) {
  return attempts.get(context)
}

function availableBytes(attempt: RetentionAttempt) {
  return Math.min(attempt.singleLimit ?? Infinity, attempt.limit() + (attempt.reserved ?? 0))
}

function freshnessNote(attempt: RetentionAttempt, observedAt: string) {
  if (attempt.policy.volatility !== 'volatile' && attempt.policy.maxAgeMs === undefined) return
  const age = attempt.policy.maxAgeMs === undefined ? '' : `, maximum age ${attempt.policy.maxAgeMs} ms`
  const instruction = attempt.currentRead
    ? `For the current value, request a new read with ${attempt.currentRead} through normal tool admission.`
    : 'The current value is unverified. Only this historical observation is available.'
  return textBlock(`\n[Observed ${observedAt}${age}. ${instruction}]`)
}

export async function boundTyped(content: Content, attempt: RetentionAttempt) {
  attempt.observedAt = attempt.now()
  const previouslyCut = attempt.cut
  const limit = availableBytes(attempt)
  const { body: bounded, note, over, charge } = planContent(content, attempt, limit, attempt.observedAt)
  if (note && encoded([...bounded, note]) <= limit) bounded.push(note)
  // Charge synchronously before any store await, including for concurrent siblings.
  attempt.allocated = charge
  attempt.dispatchedView = sha256Hex(JSON.stringify(bounded))
  attempt.charge(attempt.allocated - (attempt.reserved ?? 0))
  attempt.reserved = 0
  if (over && !previouslyCut) await isolate(attempt, content)
  return bounded
}

/** A replacement is a new final observation. A hook can remove every candidate from
 * the source preview; always compute its new selections from the replacement alone. */
export function finalRetention(content: Content, attempt: RetentionAttempt): Content {
  if (attempt.dispatchedView === sha256Hex(JSON.stringify(content))) return content
  attempt.ambiguous = false
  attempt.incompleteEvidence = false
  const before = attempt.allocated ?? 0
  const available = Math.min(attempt.singleLimit ?? before, before + attempt.limit())
  const {
    body: final,
    note,
    charge,
  } = planContent(content, attempt, available, attempt.observedAt ?? attempt.now())
  if (note && encoded([...final, note]) <= available) final.push(note)
  attempt.charge(charge - before)
  attempt.allocated = charge
  return final
}
