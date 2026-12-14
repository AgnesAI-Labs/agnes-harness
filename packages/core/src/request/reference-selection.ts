import { type Bytes, isBytes, isShortRef } from '@agnes/core-common/context-pipeline'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { UserMessage } from '@agnes/protocol'
import { isHarnessNote } from '@agnes/protocol'
import { sourceParts } from '../execution/turn/summary-origin.js'
import type { ContextHistory } from './context-history.js'
import { sanitize } from './envelope.js'
import { promptProse } from './note-language.js'
import { terms } from './rank-entries.js'
import { citationBlock, verifiedQuotes } from './structured-history.js'
export type Passage = { ref: string; bytes: Bytes }

// Match only questions about the conversation itself. An ordinary instruction
// to continue working must not grow a new copy of its history on every step.
export const conversation =
  /\b(?:past|previous|earlier|prior)\s+(?:chats?|conversations?|discussions?|messages?|answers?|replies|notes?)\b|\b(?:our|my) chat history\b|(?:之前|先前|上次|前面|历史)(?:的|提到的)?(?:对话|记录|聊天|讨论|消息|回复|回答)|(?:我|我们)(?:上次|之前|先前)(?:提过|说过|讨论)/iu

// A heading introducing the question carries no evidence about its subject.
export function questionText(text: string) {
  return text
    .match(/[^.。!?！？]+[?？]/gu)
    ?.map((part) => part.replace(/^\s*(?:question|query|问题|提问)\s*[:：]/iu, ''))
    .join(' ')
}

// Keep the whole identifier. Word overlap alone cannot distinguish revisions
// that share a prefix but differ in a numeric suffix.
export function sourceIdentifiers(text: string) {
  const ids = new Set<string>()
  for (const [token] of text.matchAll(/\b[A-Za-z0-9][A-Za-z0-9_-]{3,62}[A-Za-z0-9]\b/gu))
    if (/[a-z]/iu.test(token) && (/[0-9]/u.test(token) || /[a-z][_-][a-z]/iu.test(token))) ids.add(token)
  return ids
}

// The owner may be translating somebody else's request for citations.
export function asksForSource(text: string) {
  const prose = promptProse(text)
    .replace(/^\s*>[^\n]*/gmu, ' ')
    .replace(/"[^"]*"|“[^”]*”|「[^」]*」|‘[^’]*’|(?:^|\s)'[^'\n]*'/gu, ' ')
  if (
    /\b(?:(?:only use|use only|based only on) (?:the )?(?:summary(?!(?:'s|\s+and\s+its)?\s+references?\b)|visible messages)|without tools|no tools)\b|(?:只|仅)(?:凭|用|看|根据)(?:当前|现有)?(?:摘要(?!(?:中|里|内|提供)?的?引用)|可见消息)|(?:不要|禁止|请勿)(?:使用工具|(?:检索|回查)(?!\s*(?:其他|其余|别处|额外|外部)))/iu.test(
      prose,
    )
  )
    return false
  if (
    /\b(?:do not|don't|never|no|without)\s+(?:cite|verify|citations?|references?|use (?:any )?tools|(?:search|look up)(?!\s+(?:(?:the|any)\s+)?(?:other|elsewhere|outside|external|additional|broader)\b))\b|(?:不必|不要|无需|不用|请勿|不需要)(?:引用|核对|给出出处|提供出处)/iu.test(
      prose,
    )
  )
    return false
  return /\b(?:cite|(?:include|give|provide) citations?|verify the original|exact wording)\b|引用原文|给出出处|核对原文|提供出处|原话/iu.test(
    prose,
  )
}

/** Match wording already in the request, never hidden originals or tool output. */
export function matchingReferences(
  history: ContextHistory,
  surface: readonly SurfaceNode[],
  query: string,
  verifyBefore: number,
  opened?: string,
) {
  // A question can be surrounded by formatting or procedural instructions. Keep those
  // separate so generic words in a preamble do not steer source selection.
  const textQuery = sanitize(query)
  const wanted = terms(questionText(textQuery) ?? textQuery)
  const overlap = (text: string) =>
    [...terms(text)].filter((word) => word.length > 1 && /\p{L}/u.test(word) && wanted.has(word))
  // Index by the verified physical block. A citation slot or a repeated
  // summary claim is not an independent piece of evidence.
  type Hit = Passage & { overlap: number }
  type Candidate = { words: Set<string>; passages: Map<string, Hit> }
  const candidates = new Map<string, Candidate>()
  const frequency = new Map<string, number>()
  const adjacent: Passage[] = []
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
    const sources = new Map(summary.sourceBlocks.map((source) => [source.id, source]))
    const add = (id: number, words: string[]) => {
      const ref = refs.get(id)
      const source = sources.get(id)
      if (!isShortRef(ref) || !source || !isBytes(source.bytes)) return
      if (!words.length) return
      const block = citationBlock(source)
      const group = candidates.get(block) ?? {
        words: new Set<string>(),
        passages: new Map<string, Hit>(),
      }
      const previous = group.passages.get(ref)
      if (!previous || words.length > previous.overlap)
        group.passages.set(ref, { ref, bytes: source.bytes, overlap: words.length })
      for (const word of words) {
        if (group.words.has(word)) continue
        group.words.add(word)
        frequency.set(word, (frequency.get(word) ?? 0) + 1)
      }
      candidates.set(block, group)
    }
    const text = sanitize(summary.modelBlock.text).replace(
      /([.!?。！？])([ \t]*(?:\[\d+\][ \t]*)+)/gu,
      '$2$1',
    )
    for (const sentence of text.split(/[\n。！？]+|[.!?](?:\s+|$)/u)) {
      const words = overlap(sentence.replace(/\[\d+\]/gu, ' '))
      for (const match of sentence.matchAll(/\[(\d+)\]/gu)) {
        const id = Number(match[1])
        // Only a full matching claim can link arbitrary model text to a
        // source. Fragments may combine below only for exact user quotes.
        if (marked.has(id) && words.length >= 3) add(id, words)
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
    const anchor =
      opened && node.seq < verifyBefore
        ? sources.get(summary.refTable.find((m) => m.ref === opened)?.source ?? -1)
        : undefined
    for (const { source, text, exactOwner } of verifiedQuotes(history, node.seq - 1, quotes, sources)) {
      if (!exactOwner || sanitize(text) !== text) continue
      // Adjacency is physical, never inferred from an issuance slot. Only
      // offer another independently verified quote touching the opened one.
      if (
        anchor?.purpose === 'owner-task' &&
        (source.bytes[1] === anchor.bytes[0] || source.bytes[0] === anchor.bytes[1]) &&
        citationBlock(source) === citationBlock(anchor)
      ) {
        const ref = refs.get(source.id)
        if (isShortRef(ref) && isBytes(source.bytes)) adjacent.push({ ref, bytes: source.bytes })
      }
      const words = overlap(text)
      if (words.length >= 3) visible = true
      if (node.seq < verifyBefore || (words.length >= 3 && marked.has(source.id))) add(source.id, words)
    }
  }
  // Rarer clues contribute more. Sum in frequency order so equally
  // supported sources tie regardless of their original word order.
  const best = [...candidates.values()]
    .filter(({ words }) => words.size >= 3)
    .map(({ words, passages }) => ({
      score: [...words]
        .map((term) => frequency.get(term)!)
        .sort((a, b) => a - b)
        .reduce((n, count) => n + 1 / count, 0),
      coverage: words.size,
      passages,
    }))
    .sort((a, b) => b.score - a.score)
  const selected = best.slice(0, 2).filter(({ score }) => score !== best[2]?.score)
  // Choose the shortlist before checking progress. Reading one result must
  // not start an endless walk through weaker matches in the same block.
  const groups = selected.map(({ passages }) =>
    [...passages.values()].sort((a, b) => b.overlap - a.overlap || a.bytes[0] - b.bytes[0]),
  )
  // A new, uncompressed correction may contain more of the requested detail
  // than an older summary. Do not present a weaker match as its citation.
  const strongest = Math.max(2, ...selected.map((s) => s.coverage))
  if (verifyBefore && wanted.size > strongest) {
    let room = 32_768
    for (let i = surface.length - 1; i >= 0 && room > 0; i--) {
      const node = surface[i]!
      const event = node.event
      if (
        node.seq >= verifyBefore ||
        node.kind !== 'user' ||
        event.origin !== 'principal' ||
        event.actor.role !== 'owner' ||
        event.trust !== 'trusted'
      )
        continue
      const data = event.data as UserMessage
      if (data.system || isHarnessNote(data.kind)) continue
      for (const [index, block] of data.content.entries()) {
        if (block.type !== 'text' || block.reference) continue
        room -= block.text.length
        if (room < 0) break
        // A forwarded quotation or a repeated question is not an owner correction.
        for (const { purpose, text } of sourceParts(event, index, block.text)) {
          if (
            purpose === 'owner-task' &&
            !/[?？]\s*$/u.test(text) &&
            overlap(sanitize(text)).length > strongest &&
            !asksForSource(text)
          )
            return { visible, groups, inView: true, adjacent: [], wanted, strongest }
        }
      }
    }
  }
  return { visible, groups, inView: false, adjacent, wanted, strongest }
}
