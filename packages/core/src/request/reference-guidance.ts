import { isShortRef } from '@agnes/core-common/context-pipeline'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { UserMessage } from '@agnes/protocol'
import { confirmedDescribes } from '../execution/turn/tool-disclosure.js'
import type { SessionImpl } from '../step/session.js'
import type { ContextHistory } from './context-history.js'
import { sanitize } from './envelope.js'
import { terms } from './rank-entries.js'

/** Only compare the visible cited sentences. Never consult original source blocks, tool
 * output, or text outside the selected surface. Only issued identifiers can leave here. */
function matchingReferences(history: ContextHistory, surface: readonly SurfaceNode[], query: string) {
  // A question can be surrounded by formatting or procedural instructions. Keep those
  // separate so generic words in a preamble do not steer source selection.
  const textQuery = sanitize(query)
  const questions = textQuery.match(/[^.。!?！？]+[?？]/gu)
  const wanted = terms(questions?.join(' ') ?? textQuery)
  const candidates: { ref: string; words: string[] }[] = []
  const frequency = new Map<string, Set<string>>()
  let remaining = 32_768
  for (const node of surface) {
    if (node.kind !== 'summary') continue
    const summary = history.summaries.get(node.seq)?.summary
    if (!summary?.refTable.length) continue
    remaining -= summary.modelBlock.text.length
    if (remaining < 0) return
    const refs = new Map(summary.refTable.map((entry) => [entry.source, entry.ref]))
    const text = sanitize(summary.modelBlock.text).replace(
      /([.!?。！？])([ \t]*(?:\[\d+\][ \t]*)+)/gu,
      '$2$1',
    )
    for (const sentence of text.split(/[\n。！？]+|[.!?](?:\s+|$)/u)) {
      const words = [...terms(sentence.replace(/\[\d+\]/gu, ' '))].filter(
        (word) => word.length > 1 && /\p{L}/u.test(word) && wanted.has(word),
      )
      for (const match of sentence.matchAll(/\[(\d+)\]/gu)) {
        const ref = refs.get(Number(match[1]))
        if (!ref || !isShortRef(ref)) continue
        candidates.push({ ref, words })
        for (const word of words) {
          const seen = frequency.get(word) ?? new Set<string>()
          seen.add(ref)
          frequency.set(word, seen)
        }
      }
    }
  }
  if (!candidates.length) return
  // Generic terms shared by many references cannot distinguish the requested fact.
  // Require three distinctive terms in the same sentence and decline ambiguous ties.
  const scores = new Map<string, number>()
  for (const { ref, words } of candidates) {
    const score = words.filter((word) => (frequency.get(word)?.size ?? 0) <= 2).length
    if (score >= 3) scores.set(ref, Math.max(score, scores.get(ref) ?? 0))
  }
  const best = [...scores].sort((a, b) => b[1] - a[1])
  if (best[2] && best[2][1] === best[1]?.[1]) return []
  return best.slice(0, 2).map(([ref]) => ref)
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
  if (!input || input.origin !== 'principal' || input.actor.role !== 'owner' || input.trust !== 'trusted')
    return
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
    if (
      node.event.origin !== 'tool:session_ref_read' ||
      read ||
      (node.event.data as { isError: boolean }).isError
    )
      return
    const call = history.rows.get(callSeq)?.event
    if (call?.type !== 'tool/call' || call.origin !== 'model') return
    read = (call.data as { args?: { ref?: string } }).args?.ref
    if (!read || !isShortRef(read)) return
  }
  if (!afterMiss && !loaded && !read) return
  const matches = matchingReferences(history, surface, block.text)
  if (!matches || (!matches.length && (afterMiss || (loaded && read)))) return
  const remaining = matches.filter((ref) => ref !== read)
  const text = !matches.length
    ? 'No clear wording match among the visible citations. They cover selected passages only. Use visible messages and later corrections when sufficient. If evidence is missing, open a specific lead or report the gap. Avoid scanning unrelated citations.'
    : remaining.length
      ? `Possible citation by wording ${remaining.map((ref) => '[' + ref + ']').join(' ')}. Check visible corrections first. For missing evidence or explicit verification, read the relevant snapshot in this branch.`
      : 'Check the passage already read against visible corrections. Continue only for a specific missing detail.'
  return { prefix: 'History guidance. ', text }
}
