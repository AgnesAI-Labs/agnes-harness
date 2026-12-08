import type { DatabaseSync } from 'node:sqlite'
import { transaction, upsertDoc } from '@agnes/lexical-search'
import { formatCite, parseCite } from './cite.js'
import { type SourceRow, type VersionRow, versionColumns, writerPrincipal } from './ingest.js'
import { type ClaimView, KnowledgeError, type NewClaim, type Uncitable, type Writer } from './types.js'

export type ClaimRow = {
  id: number
  subject: string
  text: string
  origin: 'source' | 'user' | 'inferred'
  version_id: number
  line_start: number
  line_end: number
  quote: string
  status: 'current' | 'corrected' | 'retracted'
  valid_from: number
  valid_to: number | null
  replaced_by: number | null
  reason: string | null
  principal: string | null
}

/** Subject key: NFKC, lower case, trimmed. */
export const subjectKey = (subject: string) => subject.normalize('NFKC').toLowerCase().trim()
const iso = (ms: number) => new Date(ms).toISOString()

export function notFound(cite: string): KnowledgeError {
  return new KnowledgeError('KB_NOT_FOUND', `No such record: ${cite}.`)
}

/** A visible source by uri; the caller's own source comes before a shared one. */
export function visibleSource(db: DatabaseSync, uri: string, principal: string): SourceRow | undefined {
  return db
    .prepare(
      'SELECT * FROM kb_sources WHERE uri = ? AND (principal IS NULL OR principal = ?) ORDER BY principal IS NULL LIMIT 1',
    )
    .get(uri, principal) as SourceRow | undefined
}

export function versionBySeq(db: DatabaseSync, sourceId: number, seq: number): VersionRow | undefined {
  return db
    .prepare(`SELECT ${versionColumns} FROM kb_versions v WHERE v.source_id = ? AND v.seq = ?`)
    .get(sourceId, seq) as VersionRow | undefined
}

function occurrences(haystack: string, needle: string): number[] {
  const found: number[] = []
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) found.push(at)
  return found
}

type Evidence = { version: VersionRow; lineStart: number; lineEnd: number }

/** Resolves `cite` + `quote` to the quote's own line range on a current version visible to `principal`. */
function evidence(db: DatabaseSync, c: NewClaim, principal: string): Evidence {
  const cite = parseCite(c.cite)
  const source = cite && visibleSource(db, cite.uri, principal)
  const version = source && cite && versionBySeq(db, source.id, cite.seq)
  if (!cite || !version) throw notFound(c.cite)
  const lines = version.text.split('\n')
  const start = cite.lineStart ?? 1
  const end = cite.lineEnd ?? lines.length
  if (version.state === 'deleted' && cite.lineStart !== undefined) throw notFound(c.cite)
  if (end > lines.length) throw notFound(c.cite)
  if (version.state === 'deleted' || version.valid_to !== null)
    throw new KnowledgeError('KB_EVIDENCE_STALE', `${formatCite(cite)} is not the current version.`)
  const range = lines.slice(start - 1, end).join('\n')
  const at = c.quote.trim() === '' ? [] : occurrences(range, c.quote)
  if (at.length === 0)
    throw new KnowledgeError('KB_EVIDENCE_NOT_FOUND', 'The quoted text is not in the cited lines.')
  if (at.length > 1)
    throw new KnowledgeError(
      'KB_EVIDENCE_AMBIGUOUS',
      'The quoted text appears more than once in the cited lines.',
    )
  const first = start + (range.slice(0, at[0]).match(/\n/g)?.length ?? 0)
  return { version, lineStart: first, lineEnd: first + (c.quote.match(/\n/g)?.length ?? 0) }
}

function insertClaim(db: DatabaseSync, c: NewClaim, principal: string | null, now: number): number {
  const subject = subjectKey(c.subject)
  if (subject === '' || c.text.trim() === '')
    throw new KnowledgeError('KB_EMPTY', 'A claim needs a subject and text.')
  const ev = evidence(db, c, principal ?? '')
  const retracted = db
    .prepare(
      `SELECT 1 FROM kb_claims WHERE subject = ? AND text = ? AND version_id = ? AND line_start = ? AND line_end = ?
        AND quote = ? AND status = 'retracted' AND COALESCE(principal, '') = ?`,
    )
    .get(subject, c.text, ev.version.id, ev.lineStart, ev.lineEnd, c.quote, principal ?? '')
  if (retracted) throw new KnowledgeError('KB_RETRACTED', 'This claim was retracted; it is not added again.')
  const id = Number(
    db
      .prepare(
        `INSERT INTO kb_claims(subject, text, origin, version_id, line_start, line_end, quote, status, valid_from,
          valid_to, replaced_by, reason, principal) VALUES(?,?,?,?,?,?,?,'current',?,NULL,NULL,NULL,?)`,
      )
      .run(subject, c.text, c.origin, ev.version.id, ev.lineStart, ev.lineEnd, c.quote, now, principal)
      .lastInsertRowid,
  )
  upsertDoc(db, {
    doc: `c:${id}`,
    title: subject,
    fingerprint: `${id}`,
    chunks: [{ text: c.text, lineStart: ev.lineStart, lineEnd: ev.lineEnd }],
  })
  return id
}

export function addClaim(db: DatabaseSync, c: NewClaim, w: Writer, now: number): { id: number } {
  const principal = writerPrincipal(w)
  return transaction(db, () => ({ id: insertClaim(db, c, principal, now) }))
}

/** The current claim `id` the writer owns: someone else's is `KB_NOT_FOUND`, a shared one `KB_READ_ONLY`. */
function ownedCurrent(db: DatabaseSync, id: number, principal: string | null): ClaimRow {
  const row = db.prepare('SELECT * FROM kb_claims WHERE id = ?').get(id) as ClaimRow | undefined
  if (!row || (row.principal !== null && row.principal !== principal)) throw notFound(`claim #${id}`)
  if (row.principal === null && principal !== null)
    throw new KnowledgeError('KB_READ_ONLY', `claim #${id} is shared; tools cannot change it.`)
  if (row.status !== 'current')
    throw new KnowledgeError('KB_CONFLICT', `claim #${id} is already ${row.status}.`)
  return row
}

function close(
  db: DatabaseSync,
  id: number,
  status: 'corrected' | 'retracted',
  now: number,
  reason: string,
  by: number | null,
) {
  const done = db
    .prepare(
      "UPDATE kb_claims SET status = ?, valid_to = ?, reason = ?, replaced_by = ? WHERE id = ? AND status = 'current'",
    )
    .run(status, now, reason, by, id)
  if (Number(done.changes) !== 1)
    throw new KnowledgeError('KB_CONFLICT', `claim #${id} is no longer current.`)
}

export function correct(
  db: DatabaseSync,
  c: { id: number; reason: string; replacement: NewClaim },
  w: Writer,
  now: number,
): { id: number } {
  const principal = writerPrincipal(w)
  return transaction(db, () => {
    ownedCurrent(db, c.id, principal)
    const id = insertClaim(db, c.replacement, principal, now)
    close(db, c.id, 'corrected', now, c.reason, id)
    return { id }
  })
}

export function retract(db: DatabaseSync, c: { id: number; reason: string }, w: Writer, now: number): void {
  const principal = writerPrincipal(w)
  transaction(db, () => {
    ownedCurrent(db, c.id, principal)
    close(db, c.id, 'retracted', now, c.reason, null)
  })
}

type Anchored = ClaimRow & {
  source_id: number
  effective_at: number
  version_valid_to: number | null
  trust: 'trusted' | 'untrusted'
}
const anchoredSql = `SELECT k.*, v.source_id, v.effective_at, v.valid_to AS version_valid_to, v.trust
  FROM kb_claims k JOIN kb_versions v ON v.id = k.version_id JOIN kb_sources s ON s.id = v.source_id
  WHERE (k.principal IS NULL OR k.principal = ?) AND (s.principal IS NULL OR s.principal = ?) AND k.valid_from <= ?`

const validAt = (from: number, to: number | null, t: number) => from <= t && (to === null || to > t)

/** Other visible claims on the same subject, citable at `t`, from another source with different text. */
export function conflictSides(db: DatabaseSync, claim: Anchored, principal: string, t: number): Anchored[] {
  return (
    db
      .prepare(`${anchoredSql} AND k.subject = ? AND k.id <> ? ORDER BY k.id`)
      .all(principal, principal, t, claim.subject, claim.id) as Anchored[]
  ).filter(
    (other) =>
      validAt(other.valid_from, other.valid_to, t) &&
      validAt(other.effective_at, other.version_valid_to, t) &&
      other.source_id !== claim.source_id &&
      other.text !== claim.text,
  )
}

export function anchoredClaim(
  db: DatabaseSync,
  id: number,
  principal: string,
  t: number,
): Anchored | undefined {
  return db.prepare(`${anchoredSql} AND k.id = ?`).get(principal, principal, t, id) as Anchored | undefined
}

export function claimView(db: DatabaseSync, row: Anchored, principal: string, t: number): ClaimView {
  const changed = row.valid_to !== null && row.valid_to <= t
  const status = changed ? row.status : 'current'
  const evidenceValid = validAt(row.effective_at, row.version_valid_to, t)
  let reason: Uncitable | undefined
  if (status !== 'current') reason = status
  else if (!evidenceValid) {
    const now = db
      .prepare(
        'SELECT state FROM kb_versions WHERE source_id = ? AND effective_at <= ? ORDER BY seq DESC LIMIT 1',
      )
      .get(row.source_id, t) as { state: string } | undefined
    reason = now?.state === 'deleted' ? 'source_deleted' : 'source_superseded'
  }
  const from = db
    .prepare(
      'SELECT id FROM kb_claims WHERE replaced_by = ? AND valid_to <= ? AND (principal IS NULL OR principal = ?)',
    )
    .get(row.id, t, principal) as { id: number } | undefined
  const citable = reason === undefined
  return {
    id: row.id,
    subject: row.subject,
    text: row.text,
    origin: row.origin,
    status,
    citable,
    ...(reason === undefined ? {} : { reason }),
    ...(changed && row.reason !== null ? { note: row.reason } : {}),
    ...(changed && row.valid_to !== null ? { changedAt: iso(row.valid_to) } : {}),
    ...(from ? { correctedFrom: from.id } : {}),
    ...(changed && row.replaced_by !== null ? { replacedBy: row.replaced_by } : {}),
    ...(citable && conflictSides(db, row, principal, t).length > 0 ? { conflict: row.subject } : {}),
    trust: row.trust,
    lineStart: row.line_start,
    lineEnd: row.line_end,
  }
}

/** Claims visible to `principal` that existed at `t` and whose quote range overlaps `from`–`to` of the version. */
export function claimViews(
  db: DatabaseSync,
  q: { versionId: number; from: number; to: number; principal: string; t: number },
): ClaimView[] {
  const rows = db
    .prepare(`${anchoredSql} AND k.version_id = ? AND k.line_start <= ? AND k.line_end >= ? ORDER BY k.id`)
    .all(q.principal, q.principal, q.t, q.versionId, q.to, q.from) as Anchored[]
  return rows.map((row) => claimView(db, row, q.principal, q.t))
}

export type { Anchored as AnchoredClaim }
