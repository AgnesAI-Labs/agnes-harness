import type { DatabaseSync } from 'node:sqlite'
import { formatCite, parseCite } from './cite.js'
import { notFound, versionBySeq, visibleSource } from './claims.js'
import { currentVersion, turnsOf, type VersionRow } from './ingest.js'
import type { KbRead, ReadQuery, Role, SourceStatus } from './types.js'
import { claimViews } from './visible.js'

/** Largest `knowledge_read` result, in UTF-8 bytes of line text. */
export const READ_BYTES = 16 * 1024
/** Lines shown before a quote located by a read without a line range. */
const QUOTE_LEAD = 3
export const iso = (ms: number) => new Date(ms).toISOString()

/**
 * Runs `run` inside one read transaction whose first statement pins the WAL snapshot, so every statement
 * of `run` sees the same commit. `run` must be synchronous.
 */
export function readSnapshot<T>(db: DatabaseSync, run: () => T): T {
  if (db.isTransaction) return run()
  db.exec('BEGIN')
  try {
    db.prepare('SELECT max(id) FROM kb_versions').get()
    const result = run()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

type Line = { from: number; to: number; role: Role; text: string }

/** Lines `from`–`to` grouped by role: documents are `source`; conversations follow `kb_turns`. */
function roleLines(
  db: DatabaseSync,
  version: VersionRow,
  conversation: boolean,
  from: number,
  to: number,
): Line[] {
  const all = version.text.split('\n')
  const ranges = conversation
    ? turnsOf(db, version.id).map((t) => ({
        from: Math.max(from, t.line_start),
        to: Math.min(to, t.line_end),
        role: t.role as Role,
      }))
    : [{ from, to, role: 'source' as Role }]
  return ranges
    .filter((range) => range.from <= range.to)
    .map((range) => ({ ...range, text: all.slice(range.from - 1, range.to).join('\n') }))
}

/** Keeps whole lines up to `READ_BYTES`; a single line longer than that is cut on a code point. */
function fit(lines: Line[]): { lines: Line[]; truncated: boolean } {
  let remaining = READ_BYTES
  const kept: Line[] = []
  for (const group of lines) {
    const texts = group.text.split('\n')
    const out: string[] = []
    for (const text of texts) {
      const size = Buffer.byteLength(text) + (out.length > 0 || kept.length > 0 ? 1 : 0)
      if (size <= remaining) {
        out.push(text)
        remaining -= size
        continue
      }
      if (out.length === 0 && kept.length === 0) {
        let cut = ''
        for (const char of text) {
          if (Buffer.byteLength(cut + char) > remaining) break
          cut += char
        }
        out.push(cut)
      }
      if (out.length > 0) kept.push({ ...group, to: group.from + out.length - 1, text: out.join('\n') })
      return { lines: kept, truncated: true }
    }
    kept.push(group)
  }
  return { lines: kept, truncated: false }
}

function statusNow(
  db: DatabaseSync,
  version: VersionRow,
): { status: SourceStatus; deleted?: { at: string; lastSeq: number } } {
  const current = currentVersion(db, version.source_id)
  if (current?.state === 'deleted') {
    const last = db
      .prepare("SELECT max(seq) AS seq FROM kb_versions WHERE source_id = ? AND state = 'live'")
      .get(version.source_id) as { seq: number | null }
    return { status: 'deleted', deleted: { at: iso(current.effective_at), lastSeq: last.seq ?? 0 } }
  }
  return { status: version.valid_to === null ? 'current' : 'superseded' }
}

/** How a request names its record in `No such record: <cite>.` */
function shownCite(q: ReadQuery): string {
  if ('cite' in q) return q.cite
  if (q.seq === undefined) return `[kb:${q.uri}]`
  const start = q.lineStart ?? q.lineEnd
  const end = q.lineEnd ?? q.lineStart
  return formatCite(
    start === undefined || end === undefined
      ? { uri: q.uri, seq: q.seq }
      : { uri: q.uri, seq: q.seq, lineStart: start, lineEnd: end },
  )
}

export function read(db: DatabaseSync, q: ReadQuery, now: number): KbRead {
  return readSnapshot(db, () => {
    const parsed =
      'cite' in q ? parseCite(q.cite) : { uri: q.uri, seq: q.seq, lineStart: q.lineStart, lineEnd: q.lineEnd }
    const shown = shownCite(q)
    if (!parsed) throw notFound(shown)
    const source = visibleSource(db, parsed.uri, q.principal)
    const version =
      source &&
      (parsed.seq === undefined ? currentVersion(db, source.id) : versionBySeq(db, source.id, parsed.seq))
    if (!source || !version) throw notFound(shown)
    const total = version.text.split('\n').length
    let from = parsed.lineStart ?? 1
    const to = parsed.lineEnd ?? total
    const ranged = parsed.lineStart !== undefined || parsed.lineEnd !== undefined
    if (from < 1 || to > total || from > to || (version.state === 'deleted' && ranged)) throw notFound(shown)
    const now_ = statusNow(db, version)
    const base = {
      uri: source.uri,
      seq: version.seq,
      title: version.title,
      origin: { kind: version.origin_kind, ...(version.origin === null ? {} : { ref: version.origin }) },
      trust: version.trust,
      capturedAt: iso(version.captured_at),
      sourceStatus: now_.status,
      effectiveAt: iso(version.effective_at),
      ...(version.valid_to === null ? {} : { validTo: iso(version.valid_to) }),
      contentHash: version.content_hash,
      ...(now_.deleted ? { deleted: now_.deleted } : {}),
    }
    if (version.state === 'deleted')
      return {
        ...base,
        cite: formatCite({ uri: source.uri, seq: version.seq }),
        lines: [],
        claims: [],
        truncated: false,
      }
    if (q.quote !== undefined && !ranged) {
      // Without a line range, the read starts just before the first occurrence of the quote.
      const at = version.text.indexOf(q.quote)
      if (at < 0)
        return {
          ...base,
          cite: formatCite({ uri: source.uri, seq: version.seq }),
          lines: [],
          quoteFound: false,
          claims: [],
          truncated: false,
        }
      from = Math.max(1, version.text.slice(0, at).split('\n').length - QUOTE_LEAD)
    }
    const requested = roleLines(db, version, source.kind === 'conversation', from, to)
    const { lines, truncated } = fit(requested)
    const first = lines[0]?.from ?? from
    const last = lines.at(-1)?.to ?? from
    const quote =
      q.quote === undefined
        ? {}
        : {
            quoteFound: version.text
              .split('\n')
              .slice(from - 1, to)
              .join('\n')
              .includes(q.quote),
          }
    return {
      ...base,
      cite: formatCite({ uri: source.uri, seq: version.seq, lineStart: first, lineEnd: last }),
      lines,
      ...quote,
      claims: claimViews(db, { versionId: version.id, from, to, principal: q.principal, t: now }),
      truncated,
    }
  })
}
