import { type Bytes, isBytes, isShortRef } from '@agnes/core-common/context-pipeline'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ToolCall, ToolResult, UserMessage } from '@agnes/protocol'
import { confirmedDescribes } from '../execution/turn/tool-disclosure.js'
import type { SessionImpl } from '../step/session.js'
import type { ContextHistory } from './context-history.js'
import { sanitize } from './envelope.js'
import { terms } from './rank-entries.js'
import { citationBlock } from './structured-history.js'

type Passage = { ref: string; bytes: Bytes }

/** Match only visible cited sentences. The verified companion binds each issued
 * span to its physical block. Never look up original text or inspect tool output. */
function matchingReferences(history: ContextHistory, surface: readonly SurfaceNode[], query: string) {
  // A question can be surrounded by formatting or procedural instructions. Keep those
  // separate so generic words in a preamble do not steer source selection.
  const textQuery = sanitize(query)
  const questions = textQuery.match(/[^.。!?！？]+[?？]/gu)
  const wanted = terms(questions?.join(' ') ?? textQuery)
  const candidates: { block: string; passage: Passage; words: string[] }[] = []
  const frequency = new Map<string, Set<string>>()
  let remaining = 32_768
  for (const node of surface) {
    if (node.kind !== 'summary') continue
    const summary = history.summaries.get(node.seq)?.summary
    if (!summary?.refTable.length) continue
    remaining -= summary.modelBlock.text.length
    if (remaining < 0) return
    const refs = new Map(summary.refTable.map((entry) => [entry.source, entry.ref]))
    const marked = new Set(summary.modelBlock.markers)
    const sources = new Map(summary.sourceBlocks.map((source) => [source.id, source]))
    const text = sanitize(summary.modelBlock.text).replace(
      /([.!?。！？])([ \t]*(?:\[\d+\][ \t]*)+)/gu,
      '$2$1',
    )
    for (const sentence of text.split(/[\n。！？]+|[.!?](?:\s+|$)/u)) {
      const words = [...terms(sentence.replace(/\[\d+\]/gu, ' '))].filter(
        (word) => word.length > 1 && /\p{L}/u.test(word) && wanted.has(word),
      )
      for (const match of sentence.matchAll(/\[(\d+)\]/gu)) {
        const id = Number(match[1])
        const ref = refs.get(id)
        const source = sources.get(id)
        if (!marked.has(id) || !isShortRef(ref) || !source || !isBytes(source.bytes)) continue
        // Slots are local to a view and issued in citation order. Neither slot
        // proximity nor the per-span version identifies a shared original.
        const block = citationBlock(source)
        candidates.push({ block, passage: { ref, bytes: source.bytes }, words })
        for (const word of words) {
          const seen = frequency.get(word) ?? new Set<string>()
          seen.add(block)
          frequency.set(word, seen)
        }
      }
    }
  }
  if (!candidates.length) return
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
  if (best[2] && best[2].score === best[1]?.score) return []
  return best.slice(0, 2).map(({ passages }) => [...passages.values()])
}

// Bound optional guidance to eight citations total. Each range describes a
// separate selection. Showing an interval never authorizes reading across it.
function passageHint(passages: Passage[], limit: number, read?: string) {
  if (passages.length <= 1) {
    const ref = passages[0]?.ref
    return ref && ref !== read ? `[${ref}]` : ''
  }
  const selected = passages.sort((a, b) => a.bytes[0] - b.bytes[0]).slice(0, limit)
  const parts: string[] = []
  let end: number | undefined
  for (const { ref, bytes } of selected) {
    const [lo, hi] = bytes
    if (end !== undefined && end !== lo) parts.push(end < lo ? '(gap)' : '(overlap)')
    parts.push(`${ref === read ? '(requested)' : `[${ref}]`} ${lo}..${hi}`)
    end = Math.max(end ?? 0, hi)
  }
  if (passages.length > limit) parts.push('(more omitted)')
  return parts.join(' ')
}

/** After a search miss, prefer a visible citation tied to the owner's question.
 * Never suggest a replacement for an explicit ref, a failed read or a later page. */
export function referenceGuidance(
  s: SessionImpl,
  history: ContextHistory,
  surface: readonly SurfaceNode[],
  trigger: number,
  afterMiss: boolean,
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
  const describe = confirmedDescribes(s)?.get('session_ref_read')
  let loaded = false
  let read: string | undefined
  for (const node of surface) {
    if (node.seq <= trigger || node.kind !== 'tool_result') continue
    const callSeq = node.event.sourceEventSeqs?.[0]
    if (!callSeq || callSeq <= trigger) return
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
      read ||
      result.isError !== false ||
      result.partial ||
      result.interrupted ||
      result.cancelledBy ||
      result.transformedBy
    )
      return
    const call = history.rows.get(callSeq)?.event
    if (call?.type !== 'tool/call' || call.origin !== 'model') return
    const { name, args, toolUseId } = call.data as ToolCall
    if (name !== 'session_ref_read' || toolUseId !== result.toolUseId) return
    const page = args as { ref?: unknown; mode?: unknown; cursor?: unknown }
    if (page?.mode !== 'snapshot' || page.cursor !== undefined || !isShortRef(page.ref)) return
    read = page.ref
  }
  if (!afterMiss && !loaded && !read) return
  const matches = matchingReferences(history, surface, block.text)
  if (!matches || (!matches.length && (afterMiss || (loaded && read)))) return
  const limit = matches.length === 1 ? 8 : 4
  const remaining = matches.map((group) => passageHint(group, limit, read)).filter(Boolean)
  if (matches.some((group) => group.length > 1))
    return {
      prefix: 'History guidance. ',
      text: `Possible citations by wording. Each line shows one source block (UTF-8 bytes, end exclusive).\n${remaining.join('\n')}\nCheck later corrections first. Read needed snapshots separately. Each citation has its own version and page offsets. Keep gaps explicit.`,
    }
  const text = !matches.length
    ? 'No clear wording match among the visible citations. They cover selected passages only. Use visible messages and later corrections when sufficient. If evidence is missing, open a specific lead or report the gap. Avoid scanning unrelated citations.'
    : remaining.length
      ? `Possible citation by wording ${remaining.join(' ')}. Check visible corrections first. For missing evidence or explicit verification, read the relevant snapshot in this branch.`
      : 'Check the passage already read against visible corrections. Continue only for a specific missing detail.'
  return { prefix: 'History guidance. ', text }
}
