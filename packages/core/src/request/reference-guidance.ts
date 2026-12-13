import { type Bytes, isBytes, isShortRef } from '@agnes/core-common/context-pipeline'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { RefReply } from '@agnes/extension-api'
import type { ToolCall, ToolResult, UserMessage } from '@agnes/protocol'
import { confirmedDescribes } from '../execution/turn/tool-disclosure.js'
import { hasTrustedToolCallProvenance } from '../registry/tool-policy.js'
import type { SessionImpl } from '../step/session.js'
import type { ContextHistory } from './context-history.js'
import { sanitize } from './envelope.js'
import { callHeader } from './header-evidence.js'
import { promptProse } from './note-language.js'
import { terms } from './rank-entries.js'
import { citationBlock, verifiedQuotes } from './structured-history.js'

type Passage = { ref: string; bytes: Bytes }

// The owner may be translating somebody else's request for citations.
function asksForSource(text: string) {
  const prose = promptProse(text)
    .replace(/^\s*>[^\n]*/gmu, ' ')
    .replace(/"[^"]*"|“[^”]*”|「[^」]*」|‘[^’]*’|(?:^|\s)'[^'\n]*'/gu, ' ')
  if (
    /\b(?:do not|don't|never|no|without)\s+(?:cite|verify|citations?|references?)\b|(?:不必|不要|无需|不用|请勿|不需要)(?:引用|核对|给出出处|提供出处)/iu.test(
      prose,
    )
  )
    return false
  return /\b(?:cite|(?:include|give|provide) citations?|verify the original|exact wording)\b|引用原文|给出出处|核对原文|提供出处|原话/iu.test(
    prose,
  )
}

/** Match wording already in the request, never hidden originals or tool output. */
function matchingReferences(
  history: ContextHistory,
  surface: readonly SurfaceNode[],
  query: string,
  verifyBefore: number,
) {
  // A question can be surrounded by formatting or procedural instructions. Keep those
  // separate so generic words in a preamble do not steer source selection.
  const textQuery = sanitize(query)
  const questions = textQuery.match(/[^.。!?！？]+[?？]/gu)
  const wanted = terms(questions?.join(' ') ?? textQuery)
  const overlap = (text: string) =>
    [...terms(text)].filter((word) => word.length > 1 && /\p{L}/u.test(word) && wanted.has(word))
  const candidates: { block: string; passage: Passage; words: string[] }[] = []
  const frequency = new Map<string, Set<string>>()
  let remaining = 32_768
  let quoteRoom = 32_768
  let visible = false
  for (const node of surface) {
    if (node.kind !== 'summary') continue
    const summary = history.summaries.get(node.seq)?.summary
    if (!summary) continue
    remaining -= summary.modelBlock.text.length
    if (remaining < 0) return
    const refs = new Map(summary.refTable.map((entry) => [entry.source, entry.ref]))
    const marked = new Set(summary.modelBlock.markers)
    const cited = new Set<number>()
    const sources = new Map(summary.sourceBlocks.map((source) => [source.id, source]))
    const add = (id: number, words: string[]) => {
      const ref = refs.get(id)
      const source = sources.get(id)
      if (!isShortRef(ref) || !source || !isBytes(source.bytes)) return
      cited.add(id)
      // Slots are local to a view and issued in citation order.
      const block = citationBlock(source)
      candidates.push({ block, passage: { ref, bytes: source.bytes }, words })
      for (const word of words) {
        const seen = frequency.get(word) ?? new Set<string>()
        seen.add(block)
        frequency.set(word, seen)
      }
    }
    const text = sanitize(summary.modelBlock.text).replace(
      /([.!?。！？])([ \t]*(?:\[\d+\][ \t]*)+)/gu,
      '$2$1',
    )
    for (const sentence of text.split(/[\n。！？]+|[.!?](?:\s+|$)/u)) {
      const words = overlap(sentence.replace(/\[\d+\]/gu, ' '))
      for (const match of sentence.matchAll(/\[(\d+)\]/gu)) {
        const id = Number(match[1])
        if (marked.has(id)) add(id, words)
      }
    }
    // A summary can paraphrase away the most distinctive phrase. Only the
    // precise span already quoted can identify a citation, never a neighboring span.
    if (quoteRoom <= 0) continue
    const quotes = summary.coreQuotes.filter((q) => sources.get(q.source)?.purpose === 'owner-task')
    for (const q of quotes) {
      if (!isBytes(q.bytes)) return
      quoteRoom -= q.bytes[1] - q.bytes[0]
    }
    if (quoteRoom < 0) continue
    for (const { source, text, exactOwner } of verifiedQuotes(history, node.seq - 1, quotes, sources)) {
      if (!exactOwner || sanitize(text) !== text) continue
      const words = overlap(text)
      if (words.length < 3) continue
      visible = true
      if (cited.has(source.id) || node.seq < verifyBefore) add(source.id, words)
    }
  }
  if (!candidates.length && !visible) return
  // Several pieces of the same block can support a single distinctive fact.
  // Require three distinctive terms in the same sentence and decline ambiguous ties.
  const scores = new Map<string, { score: number; passages: Map<string, Passage> }>()
  for (const { block, passage, words } of candidates) {
    const score = words.filter((word) => (frequency.get(word)?.size ?? 0) <= 2).length
    if (score < 3) continue
    const group = scores.get(block) ?? { score, passages: new Map<string, Passage>() }
    group.score = Math.max(score, group.score)
    group.passages.set(passage.ref, passage)
    scores.set(block, group)
  }
  const best = [...scores.values()].sort((a, b) => b.score - a.score)
  const ambiguous = best[2] && best[2].score === best[1]?.score
  return { visible, groups: ambiguous ? [] : best.slice(0, 2).map(({ passages }) => [...passages.values()]) }
}

// Bound optional guidance to eight citations total. Each range describes a
// separate selection. Showing an interval never authorizes reading across it.
function passageHint(passages: Passage[], limit: number, requested: Set<string>) {
  passages.sort((a, b) => a.bytes[0] - b.bytes[0])
  const next = passages.findIndex(({ ref }) => !requested.has(ref))
  if (next < 0) return ''
  if (passages.length === 1 && passages[0]) return `[${passages[0].ref}]`
  const start = Math.max(0, next - limit + 1)
  const selected = passages.slice(start, start + limit)
  const parts: string[] = []
  if (start) parts.push('(earlier requested)')
  let end: number | undefined
  for (const { ref, bytes } of selected) {
    const [lo, hi] = bytes
    if (end !== undefined && end !== lo) parts.push(end < lo ? '(gap)' : '(overlap)')
    parts.push(`${requested.has(ref) ? '(requested)' : `[${ref}]`} ${lo}..${hi}`)
    end = Math.max(end ?? 0, hi)
  }
  if (passages.length > start + limit) parts.push('(more omitted)')
  return parts.join(' ')
}

function readReply(result: ToolResult): RefReply | undefined {
  const first = result.content[0]
  if (result.content.length !== 1 || first?.type !== 'text' || first.text.length > 65536) return
  try {
    return JSON.parse(first.text)
  } catch {
    return
  }
}

// Only use the numeric progress of a version-bound snapshot. A receipt's
// wording, cursor and version must never be interpolated into a trusted note.
function snapshotPage(s: SessionImpl, result: ToolResult, ref: string, offset: number) {
  const page = readReply(result)
  const entry = s.d.log.contextRef(s.lane, ref)
  if (
    !entry ||
    page?.ok !== true ||
    page.freshness !== 'historical' ||
    page.requested !== ref ||
    page.resolvedRef !== ref ||
    page.version !== entry.version ||
    page.spanSha !== entry.spanSha ||
    page.spanBytes !== entry.byteBounds[1] - entry.byteBounds[0] ||
    !isBytes(page.pageBounds)
  )
    return
  const [lo, hi] = page.pageBounds
  if (
    lo !== offset ||
    hi <= lo ||
    hi > page.spanBytes ||
    typeof page.text !== 'string' ||
    Buffer.byteLength(page.text) !== hi - lo ||
    page.lastPage !== (hi === page.spanBytes) ||
    (page.lastPage ? page.cursor !== null : typeof page.cursor !== 'string' || !page.cursor)
  )
    return
  return { ref, start: lo, end: hi, size: page.spanBytes, cursor: page.cursor }
}

/** Suggest only visible citations tied to the owner's question. Keep a pending
 * page separate from discovery. A failed read never authorizes a substitute. */
export function referenceGuidance(
  s: SessionImpl,
  history: ContextHistory,
  surface: readonly SurfaceNode[],
  trigger: number,
  afterMiss: boolean,
  readerKey: string,
  deferred: boolean,
) {
  const input = surface.find((n) => n.seq === trigger && n.kind === 'user')?.event
  if (input?.origin !== 'principal' || input.actor.role !== 'owner' || input.trust !== 'trusted') return
  const { kind, system, content } = input.data as UserMessage
  const block = content[0]
  if (
    system ||
    kind === 'runtime_context' ||
    content.length !== 1 ||
    block?.type !== 'text' ||
    block.reference ||
    block.text.length > 2048 ||
    /\br1\.[a-z0-9]+\.\d+\b/iu.test(block.text)
  )
    return
  const verify = asksForSource(block.text)
  if (deferred && !verify) return
  const describe = confirmedDescribes(s)?.get('session_ref_read')
  let loaded = false
  const requested = new Set<string>()
  let repeated = false
  let missing: 'page' | 'reference' | undefined
  let page: ReturnType<typeof snapshotPage>
  const prefix = 'History guidance. '
  for (const node of surface) {
    if (node.seq <= trigger || node.kind !== 'tool_result') continue
    const callSeq = node.event.sourceEventSeqs?.[0]
    if (!callSeq || callSeq <= trigger || callSeq >= node.seq || node.event.sourceEventSeqs?.length !== 1)
      return
    if (afterMiss) {
      if (!['tool:tool_describe', 'tool:session_search', 'tool:session_recall'].includes(node.event.origin))
        return
      continue
    }
    if (callSeq === describe) {
      loaded = true
      continue
    }
    const result = node.event.data as ToolResult
    if (
      node.event.origin !== 'tool:session_ref_read' ||
      result.partial ||
      result.interrupted ||
      result.cancelledBy ||
      result.transformedBy
    )
      return
    const call = history.rows.get(callSeq)
    if (call?.origin.incarnation !== history.incarnation || !hasTrustedToolCallProvenance(call.event)) return
    const header = callHeader(history, call.event)
    if (
      !header?.some((d) => d.decision === 'auth-epoch' && d.reason === history.authEpoch) ||
      !header.some((d) => d.decision === 'offered-definition' && d.reason === readerKey)
    )
      return
    const { name, args, toolUseId } = call.event.data as ToolCall
    if (name !== 'session_ref_read' || toolUseId !== result.toolUseId) return
    const input = args as { ref?: unknown; mode?: unknown; cursor?: unknown }
    if (input?.cursor !== undefined) {
      if (!page?.cursor || page.cursor !== input.cursor) return
      // A failed continuation proves nothing about adjacent references.
      // Keep the owner aware of the gap without repeating the opaque cursor.
      if (result.isError === true) {
        missing = 'page'
        page = undefined
        continue
      }
      if (result.isError !== false) return
      page = snapshotPage(s, result, page.ref, page.end)
      if (!page) return
      repeated = false
      continue
    }
    if (input?.mode !== 'snapshot' || !isShortRef(input.ref)) return
    if (result.isError !== false) {
      const failure = readReply(result)
      if (result.isError !== true || failure?.ok !== false || failure.code !== 'NOT_FOUND') return
      missing = 'reference'
      page = undefined
      continue
    }
    repeated = requested.has(input.ref)
    requested.add(input.ref)
    page = snapshotPage(s, result, input.ref, 0)
    missing = undefined
  }
  if (missing)
    return {
      prefix,
      text:
        (missing === 'page' ? 'The snapshot is incomplete.' : 'The reference was not found.') +
        ' Do not guess neighboring numbers. Use only a relevant reference already supplied in this conversation. Check visible evidence and later corrections. Explain any remaining gap.',
    }
  const first = !afterMiss && !loaded && !requested.size
  if (first && !verify) return
  if (page?.cursor) {
    if (page.start) return // A second page can exhaust the read budget before the span ends.
    return {
      prefix,
      text: `The latest snapshot covers UTF-8 bytes 0..${page.end} of ${page.size}. If more is needed, pass only the returned cursor to session_ref_read. Omit ref, mode and expectedVersion.`,
    }
  }
  const match = matchingReferences(history, surface, block.text, verify ? trigger : 0)
  if (!match) return
  const matches = match.groups
  if (first && !matches.length) return
  if (!matches.length && match.visible)
    return {
      prefix,
      text: 'The wording matches an original user passage already quoted here. Check that passage and later corrections. Do not substitute an unrelated citation for missing evidence.',
    }
  if (!matches.length && (afterMiss || (loaded && requested.size === 1 && !repeated))) return
  const limit = matches.length === 1 ? 8 : 4
  const remaining = matches.map((group) => passageHint(group, limit, requested)).filter(Boolean)
  if (deferred && remaining.length)
    return {
      prefix,
      text:
        'Matching citations by wording ' +
        remaining.join(' ') +
        '. Check later corrections. For verification, load session_ref_read with tool_describe and open the relevant snapshot.',
    }
  if (!remaining.length && (repeated || requested.size > 1)) {
    const progress = repeated
      ? 'The same snapshot was requested again.'
      : `${requested.size} distinct citations requested in this turn.`
    return {
      prefix,
      text: `${progress} Continue for a specific verification or a new lead. If recent reads added no relevant evidence, stop scanning, answer from supported facts and state the gap.`,
    }
  }
  if (remaining.length && matches.some((group) => group.length > 1))
    return {
      prefix,
      text: `Possible citations by wording. Each line shows one source block (UTF-8 bytes, end exclusive).\n${remaining.join('\n')}\nCheck later corrections first. Read needed snapshots separately. Each citation has its own version and page offsets. Keep gaps explicit.`,
    }
  const text = !matches.length
    ? 'No clear wording match among the visible citations. They cover selected passages only. Use visible messages and later corrections when sufficient. If evidence is missing, open a specific lead or report the gap. Avoid scanning unrelated citations.'
    : remaining.length
      ? `Possible citation by wording ${remaining.join(' ')}. Check visible corrections first. For missing evidence or explicit verification, read the relevant snapshot in this branch.`
      : 'Check the passage already read against visible corrections. Continue only for a specific missing detail.'
  return { prefix, text }
}
