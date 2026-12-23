import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { SearchFilter } from '@agnes/lexical-search'
import type { ClaimRow } from './claims.js'
import type { ClaimView, Uncitable } from './types.js'

const PREDICATE = `CASE substr(c.doc, 1, 2)
  WHEN 'v:' THEN EXISTS (
    SELECT 1 FROM kb_versions v JOIN kb_sources s ON s.id = v.source_id
    WHERE v.id = CAST(substr(c.doc, 3) AS INTEGER)
      AND (s.principal IS NULL OR s.principal = ?)
      AND v.state = 'live' AND v.effective_at <= ?
      AND (v.valid_to IS NULL OR v.valid_to > ?
           OR EXISTS (SELECT 1 FROM kb_versions d
                      WHERE d.source_id = v.source_id AND d.seq = v.seq + 1 AND d.state = 'deleted'
                        AND d.effective_at <= ? AND (d.valid_to IS NULL OR d.valid_to > ?))))
  WHEN 'c:' THEN EXISTS (
    SELECT 1 FROM kb_claims k
      JOIN kb_versions v ON v.id = k.version_id JOIN kb_sources s ON s.id = v.source_id
    WHERE k.id = CAST(substr(c.doc, 3) AS INTEGER)
      AND (k.principal IS NULL OR k.principal = ?) AND (s.principal IS NULL OR s.principal = ?)
      AND k.valid_from <= ? AND (k.valid_to IS NULL OR k.valid_to > ?)
      AND v.state = 'live' AND v.effective_at <= ? AND (v.valid_to IS NULL OR v.valid_to > ?))
  ELSE 0 END`

/** The source a passage or claim belongs to. */
const SOURCE_OF_DOC = `CASE substr(c.doc, 1, 2)
  WHEN 'v:' THEN (SELECT v.source_id FROM kb_versions v WHERE v.id = CAST(substr(c.doc, 3) AS INTEGER))
  WHEN 'c:' THEN (SELECT v.source_id FROM kb_claims k JOIN kb_versions v ON v.id = k.version_id
                  WHERE k.id = CAST(substr(c.doc, 3) AS INTEGER))
  END`

/**
 * Keeps, inside each kernel channel before its limit, only what `principal` may see at time `t`: live
 * versions in effect at `t`, the last version before a deletion record in effect at `t` (it becomes a
 * deletion notice), and claims citable at `t`. An empty principal sees shared rows only. With `sourceId`, only
 * rows of that source.
 */
export function visibleWhere(principal: string, t: number, sourceId?: number): SearchFilter {
  const params = [principal, t, t, t, t, principal, principal, t, t, t, t]
  return sourceId === undefined
    ? { sql: PREDICATE, params }
    : { sql: `(${PREDICATE}) AND (${SOURCE_OF_DOC}) = ?`, params: [...params, sourceId] }
}

/** Live versions of visible sources that had no version yet at `t`. */
export function laterOnlyWhere(principal: string, t: number): SearchFilter {
  return {
    sql: `substr(c.doc, 1, 2) = 'v:' AND EXISTS (
    SELECT 1 FROM kb_versions v JOIN kb_sources s ON s.id = v.source_id
    WHERE v.id = CAST(substr(c.doc, 3) AS INTEGER) AND (s.principal IS NULL OR s.principal = ?) AND v.state = 'live'
      AND NOT EXISTS (SELECT 1 FROM kb_versions f WHERE f.source_id = v.source_id AND f.effective_at <= ?))`,
    params: [principal, t],
  }
}

export const validAt = (from: number, to: number | null, t: number) => from <= t && (to === null || to > t)
const iso = (ms: number) => new Date(ms).toISOString()

export type AnchoredClaim = ClaimRow & {
  source_id: number
  effective_at: number
  version_valid_to: number | null
  trust: 'trusted' | 'untrusted'
}
const anchoredSql = `SELECT k.*, v.source_id, v.effective_at, v.valid_to AS version_valid_to, v.trust
  FROM kb_claims k JOIN kb_versions v ON v.id = k.version_id JOIN kb_sources s ON s.id = v.source_id
  WHERE (k.principal IS NULL OR k.principal = ?) AND (s.principal IS NULL OR s.principal = ?) AND k.valid_from <= ?`
const conflictSql = `${anchoredSql} AND k.subject = ?
  AND (k.valid_to IS NULL OR k.valid_to > ?)
  AND v.effective_at <= ? AND (v.valid_to IS NULL OR v.valid_to > ?)`

const isConflict = (claim: AnchoredClaim, other: AnchoredClaim) =>
  other.source_id !== claim.source_id && other.text !== claim.text

function hasConflictAt(db: DatabaseSync, claim: AnchoredClaim, principal: string, t: number): boolean {
  return (
    db
      .prepare(`${conflictSql} AND k.id <> ?`)
      .all(principal, principal, t, claim.subject, t, t, t, claim.id) as AnchoredClaim[]
  ).some((other) => isConflict(claim, other))
}

type SubjectClaims = {
  rows: AnchoredClaim[]
  texts: Map<string, number>
  sources: Map<number, { count: number; texts: Map<string, number> }>
}

type HasConflict = (claim: AnchoredClaim) => boolean
export type ClaimConflicts = {
  has: HasConflict
  sides: (claim: AnchoredClaim) => Iterable<AnchoredClaim>
}

/** Lazily load each subject within one search snapshot, for its reader and time. */
export function claimConflicts(db: DatabaseSync, principal: string, t: number): ClaimConflicts {
  const subjects = new Map<string, SubjectClaims>()
  let select: StatementSync | undefined
  const load = (subject: string): SubjectClaims => {
    const cached = subjects.get(subject)
    if (cached) return cached
    select ??= db.prepare(`${conflictSql} ORDER BY k.id`)
    const rows = select.all(principal, principal, t, subject, t, t, t) as AnchoredClaim[]
    const texts = new Map<string, number>()
    const sources: SubjectClaims['sources'] = new Map()
    for (const row of rows) {
      texts.set(row.text, (texts.get(row.text) ?? 0) + 1)
      let source = sources.get(row.source_id)
      if (!source) {
        source = { count: 0, texts: new Map() }
        sources.set(row.source_id, source)
      }
      source.count++
      source.texts.set(row.text, (source.texts.get(row.text) ?? 0) + 1)
    }
    const group = { rows, texts, sources }
    subjects.set(subject, group)
    return group
  }
  const has: HasConflict = (claim) => {
    const { rows, texts, sources } = load(claim.subject)
    const source = sources.get(claim.source_id)
    const sameSource = source?.count ?? 0
    const sameText = texts.get(claim.text) ?? 0
    const sameSourceAndText = source?.texts.get(claim.text) ?? 0
    return rows.length > sameSource + sameText - sameSourceAndText
  }
  return {
    has,
    *sides(claim) {
      if (!has(claim)) return
      for (const other of load(claim.subject).rows) if (isConflict(claim, other)) yield other
    },
  }
}

export function anchoredClaim(
  db: DatabaseSync,
  id: number,
  principal: string,
  t: number,
): AnchoredClaim | undefined {
  return db.prepare(`${anchoredSql} AND k.id = ?`).get(principal, principal, t, id) as
    | AnchoredClaim
    | undefined
}

/** The claim as seen at `t`: its status then, whether it is citable, and why not. */
export function claimView(
  db: DatabaseSync,
  row: AnchoredClaim,
  principal: string,
  t: number,
  hasConflict?: HasConflict,
): ClaimView {
  const changed = row.valid_to !== null && row.valid_to <= t
  const status = changed ? row.status : 'current'
  let reason: Uncitable | undefined
  if (status !== 'current') reason = status
  else if (!validAt(row.effective_at, row.version_valid_to, t)) {
    const then = db
      .prepare(
        'SELECT state FROM kb_versions WHERE source_id = ? AND effective_at <= ? ORDER BY seq DESC LIMIT 1',
      )
      .get(row.source_id, t) as { state: string } | undefined
    reason = then?.state === 'deleted' ? 'source_deleted' : 'source_superseded'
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
    ...(citable && (hasConflict?.(row) ?? hasConflictAt(db, row, principal, t))
      ? { conflict: row.subject }
      : {}),
    trust: row.trust,
    lineStart: row.line_start,
    lineEnd: row.line_end,
  }
}

/** Claims visible to `principal` that existed at `t` and whose quote range overlaps `from`–`to` of the version. */
export function claimViews(
  db: DatabaseSync,
  q: { versionId: number; from: number; to: number; principal: string; t: number },
  hasConflict?: HasConflict,
): ClaimView[] {
  const rows = db
    .prepare(`${anchoredSql} AND k.version_id = ? AND k.line_start <= ? AND k.line_end >= ? ORDER BY k.id`)
    .all(q.principal, q.principal, q.t, q.versionId, q.to, q.from) as AnchoredClaim[]
  return rows.map((row) => claimView(db, row, q.principal, q.t, hasConflict))
}
