import type { DatabaseSync } from 'node:sqlite'
import { type ProjectionInput, physicalProjectionHash } from './ledger.js'
import type { HistoryView } from './recall.js'
import { HISTORY_TEXT_MAX, type TextBlock } from './text.js'
import type { HistoryItem, HistoryPage, HistoryQuery, HistoryRow } from './types.js'

type SourceText = TextBlock & { block: number }
type Passage = { digest: string; blocks: SourceText[] }
type Captured = {
  view: HistoryView
  keys: ReadonlyMap<number, string>
  passages: Map<string, Passage>
  openings: Set<string>
}

export type PhysicalOwner = (view: HistoryView, seq: number) => string | undefined
const MAX_BLOCKS = 128
const MAX_OPENINGS = 128
const CONTEXT = 80

function userText(e: ProjectionInput) {
  if (e.type !== 'user/message' || e.origin !== 'principal' || e.trust !== 'trusted') return
  const message = e.data as { system?: unknown; kind?: unknown; content?: unknown }
  if (
    message?.system !== undefined ||
    (message?.kind !== undefined &&
      message.kind !== 'prompt' &&
      message.kind !== 'steer' &&
      message.kind !== 'follow_up') ||
    !Array.isArray(message?.content)
  )
    return
  if (message.content.length > MAX_BLOCKS) return 'limited'
  const blocks = new Map<object, SourceText>()
  for (const [index, block] of message.content.entries()) {
    if (block?.type !== 'text' || block.reference !== undefined || typeof block.text !== 'string') continue
    if (!block.text) continue
    blocks.set(block, { text: block.text, indexed: 0, block: index })
  }
  return blocks
}

function excerpt(text: string, match: RegExpExecArray, block?: number) {
  const end = match.index + match[0].length
  let lo = Math.max(0, match.index - CONTEXT)
  let hi = Math.min(text.length, end + CONTEXT)
  // The JS offsets are UTF-16 code units. Never bisect a supplementary character.
  if (lo && /[\uDC00-\uDFFF]/u.test(text[lo] ?? '')) lo--
  if (hi < text.length && /[\uDC00-\uDFFF]/u.test(text[hi] ?? '')) hi++
  // An original text range must be reproducible without guessing which
  // brackets or ellipses were supplied by the index.
  if (block !== undefined) {
    const snippet = text.slice(lo, hi)
    const startByte = Buffer.byteLength(text.slice(0, lo))
    return { snippet, sourceSpan: { block, startByte, endByte: startByte + Buffer.byteLength(snippet) } }
  }
  const snippet =
    (lo ? '…' : '') +
    text.slice(lo, match.index) +
    '[' +
    match[0] +
    ']' +
    text.slice(end, hi) +
    (hi < text.length ? '…' : '')
  return { snippet }
}

// Preserve the indexed excerpt when present. For one current-session event,
// reserve the other end of the same two-excerpt budget for the last mention.
function matchingExcerpts(
  blocks: SourceText[],
  phrase: RegExp,
  width: number,
  mode: 'single' | 'focused' | 'ranked',
  indexed?: HistoryItem,
) {
  let first: Pick<HistoryItem, 'snippet' | 'sourceSpan'> | undefined = indexed
  let last: RegExpExecArray | undefined
  let lastText = ''
  let uncovered: { block: number; start: number } | undefined
  let omitted = false
  for (const { text, indexed: offset, block } of blocks) {
    let shownThrough = 0
    phrase.lastIndex = Math.max(0, offset - width + 1)
    for (let match = phrase.exec(text); match; match = phrase.exec(text)) {
      if (!first) {
        first = excerpt(text, match, mode === 'ranked' ? block : undefined)
        if (mode === 'single') return { part: first, omitted }
        shownThrough = phrase.lastIndex + CONTEXT
        if (shownThrough >= text.length) break
      } else {
        // A nearby repeat can still be visible in either excerpt.
        if (phrase.lastIndex > shownThrough) {
          uncovered ??= { block, start: match.index }
          omitted = uncovered.block !== block || uncovered.start < match.index - CONTEXT
          last = match
          lastText = text
        }
      }
    }
  }
  if (!first || (first === indexed && !last)) return
  if (!last) return { part: first, omitted }
  const tail = excerpt(lastText, last).snippet
  const label = omitted ? 'later match (intervening matches omitted)' : 'additional match'
  return { part: { snippet: `${first.snippet}\n${label}: ${tail}` }, omitted }
}

export const RANKED_EVENT_HITS =
  'SELECT sessionId, seq, ts, type, text, snippet, title, workspace, priority, score, width FROM (SELECT *, row_number() OVER (PARTITION BY priority ORDER BY seq DESC) AS newest, row_number() OVER (PARTITION BY priority ORDER BY seq ASC) AS oldest FROM hits) WHERE priority > 0 OR newest <= ? OR oldest = 1'

/** Lives for one Host search. Keep only bounded references to the already verified
 * text blocks, never a second index or an additional pass over the ledger. */
export class SearchPassages {
  private readonly captured: Captured[] = []
  private blocksLeft = MAX_BLOCKS
  private unitsLeft = 1024 * 1024
  private limited = false
  private input: { turn: number; text: string } | undefined

  // Only prioritize the unpaged current-session tool. Input wording is a
  // presentation cue, never permission to read another row.
  eventRanking(request: HistoryQuery, params: (number | string)[]) {
    if (
      request.eventTurn === undefined ||
      request.cursor ||
      request.seq !== undefined ||
      !request.sessionId ||
      request.beforeSeq !== undefined ||
      request.omitSelf ||
      !/[\p{L}\p{N}]/u.test(request.query) ||
      request.sessionId !== this.caller.session ||
      request.access.kind !== 'caller' ||
      request.access.self !== request.sessionId ||
      request.access.workspace !== this.caller.workspace
    )
      return
    params.unshift(this.input?.turn === request.eventTurn ? this.input.text : '')
    return `CASE WHEN e.type='inbox' THEN 3 WHEN e.derived=1 THEN 2
      WHEN e.type='user/message' AND e.truncated=0 AND e.text=? THEN 1 ELSE 0 END`
  }

  constructor(private readonly caller: HistoryView) {}

  async project(view: HistoryView) {
    const passages = new Map<string, Passage>()
    const openings = new Set<string>()
    let pending: string | null | undefined
    const keys = await view.projectAuthorized((event) => {
      const coverage = userText(event)
      // Follow verified lane boundaries, not arithmetic on event numbers.
      // Ignore ambiguous, multi-block or truncated inputs and subsequent steers.
      if (view === this.caller) {
        if (
          event.type === 'user/message' &&
          !['context', 'notice'].includes((event.data as { kind?: string })?.kind ?? '')
        ) {
          this.input = undefined
          const body = event.data as { content?: unknown[]; kind?: string }
          const text =
            coverage &&
            coverage !== 'limited' &&
            body?.content?.length === 1 &&
            (body.kind === undefined || body.kind === 'prompt')
              ? coverage.values().next().value?.text
              : undefined
          pending = pending === undefined && text && text.length < HISTORY_TEXT_MAX ? text.trim() : null
        } else if (
          event.type === 'turn/start' ||
          event.type === 'turn/end' ||
          event.type === 'session/start'
        ) {
          const data = event.data as { turn?: number; trigger?: string }
          this.input =
            event.type === 'turn/start' &&
            event.origin === 'system' &&
            event.trust === 'trusted' &&
            data?.trigger === 'prompt' &&
            data.turn &&
            pending
              ? { turn: data.turn, text: pending }
              : undefined
          pending = undefined
        }
      }
      const digest = physicalProjectionHash(event, coverage === 'limited' ? undefined : coverage)
      if (view === this.caller && event.type === 'x/core/compaction-begin') {
        if (openings.size < MAX_OPENINGS) openings.add(digest)
        else this.limited = true
      }
      if (!coverage) return digest
      if (coverage === 'limited') {
        this.limited = true
        return digest
      }
      const blocks = [...coverage.values()].filter((block) => block.indexed < block.text.length)
      if (!blocks.length) return digest
      const size = blocks.reduce((total, block) => total + block.text.length, 0)
      if (size > this.unitsLeft || blocks.length > this.blocksLeft) {
        this.limited = true
        return digest
      }
      this.blocksLeft -= blocks.length
      this.unitsLeft -= size
      // Equal prefixes can have the same projection hash. Host binds our unique
      // per-view token to the actual sequence, even across gaps and nested forks.
      const token = `@${passages.size}`
      passages.set(token, { digest, blocks })
      return token
    })
    if (!passages.size) return keys
    this.captured.push({ view, keys, passages, openings })
    return {
      get(seq: number) {
        const token = keys.get(seq)
        return token && (passages.get(token)?.digest ?? token)
      },
    }
  }

  search(
    db: DatabaseSync,
    owner: PhysicalOwner,
    query: string,
    where: string,
    params: (string | number)[],
    grouped: boolean,
    limit: number,
    current?: { seq: number | undefined; indexed: readonly HistoryItem[] },
  ) {
    const items: HistoryItem[] = []
    const coords: [string, number][] = []
    const edges: [string, number][] = []
    const predecessors: [string, number][] = []
    const messages: SourceText[][] = []
    const target = current?.seq
    let truncated = this.limited
    let keysLeft = 8192
    outer: for (const { view, keys, passages, openings } of this.captured) {
      let pending = passages.size
      const selected = target === undefined ? keys : [[target, keys.get(target) ?? ''] as const]
      for (const [seq, key] of selected) {
        if (keysLeft === 0) {
          truncated = true
          break outer
        }
        keysLeft--
        if (grouped && openings.has(key)) {
          // The caller's lane includes the authorized prefix inherited on a fork.
          const source = owner(view, seq)
          if (source) {
            if (edges.length >= 2 * MAX_OPENINGS) truncated = true
            else edges.push([source, seq], [source, seq + 1])
          }
          continue
        }
        const record = passages.get(key)
        if (!record) continue
        const source = owner(view, seq)
        if (source) {
          coords.push([source, seq])
          if (grouped && view === this.caller) predecessors.push([source, seq - 1])
          messages.push(record.blocks)
        }
        pending--
        if (!pending && !(grouped && openings.size)) break
      }
    }
    if (!coords.length) return { items, truncated }
    // Probe (physical session, seq) through the authorized view. The same
    // compacted-originals filter as FTS needs opening/replacement pairs and
    // the predecessor of each candidate. Bound its joins to these rows too.
    const count = coords.length
    coords.push(...predecessors, ...edges)
    const rows = db
      .prepare(`WITH docs AS MATERIALIZED (
      SELECT j.key AS idx, e.session_id, e.seq, e.type, e.ts, e.lane, e.sources, e.derived
      FROM json_each(?) j CROSS JOIN temp.docs e
      ON e.history_origin=json_extract(j.value,'$[0]') AND e.seq=json_extract(j.value,'$[1]')
      )
      SELECT e.idx, e.session_id AS sessionId, e.seq, e.type, e.ts, s.title, s.workspace FROM docs e
      JOIN sessions s ON s.session_id=e.session_id
      WHERE e.idx < ? AND e.type='user/message' AND e.seq>=1 AND ${where}
      ORDER BY e.ts,e.session_id,e.seq`)
      .all(JSON.stringify(coords), count, ...params) as (HistoryRow & { idx: number })[]
    // A verified capture includes every eligible block in that event.
    if (target !== undefined && rows.length) truncated = false
    const phrase = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
    const seen = new Set<string>()
    const mode = !current ? 'single' : current.seq === undefined ? 'ranked' : 'focused'
    for (const { idx, ...row } of rows) {
      if (grouped && seen.has(row.sessionId)) continue
      const indexed = current?.indexed.find(
        (item) => item.seq === row.seq && item.sessionId === row.sessionId,
      )
      const match = matchingExcerpts(messages[idx] ?? [], phrase, query.length, mode, indexed)
      if (!match) continue
      if (match.omitted) truncated = true
      if (items.length >= limit) return { items, truncated: true }
      items.push({ ...row, ...match.part })
      seen.add(row.sessionId)
    }
    return { items, truncated }
  }
}

// This tool returns one bounded page, with no cursor. The physical view
// resolves each sequence in its single session and lane to one owner.
export function eventPage(
  items: HistoryItem[],
  rows: readonly { priority: number }[] | undefined,
  deep: Pick<HistoryPage, 'items' | 'truncated'>,
  limit: number,
  generation: number,
): HistoryPage {
  // A focused search has at most one event. Its deep hit already includes
  // any indexed excerpt, and the result keeps its ungrouped presentation.
  if (!rows) return { items: deep.items.length ? deep.items : items, truncated: deep.truncated, generation }
  const groups = ['events', 'wording', 'derived', 'inbox'] as const
  const sources = new Map<number, HistoryItem>()
  const rest: HistoryItem[] = []
  for (const [i, item] of items.entries()) {
    item.group = groups[rows[i]!.priority]!
    if (item.group === 'events') sources.set(item.seq!, item)
    else rest.push(item)
  }
  for (const item of deep.items)
    if (item.seq !== undefined) sources.set(item.seq, { ...item, group: 'events' })
  // Show the source and recent updates together. Order never asserts which one is current.
  const events = [...sources.values()].sort((a, b) => a.seq! - b.seq!)
  const truncated = deep.truncated || events.length + rest.length > limit
  if (events.length > limit) events.splice(1, events.length - limit)
  return { items: [...events, ...rest].slice(0, limit), truncated, generation }
}
