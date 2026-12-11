// Reads one session's ledger rows from an AGH data directory (read-only) and keeps what the kit scores on.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type LedgerRow = { seq: number; ts: string; type: string; lane: string | null; data: Record<string, unknown> | null }

export function readLedger(dataDir: string, sessionKey: string): LedgerRow[] {
  const file = join(dataDir, 'sessions.db')
  if (!existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const rows = db
      .prepare('SELECT seq, ts, type, CAST(lane AS TEXT) AS lane, data FROM events WHERE session_key = ? ORDER BY seq ASC')
      .all(sessionKey) as { seq: number; ts: string; type: string; lane: unknown; data: unknown }[]
    return rows.map((r) => ({
      seq: Number(r.seq),
      ts: String(r.ts),
      type: String(r.type),
      lane: typeof r.lane === 'string' && r.lane !== '' ? r.lane : null,
      data: typeof r.data === 'string' ? (JSON.parse(r.data) as Record<string, unknown>) : null,
    }))
  } finally {
    db.close()
  }
}

/** Session keys with a row at or after `sinceIso`, newest first (used when the entry does not report its key). */
export function sessionsSince(dataDir: string, sinceIso: string): string[] {
  const file = join(dataDir, 'sessions.db')
  if (!existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return (
      db.prepare('SELECT session_key AS k, MAX(ts) AS t FROM events WHERE ts >= ? GROUP BY session_key ORDER BY t DESC').all(sinceIso) as { k: string }[]
    ).map((r) => r.k)
  } finally {
    db.close()
  }
}

const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content.map((b) => (b && typeof b === 'object' && ((b as { type?: unknown }).type ?? 'text') === 'text' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : '')).join('')
    : typeof content === 'string'
      ? content
      : ''

export type ToolEvent = { seq: number; turn: number; toolUseId: string; name: string; args: unknown; isError: boolean | null; resultChars: number | null; result: string | null; has?: string[] }

/**
 * Tool calls in call order, each joined with its result and the index of the user turn it ran in (the
 * number of `turn/end` rows before it). `probes` are strings looked for in the full result text, so a
 * long result need not be kept to know which value version it carried.
 */
export function toolEvents(rows: LedgerRow[], keepChars = 4000, probes: string[] = []): ToolEvent[] {
  const out: ToolEvent[] = []
  const byId = new Map<string, ToolEvent>()
  let turn = 0
  for (const r of rows) {
    const d = r.data ?? {}
    if (r.type === 'turn/end' && (r.lane === null || r.lane === 'main')) turn++
    if (r.type === 'tool/call') {
      const e: ToolEvent = { seq: r.seq, turn, toolUseId: String(d.toolUseId ?? ''), name: String(d.name ?? ''), args: d.args ?? d.input ?? null, isError: null, resultChars: null, result: null }
      out.push(e)
      byId.set(e.toolUseId, e)
    } else if (r.type === 'tool/result') {
      const e = byId.get(String(d.toolUseId ?? ''))
      if (!e) continue
      const text = textOf(d.content)
      e.isError = d.isError === true
      e.resultChars = text.length
      e.result = text.length > keepChars ? `${text.slice(0, keepChars)}…[+${text.length - keepChars} chars]` : text
      if (probes.length) e.has = probes.filter((p) => text.includes(p))
    }
  }
  return out
}

/** Text of the last assistant message of the main lane, looking only at rows after `turnsBefore` turn ends. */
export function lastAssistantText(rows: LedgerRow[], turnsBefore = 0): string {
  let from = 0
  for (let i = 0, ended = 0; i < rows.length && ended < turnsBefore; i++) {
    const r = rows[i] as LedgerRow
    if (r.type === 'turn/end' && (r.lane === null || r.lane === 'main')) {
      ended++
      from = i + 1
    }
  }
  for (let i = rows.length - 1; i >= from; i--) {
    const r = rows[i] as LedgerRow
    if (r.type === 'assistant/message' && (r.lane === null || r.lane === 'main')) {
      const text = textOf((r.data ?? {}).content)
      if (text.trim()) return text
    }
  }
  return ''
}

/**
 * The reply the last turn ended with: the assistant message its `turn/end` row points at
 * (`lastAssistantSeq`). A compaction that runs after the reply writes its summary as a later assistant
 * message, so "the last assistant message" is not always the reply.
 */
export function finalReply(rows: LedgerRow[]): string {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i] as LedgerRow
    if (r.type !== 'turn/end' || !(r.lane === null || r.lane === 'main')) continue
    const seq = (r.data ?? {}).lastAssistantSeq
    const reply = typeof seq === 'number' ? rows.find((x) => x.seq === seq && x.type === 'assistant/message') : undefined
    return reply ? textOf((reply.data ?? {}).content) : ''
  }
  return ''
}

export const countTypes = (rows: LedgerRow[]): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const r of rows) out[r.type] = (out[r.type] ?? 0) + 1
  return out
}
