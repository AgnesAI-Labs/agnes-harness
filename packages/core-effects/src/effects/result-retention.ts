import type { KeepDecision, ResultPolicy } from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'
import type { ToolResult } from '@agnes/extension-api'
import { sanitize } from '@agnes/extension-api/host'
import { declaredEvidence, locateEvidence } from './result-evidence.js'
import { isImageResource, toLedgerContent } from './tool-result.js'

type Content = ToolResult['content']
type Located = ReturnType<typeof locateEvidence>[number]
type Proof = Located & { original: { block: number; bytes: readonly [number, number]; sha: string } }
export type RetentionAttempt = {
  policy: ResultPolicy
  limit(): number
  charge(bytes: number): void
  isolate?(text: string): Promise<void>
  wireCost?(content: Content): number
  prepareBudget?(): Promise<void>
  cut: boolean
  incompleteEvidence: boolean
  ambiguous: boolean
  isolationFailed: boolean
  rawCapture?: string
  observedAt?: string
  sourceVersion?: string
  captureComplete?: boolean
  sourceViewComplete?: boolean
  trustedSource?: boolean
  originalIsError?: boolean
  currentRead?: string
  dispatchedView?: string
  minimumFrame?: number
  singleLimit?: number
  reserved?: number
  allocated?: number
  maintenance?: Set<string>
  businessRanges?: Map<string, readonly (readonly [number, number])[]>
  sourceRefs?: Map<string, Exclude<Content[number], { type: 'text' }>['ref']>
  archiveDisplay?: boolean
  proof?: Proof[]
  guarded?: Map<string, Proof[]>
  guardedView?: string
  media?: Map<string, number>
  now(): string
}

const attempts = new WeakMap<object, RetentionAttempt>()
const sourceGuard = Symbol.for('agnes.context.resultGuard.v1')
const textBlock = (text: string) => ({ type: 'text' as const, text })
const digest = (content: Content) => sha256Hex(JSON.stringify(content))
const clean = (s: string) => sanitize(Buffer.from(s, 'utf8').toString('utf8'))
const encoded = (blocks: unknown) => Buffer.byteLength(JSON.stringify(blocks))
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
  canRefresh = false,
): KeepDecision {
  if (missing) return 'unavailable'
  if (
    canRefresh &&
    (policy.volatility === 'volatile' || (policy.maxAgeMs !== undefined && ageMs >= policy.maxAgeMs))
  )
    return 'require-source'
  if (policy.volatility === 'transient' || policy.rereadCost !== 'cheap') return 'protected'
  if (partial) return archived ? 'excerpt-with-ref' : canRefresh ? 'require-source' : 'protected'
  return 'inline'
}

/** Charge the largest representation of each selected block, including physical media. */
export function retentionCost(blocks: Content, a: RetentionAttempt) {
  const blockBytes = blocks.reduce(
    (n, b, i) =>
      n +
      Number(i > 0) +
      Math.max(
        encoded(b),
        b.type === 'text' ? 0 : encoded(toLedgerContent([b])[0]),
        b.type === 'text'
          ? 0
          : (a.media?.get(b.ref.sha256) ??
              (!a.wireCost && isImageResource({ name: b.type, mimeType: b.mime ?? b.ref.mime })
                ? b.ref.size
                : 0)),
      ),
    2,
  )
  return Math.max(blockBytes, a.wireCost?.(blocks) ?? 0)
}

function excerpt(text: string, n: number, tail: boolean) {
  if (!n) return ''
  if (n >= text.length) return text
  let i = tail ? text.length - n : n
  const code = text.charCodeAt(i)
  if (code >= 0xdc00 && code <= 0xdfff) i += tail ? 1 : -1
  return tail ? text.slice(i) : text.slice(0, i)
}

// Validate once, then copy original token ranges, including exact numeric literals.
function jsonExcerpt(text: string, limit: number): string | undefined {
  const open = text.trimStart()[0]
  if (open !== '{' && open !== '[') return
  try {
    JSON.parse(text)
  } catch {
    return
  }
  const parts: string[] = []
  const members = new Map<string, string>()
  let key = ''
  let bytes = 2,
    depth = 0,
    start = -1,
    end = 0
  for (const token of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}[\],:]|[^\s{}[\],:"]+/g)) {
    const raw = token[0]
    if (depth === 1 && (raw === ',' || raw === '}' || raw === ']')) {
      if (start >= 0) {
        const part = text.slice(start, end)
        const cost = encoded(part) - 2 + Number(parts.length > 0)
        if (open === '{') members.set(key, part)
        else if (bytes + cost <= limit) {
          parts.push(part)
          bytes += cost
        } else if (open === '[') break
      }
      start = -1
    } else if (depth && start < 0) {
      start = token.index
      if (open === '{') key = JSON.parse(raw) as string
    }
    end = token.index + raw.length
    if (raw === '{' || raw === '[') depth++
    if (raw === '}' || raw === ']') depth--
  }
  for (const part of members.values()) {
    const cost = encoded(part) - 2 + Number(parts.length > 0)
    if (bytes + cost <= limit) {
      parts.push(part)
      bytes += cost
    }
  }
  return parts.length ? open + parts.join(',') + (open === '[' ? ']' : '}') : ''
}

function candidates(input: Content, a: RetentionAttempt, prior?: Map<string, Proof[]>, replacement = false) {
  const raw = declaredEvidence(input, a.policy.evidenceFields)
  a.ambiguous ||= raw.ambiguous
  const locations = locateEvidence(input, raw.matches)
  const known = new Map<string, Map<string, Proof>>()
  for (const [text, proofs] of prior ?? [])
    known.set(text, new Map(proofs.map((p) => [p.start + '/' + p.end, p])))
  return locations.flatMap((p): Proof[] => {
    const text = (input[p.block] as { text: string }).text
    const saved = known.get(text)
    if (saved || (prior && !replacement)) {
      const source = saved?.get(p.start + '/' + p.end)
      return source && source.spanSha === p.spanSha ? [{ ...p, original: source.original }] : []
    }
    const spelling = text.slice(p.start, p.end)
    return clean(spelling) === spelling
      ? [{ ...p, original: { block: p.block, bytes: p.bytes, sha: p.spanSha } }]
      : []
  })
}

// A collapsed page can certify an unchanged, unambiguous line or member only when the
// same complete declaration also existed in the original capture.
function transformedProof(original: Content, content: Content, a: RetentionAttempt) {
  const byField = new Map<string, Proof[]>()
  for (const p of candidates(original, a).reverse()) {
    const group = byField.get(p.key) ?? []
    group.push(p)
    byField.set(p.key, group)
  }
  const result = new Map<string, Proof[]>()
  for (const b of content) if (b.type === 'text') result.set(b.text, [])
  for (const p of candidates(content, a)) {
    const source = byField.get(p.key)?.pop()
    if (source?.spanSha === p.spanSha && source.json === p.json) {
      const b = content[p.block] as { text: string }
      result.get(b.text)!.push({ ...p, original: source.original })
    }
  }
  return result
}

function viewProof(content: Content, a: RetentionAttempt, assigned: readonly Proof[]) {
  const declaration = declaredEvidence(content, a.policy.evidenceFields)
  a.ambiguous ||= declaration.ambiguous
  const byPosition = new Map(assigned.map((p) => [p.block + '/' + p.start, p]))
  const proofs: Proof[] = []
  for (const p of locateEvidence(content, declaration.matches)) {
    const src = byPosition.get(p.block + '/' + p.start)
    if (src?.end === p.end && src.key === p.key && src.original.sha === p.spanSha)
      proofs.push({ ...p, original: src.original })
  }
  a.proof = proofs
  if (
    assigned.length !== proofs.length ||
    new Set(proofs.map((p) => p.key)).size < new Set(a.policy.evidenceFields).size
  )
    a.incompleteEvidence = true
}

function rememberSourceRefs(a: RetentionAttempt, input: Content) {
  const sourceRefs = new Map(a.sourceRefs)
  for (const b of input)
    if (b.type !== 'text')
      sourceRefs.set(JSON.stringify([b.ref.sha256, b.ref.size, b.ref.mime]), { ...b.ref })
  a.sourceRefs = sourceRefs
}

// Translate a slice of a prior rendering into the new block, retaining its original business boundaries.
function businessSlice(
  a: RetentionAttempt,
  source: string,
  start: number,
  end: number,
  offset: number,
): [number, number][] {
  if (a.maintenance?.has(source)) return []
  const ranges = a.businessRanges?.get(source) ?? [[0, Buffer.byteLength(source)]]
  return ranges.flatMap(([lo, hi]) => {
    const from = Math.max(lo, start),
      to = Math.min(hi, end)
    return from < to ? [[offset + from - start, offset + to - start] as [number, number]] : []
  })
}

function select(
  input: Content,
  a: RetentionAttempt,
  limit: number,
  force: boolean,
  prior?: Map<string, Proof[]>,
  notices: Content = [],
  replacement = false,
) {
  if (retentionCost([], a) > limit) throw new Error('tool result frame exceeds remaining budget')
  rememberSourceRefs(a, input)
  const proof = candidates(input, a, prior, replacement)
  const content = input.map((b) => (b.type === 'text' ? textBlock(clean(b.text)) : b))
  if (a.ambiguous) notices.push(textBlock('[Declared evidence is ambiguous. Do not act on it.]'))
  a.maintenance = new Set([
    ...(a.maintenance ?? []),
    '[Partial tool output.]',
    '[Evidence unavailable. Do not act on this observation.]',
    ...notices.flatMap((b) => (b.type === 'text' ? [b.text] : [])),
  ])
  const full = [...content, ...notices]
  if (!force && full.length <= 256 && retentionCost(full, a) <= limit) {
    // Changing a block invalidates its offsets. Rebuild an explicit field block below if necessary.
    if (
      !proof.some(
        (p) => (input[p.block] as { text: string }).text !== (content[p.block] as { text: string }).text,
      )
    ) {
      viewProof(full, a, proof)
      return { body: full, omitted: 0, cut: false }
    }
  }
  a.cut = true
  const groups = new Map<number, Proof[]>()
  for (const p of proof) {
    const key = p.json ? p.block : -1
    const group = groups.get(key) ?? []
    group.push(p)
    groups.set(key, group)
  }
  const mandatory: Content = []
  const mapped: Proof[] = []
  const represented = new Set<number>()
  for (const [id, group] of groups) {
    let text = id === -1 ? '' : '{'
    for (const [index, p] of group.entries()) {
      if (index) text += id === -1 ? '\n' : ','
      const start = text.length
      text += (input[p.block] as { text: string }).text.slice(p.start, p.end)
      mapped.push({ ...p, block: mandatory.length, start, end: text.length })
      represented.add(p.block)
    }
    mandatory.push(textBlock(text + (id === -1 ? '' : '}')))
  }
  mandatory.push(textBlock('[Partial tool output.]'), ...notices)
  const fits = (blocks: Content, room = limit) => blocks.length <= 256 && retentionCost(blocks, a) <= room
  // A single text block can hold all protected lines plus the notice even at the block/byte ceiling.
  if (groups.has(-1) && groups.size === 1 && mandatory.every((b) => b.type === 'text')) {
    mandatory.splice(
      0,
      mandatory.length,
      textBlock(mandatory.map((b) => (b as { text: string }).text).join('\n')),
    )
  }
  if (!fits(mandatory)) {
    a.incompleteEvidence = true
    a.proof = []
    const notice = [textBlock('[Evidence unavailable. Do not act on this observation.]')]
    return { body: fits(notice) ? notice : [], omitted: input.length, cut: true }
  }
  // An optional locator and its bounded alias may consume spare room only after mandatory evidence fits.
  const room = a.archiveDisplay && fits(mandatory, limit - 320) ? limit - 320 : limit
  let head = '',
    tail = '',
    headId = -1,
    tailId = -1
  const firstMatch = new Map<number, number>(),
    lastMatch = new Map<number, number>()
  for (const p of proof) {
    if (!firstMatch.has(p.block)) firstMatch.set(p.block, p.start)
    lastMatch.set(p.block, p.end)
  }
  for (const [i, b] of content.entries()) {
    if (b.type !== 'text') {
      if (fits([...mandatory, b], room)) {
        mandatory.push(b)
        represented.add(i)
      }
      continue
    }
    const json = jsonExcerpt(b.text, Math.max(0, room - retentionCost(mandatory, a) - 32))
    if (json !== undefined) {
      if (json && !represented.has(i) && fits([...mandatory, textBlock(json)], room)) {
        mandatory.push(textBlock(json))
        represented.add(i)
      }
      continue
    }
    if (a.ambiguous || ((input[i] as { text: string }).text !== b.text && firstMatch.has(i))) continue
    if (headId < 0) {
      head = b.text.slice(0, firstMatch.get(i) ?? b.text.length)
      headId = i
    }
    tail = b.text.slice(lastMatch.get(i) ?? 0)
    tailId = i
  }
  if (force) {
    head = excerpt(head, room, false).split('\n', 950).join('\n')
    tail = excerpt(tail, room, true).split('\n').slice(-950).join('\n')
  }
  const merged = mandatory.length === 1 && mandatory[0]?.type === 'text' && !mapped.some((p) => p.json)
  const preview = (n: number) => {
    const prefix = excerpt(head, Math.ceil(n / 2), false)
    const first = content[headId]
    const remaining =
      headId === tailId && first?.type === 'text' ? first.text.length - prefix.length : tail.length
    const suffix = excerpt(tail, Math.min(Math.floor(n / 2), remaining), true)
    const blocks = merged
      ? [textBlock([prefix, (mandatory[0] as { text: string }).text, suffix].filter(Boolean).join('\n'))]
      : [...mandatory, ...(prefix ? [textBlock(prefix)] : []), ...(suffix ? [textBlock(suffix)] : [])]
    return { blocks, prefix, suffix }
  }
  let lo = 0,
    hi = Math.min(room, head.length + tail.length)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (fits(preview(mid).blocks, room)) lo = mid
    else hi = mid - 1
  }
  const { blocks: body, prefix, suffix } = preview(lo)
  if (prefix) represented.add(headId)
  if (suffix) represented.add(tailId)
  const shift = merged && prefix ? prefix.length + 1 : 0
  if (merged) {
    const text = (body[0] as { text: string }).text
    const ranges: [number, number][] = []
    if (prefix)
      ranges.push(
        ...businessSlice(a, (content[headId] as { text: string }).text, 0, Buffer.byteLength(prefix), 0),
      )
    for (const p of mapped) {
      const start = Buffer.byteLength(text.slice(0, p.start + shift))
      ranges.push([start, start + Buffer.byteLength(text.slice(p.start + shift, p.end + shift))])
    }
    if (suffix) {
      const previous = (content[tailId] as { text: string }).text,
        end = Buffer.byteLength(previous)
      const length = Buffer.byteLength(suffix)
      ranges.push(...businessSlice(a, previous, end - length, end, Buffer.byteLength(text) - length))
    }
    a.businessRanges = new Map(a.businessRanges).set(text, ranges)
  }
  viewProof(
    body,
    a,
    mapped.map((p) => ({ ...p, start: p.start + shift, end: p.end + shift })),
  )
  return { body, omitted: input.length - represented.size, cut: true }
}

const MAX_CAPTURE = 8 * 1024 * 1024
async function isolate(a: RetentionAttempt, content: Content) {
  if (!a.isolate || content.length > 4096) {
    a.isolationFailed = true
    return
  }
  let bytes = 0
  for (const b of content) {
    bytes += b.type === 'text' ? Buffer.byteLength(b.text) : encoded(b)
    if (bytes > MAX_CAPTURE) {
      a.isolationFailed = true
      return
    }
  }
  if (content.length !== 1 || content[0]?.type !== 'text') {
    let serialized = 2
    for (const [i, b] of content.entries()) {
      serialized += encoded(b) + Number(i > 0)
      if (serialized > MAX_CAPTURE) {
        a.isolationFailed = true
        return
      }
    }
  }
  const raw = content.length === 1 && content[0]?.type === 'text' ? content[0].text : JSON.stringify(content)
  if (Buffer.byteLength(raw) > MAX_CAPTURE) {
    a.isolationFailed = true
    return
  }
  const sha = sha256Hex(raw)
  if (a.rawCapture) {
    if (a.rawCapture !== sha) a.isolationFailed = true
    return
  }
  a.rawCapture = sha
  try {
    await a.isolate(raw)
  } catch {
    a.isolationFailed = true
  }
}

function remember(a: RetentionAttempt, body: Content) {
  const guarded = new Map<string, Proof[]>()
  for (const b of body) if (b.type === 'text') guarded.set(b.text, [])
  for (const p of a.proof ?? []) guarded.get((body[p.block] as { text: string }).text)!.push(p)
  return guarded
}
export function bindResultRetention<T extends { signal: AbortSignal }>(context: T, a?: RetentionAttempt): T {
  if (!a) return context
  attempts.set(context, a)
  context.signal.addEventListener(
    'abort',
    () => {
      const keep = a.allocated ? 0 : (a.minimumFrame ?? 0)
      a.charge(keep - (a.reserved ?? 0))
      a.reserved = keep
    },
    { once: true },
  )
  const guard = async (
    content: Content,
    force = false,
    transport?: {
      original?: Content
      captureOnly?: boolean
      media?: [string, number][]
      captureLimitBytes?: number
      captureOpen?: boolean
      captureTailComplete?: boolean
      notice?: string
    },
  ) => {
    if (a.prepareBudget) await a.prepareBudget()
    context.signal.throwIfAborted()
    if (transport?.original) rememberSourceRefs(a, transport.original)
    if (transport?.captureOnly && transport.original) {
      a.sourceViewComplete = false
      await isolate(a, transport.original)
      context.signal.throwIfAborted()
      return { content: [], cut: false, omitted: 0 }
    }
    for (const [sha, bytes] of transport?.media ?? [])
      if (Number.isSafeInteger(bytes) && bytes >= 0) {
        a.media ??= new Map()
        a.media.set(sha, bytes)
      }
    a.observedAt ??= a.now()
    const notices: Content = freshnessNote(a)
    if (transport?.captureOpen) a.captureComplete = false
    if (transport?.captureLimitBytes !== undefined) {
      a.captureComplete = false
      notices.push(
        textBlock(
          '[Source capture stopped at ' +
            transport.captureLimitBytes +
            ' bytes. Later output is unavailable.]',
        ),
      )
    }
    if (transport?.notice) notices.push(textBlock(transport.notice))
    const limit = Math.min(a.singleLimit ?? Infinity, a.limit() + (a.reserved ?? 0))
    const captured = (blocks: Content) => {
      if (transport?.captureLimitBytes === undefined && !transport?.captureOpen) return blocks
      return blocks.map((b) => {
        if (b.type !== 'text') return b
        let text = b.text
        if (
          transport.captureLimitBytes !== undefined &&
          !transport.captureTailComplete &&
          text &&
          !text.endsWith('\n')
        ) {
          const start = text.lastIndexOf('\n') + 1
          text = text.slice(0, start) + '[Incomplete captured line] ' + text.slice(start)
        }
        for (const key of a.policy.evidenceFields ?? [])
          if (
            text.startsWith('[Incomplete captured line] ' + key + '=') ||
            text.includes('\n[Incomplete captured line] ' + key + '=')
          )
            a.incompleteEvidence = true
        return textBlock(text)
      })
    }
    const capturedContent = captured(content)
    const prior =
      transport?.original && transport.original !== content
        ? transformedProof(captured(transport.original), capturedContent, a)
        : undefined
    const { body, cut, omitted } = select(capturedContent, a, limit, force, prior, notices)
    a.guardedView = digest(body)
    if (transport?.original) a.cut = true
    const charge = retentionCost(body, a)
    a.charge(charge - (a.reserved ?? 0))
    a.reserved = charge
    a.guarded = remember(a, body)
    if (cut || transport?.original) await isolate(a, transport?.original ?? content)
    context.signal.throwIfAborted()
    return { content: body, cut, omitted }
  }
  Object.defineProperty(context, sourceGuard, {
    enumerable: true,
    value: Object.assign(guard, { evidenceFields: Object.freeze([...(a.policy.evidenceFields ?? [])]) }),
  })
  return context
}
export function retentionOf(context: object) {
  return attempts.get(context)
}

function freshnessNote(a: RetentionAttempt) {
  if (a.policy.volatility !== 'volatile' && a.policy.maxAgeMs === undefined) return []
  const age = a.policy.maxAgeMs === undefined ? '' : ', maximum age ' + a.policy.maxAgeMs + ' ms'
  const instruction = a.currentRead
    ? 'For the current value, request a new read with ' + a.currentRead + ' through normal tool admission.'
    : 'The current value is unverified. Only this historical observation is available.'
  return [textBlock('[Observed ' + a.observedAt + age + '. ' + instruction + ']')]
}

export async function boundTyped(content: Content, a: RetentionAttempt) {
  if (a.prepareBudget) await a.prepareBudget()
  a.observedAt ??= a.now()
  const before = a.reserved ?? 0
  const limit = Math.min(a.singleLimit ?? Infinity, a.limit() + before)
  const { body, cut } =
    a.guardedView === digest(content) && retentionCost(content, a) <= limit
      ? { body: content, cut: false }
      : select(content, a, limit, false, a.guarded, freshnessNote(a))
  a.dispatchedView = digest(body)
  a.guarded = remember(a, body)
  a.allocated = retentionCost(body, a)
  a.charge(a.allocated - before)
  a.reserved = 0
  if (cut && !a.rawCapture) await isolate(a, content)
  return body
}

export function finalRetention(content: Content, a: RetentionAttempt): Content {
  const before = a.allocated ?? 0
  const limit = Math.min(a.singleLimit ?? Infinity, before + a.limit())
  const replacement = a.dispatchedView !== digest(content)
  if (!replacement) {
    const delivered = retentionCost(content, a)
    if (delivered <= limit) {
      a.charge(delivered - before)
      a.allocated = delivered
      return content
    }
  } else {
    a.ambiguous = false
    a.incompleteEvidence = false
    a.cut = false
    a.captureComplete = false
    a.sourceViewComplete = false
    delete a.sourceVersion
    delete a.currentRead
  }
  const { body } = select(content, a, limit, false, a.guarded, freshnessNote(a), replacement)
  a.allocated = retentionCost(body, a)
  a.charge(a.allocated - before)
  a.dispatchedView = digest(body)
  a.guarded = remember(a, body)
  return body
}
