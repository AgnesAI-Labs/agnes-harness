import type { DatabaseSync } from 'node:sqlite'
import { type ProjectionInput, physicalProjectionHash } from './ledger.js'
import type { HistoryView } from './recall.js'
import type { HistoryItem, HistoryPage, HistoryQuery, HistoryRow } from './store.js'
import { HISTORY_TEXT_MAX, type TextBlock } from './text.js'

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

function excerpt(text: string, phrase: RegExp, start: number, block?: number) {
  phrase.lastIndex = start
  const match = phrase.exec(text)
  if (!match) return
  const end = match.index + match[0].length
  let lo = Math.max(0, match.index - 80)
  let hi = Math.min(text.length, end + 80)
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
        if (event.type === 'user/message' && (event.data as { kind?: string })?.kind !== 'runtime_context') {
          this.input = undefined
          const body = event.data as { content?: unknown[]; kind?: string }
          const text =
            coverage && coverage !== 'limited' && body?.content?.length === 1 && body.kind === 'prompt'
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
    literalSpan = false,
  ) {
    const items: HistoryItem[] = []
    const coords: [string, number][] = []
    const edges: [string, number][] = []
    const predecessors: [string, number][] = []
    const messages: SourceText[][] = []
    let truncated = this.limited
    let keysLeft = 8192
    outer: for (const { view, keys, passages, openings } of this.captured) {
      let pending = passages.size
      for (const [seq, key] of keys) {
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
    const phrase = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
    const seen = new Set<string>()
    for (const { idx, ...row } of rows) {
      if (grouped && seen.has(row.sessionId)) continue
      for (const { text, indexed, block } of messages[idx] ?? []) {
        const start = Math.max(0, indexed - query.length + 1)
        if (start >= text.length) continue
        const match = excerpt(text, phrase, start, literalSpan ? block : undefined)
        if (!match) continue
        if (items.length >= limit) return { items, truncated: true }
        items.push({ ...row, ...match })
        seen.add(row.sessionId)
        break
      }
    }
    return { items, truncated }
  }
}

// This tool returns one bounded page, with no cursor. The physical view
// resolves each sequence in its single session and lane to one owner.
export function eventPage(
  items: HistoryItem[],
  rows: readonly { priority: number }[],
  deep: Pick<HistoryPage, 'items' | 'truncated'>,
  limit: number,
  generation: number,
): HistoryPage {
  const groups = ['events', 'wording', 'derived', 'inbox'] as const
  const sources = new Map<number, HistoryItem>()
  const rest: HistoryItem[] = []
  for (const [i, item] of items.entries()) {
    item.group = groups[rows[i]!.priority]!
    if (item.group === 'events') sources.set(item.seq!, item)
    else rest.push(item)
  }
  for (const item of deep.items) {
    if (item.seq === undefined) continue
    const previous = sources.get(item.seq)
    if (!previous) sources.set(item.seq, { ...item, group: 'events' })
    else if (previous.sessionId === item.sessionId && previous.snippet !== item.snippet) {
      delete previous.sourceSpan
      previous.snippet += '\nadditional match: ' + item.snippet
    }
  }
  // Show the source and recent updates together. Order never asserts which one is current.
  const events = [...sources.values()].sort((a, b) => a.seq! - b.seq!)
  const truncated = deep.truncated || events.length + rest.length > limit
  if (events.length > limit) events.splice(1, events.length - limit)
  return { items: [...events, ...rest].slice(0, limit), truncated, generation }
}
