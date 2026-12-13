import type { DatabaseSync } from 'node:sqlite'
import { type ProjectionInput, physicalProjectionHash } from './ledger.js'
import type { HistoryView } from './recall.js'
import type { HistoryItem } from './store.js'
import { HISTORY_TEXT_MAX } from './text.js'

type Passage = { digest: string; blocks: string[] }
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
  const blocks: string[] = []
  let size = 0
  for (const block of message.content) {
    if (block?.type !== 'text' || block.reference !== undefined || typeof block.text !== 'string') continue
    if (!block.text) continue
    size += block.text.length
    blocks.push(block.text)
  }
  if (size > HISTORY_TEXT_MAX) return { blocks, size }
}

function excerpt(text: string, phrase: RegExp, start: number) {
  phrase.lastIndex = start
  const match = phrase.exec(text)
  if (!match) return
  const end = match.index + match[0].length
  let lo = Math.max(0, match.index - 80)
  let hi = Math.min(text.length, end + 80)
  // The JS offsets are UTF-16 code units. Never bisect a supplementary character.
  if (lo && /[\uDC00-\uDFFF]/u.test(text[lo] ?? '')) lo--
  if (hi < text.length && /[\uDC00-\uDFFF]/u.test(text[hi] ?? '')) hi++
  return (
    (lo ? '…' : '') +
    text.slice(lo, match.index) +
    '[' +
    match[0] +
    ']' +
    text.slice(end, hi) +
    (hi < text.length ? '…' : '')
  )
}

/** Lives for one Host search. Keep only bounded references to the already verified
 * text blocks, never a second index or an additional pass over the ledger. */
export class SearchPassages {
  private readonly captured: Captured[] = []
  private blocksLeft = MAX_BLOCKS
  private unitsLeft = 1024 * 1024
  private limited = false

  constructor(private readonly caller: HistoryView) {}

  async project(view: HistoryView) {
    const passages = new Map<string, Passage>()
    const openings = new Set<string>()
    const keys = await view.projectAuthorized((event) => {
      const digest = physicalProjectionHash(event)
      if (view === this.caller && event.type === 'x/core/compaction-begin') {
        if (openings.size < MAX_OPENINGS) openings.add(digest)
        else this.limited = true
      }
      const input = userText(event)
      if (!input) return digest
      if (input === 'limited' || input.size > this.unitsLeft || input.blocks.length > this.blocksLeft) {
        this.limited = true
        return digest
      }
      this.blocksLeft -= input.blocks.length
      this.unitsLeft -= input.size
      // Equal prefixes can have the same projection hash. Host binds our unique
      // per-view token to the actual sequence, even across gaps and nested forks.
      const token = `@${passages.size}`
      passages.set(token, { digest, blocks: input.blocks })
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
  ) {
    const items: HistoryItem[] = []
    const coords: [string, number][] = []
    const edges: [string, number][] = []
    const messages: string[][] = []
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
          // Only the caller's own lane uses the compacted-originals filter.
          const source = owner(view, seq)
          if (source === this.caller.session) {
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
    if (grouped) {
      for (let i = 0; i < count; i++) {
        const coordinate = coords[i]
        if (coordinate?.[0] === this.caller.session) coords.push([coordinate[0], coordinate[1] - 1])
      }
      coords.push(...edges)
    }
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
      .all(JSON.stringify(coords), count, ...params) as (Omit<HistoryItem, 'snippet'> & { idx: number })[]
    const phrase = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
    const seen = new Set<string>()
    for (const { idx, ...row } of rows) {
      if (grouped && seen.has(row.sessionId)) continue
      let prefix = HISTORY_TEXT_MAX
      for (const text of messages[idx] ?? []) {
        const start = Math.max(0, prefix - query.length + 1)
        prefix = Math.max(0, prefix - text.length)
        if (start >= text.length) continue
        const snippet = excerpt(text, phrase, start)
        if (!snippet) continue
        if (items.length >= limit) return { items, truncated: true }
        items.push({ ...row, snippet })
        seen.add(row.sessionId)
        break
      }
    }
    return { items, truncated }
  }
}
