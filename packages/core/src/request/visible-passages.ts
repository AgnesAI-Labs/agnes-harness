import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ModelRecord, UserMessage } from '@agnes/protocol'
import { changeMarker, classifySource } from '../execution/turn/summary-origin.js'
import type { SessionImpl } from '../step/session.js'
import type { ContextHistory } from './context-history.js'
import { sanitize } from './envelope.js'
import { historyHeadroom } from './history-tools.js'
import { terms } from './rank-entries.js'
import { asksForSource, conversation, questionText } from './reference-selection.js'
import { citationBlock, verifiedQuotes } from './structured-history.js'

function keywords(text: string) {
  const keys = new Set<string>()
  for (const t of terms(text)) {
    if (t.length < 2 || !/\p{L}/u.test(t) || /^(?:did|could|should|many|much|about|tell|please)$/u.test(t))
      continue
    keys.add(/^[a-z]{3,}s$/u.test(t) && !/(?:ss|us|is)$/u.test(t) ? t.slice(0, -1) : t)
  }
  return keys
}

/** Re-emphasize a small set of visible passages without searching the hidden
 * transcript. Gaps, role changes and separate blocks always break a passage. */
export function visiblePassages(
  s: SessionImpl,
  history: ContextHistory,
  surface: readonly SurfaceNode[],
  trigger: number,
  model: ModelRecord,
) {
  const input = surface.find((n) => n.seq === trigger && n.kind === 'user')?.event
  if (!input || input.actor.role !== 'owner' || classifySource(input, 0) !== 'owner-task') return
  const { content } = input.data as UserMessage
  const query = content[0]
  if (content.length !== 1 || query?.type !== 'text' || query.text.length > 2048) return
  const questions = questionText(query.text)
  if (!questions || !conversation.test(query.text) || /\br1\.[a-z0-9]+\.\d+\b/iu.test(query.text)) return
  if (
    /(?:\b(?:ignore|forget|do not use|don't use|without)\b|忽略|忘掉|(?:不要|不用|禁止)(?:参考|使用|回顾))/iu.test(
      query.text,
    )
  )
    return
  const wanted = keywords(questions.replace(conversation, ' '))
  const room = Math.min(2048, historyHeadroom(s, model) - 512)
  if (wanted.size < 2 || room <= 0) return
  const candidates: { seq: number; text: string }[] = []
  // Two incidental words can distract from a more specific question. Keep
  // short corrections even if they don't repeat the whole topic.
  const minimum = wanted.size > 4 ? 3 : 2
  let firstMatch = Infinity
  let budget = 128 * 1024
  function consider(seq: number, text: string) {
    budget -= text.length
    if (budget < 0 || text.length > room || sanitize(text) !== text || asksForSource(text)) return
    if (conversation.test(text) && /[?？]/u.test(text)) return
    const score = [...keywords(text)].filter((key) => wanted.has(key)).length
    if (score >= minimum) firstMatch = Math.min(firstMatch, seq)
    else if (score < 2 && (!score || !changeMarker.test(text))) return
    candidates.push({ seq, text })
  }
  for (const node of surface) {
    if (budget < 0) return
    if (node.seq >= trigger) continue
    const event = node.event
    if (node.kind === 'user' && event.actor.role === 'owner') {
      const { content } = event.data as UserMessage
      for (const [index, block] of content.entries()) {
        if (
          block.type === 'text' &&
          block.text.length <= room &&
          classifySource(event, index) === 'owner-task'
        )
          consider(node.seq, block.text)
      }
    }
    if (node.kind !== 'summary') continue
    const summary = history.summaries.get(node.seq)?.summary
    if (!summary) continue
    const byId = new Map(summary.sourceBlocks.map((b) => [b.id, b]))
    const quotes = summary.coreQuotes.filter((q) => byId.get(q.source)?.purpose === 'owner-task')
    let prior: { block: string; seq: number; end: number; text: string } | undefined
    for (const { source, text, exactOwner } of verifiedQuotes(history, node.seq - 1, quotes, byId)) {
      if (!exactOwner) continue
      const block = citationBlock(source)
      if (prior && prior.block === block && prior.end === source.bytes[0]) {
        prior.text += text
        prior.end = source.bytes[1]!
      } else {
        if (prior) consider(prior.seq, prior.text)
        prior = { block, seq: source.origin.seq, end: source.bytes[1]!, text }
      }
    }
    if (prior) consider(prior.seq, prior.text)
  }
  if (budget < 0 || firstMatch === Infinity) return
  // A terse update need not announce itself as a correction. When the list
  // is crowded, drop only weaker leads before the first strong match. Never
  // promote an old claim by dropping a later match to fit the reminder.
  const focused = candidates.length > 4 ? candidates.filter((c) => c.seq >= firstMatch) : candidates
  if (focused.length > 4) return
  const selected = focused.sort((a, b) => a.seq - b.seq).map((c) => c.text)
  const data = JSON.stringify(selected)
  if (Buffer.byteLength(data) <= room) return data
}
