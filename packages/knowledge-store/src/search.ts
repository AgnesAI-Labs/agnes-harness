import type { DatabaseSync } from 'node:sqlite'
import { search as kernelSearch } from '@agnes/lexical-search'
import { formatCite } from './cite.js'
import { visibleSource } from './claims.js'
import { checkTime, type SourceRow, turnsOf, type VersionRow, versionColumns } from './ingest.js'
import { iso, readSnapshot } from './read.js'
import type { KbHit, Role, SearchQuery, SearchResult } from './types.js'
import {
  type AnchoredClaim,
  anchoredClaim,
  type ClaimConflicts,
  claimConflicts,
  claimView,
  claimViews,
  laterOnlyWhere,
  validAt,
  visibleWhere,
} from './visible.js'

/** Passages per source in one result of a search over all sources; a search by `uri` is capped by `limit` only. */
const PER_SOURCE = 3
type Version = VersionRow & Pick<SourceRow, 'uri' | 'kind'>
type Draft =
  | { kind: 'passage'; version: Version; lineStart: number; lineEnd: number; text: string }
  | { kind: 'claim'; version: Version; claim: AnchoredClaim }
  | { kind: 'deleted'; version: Version; deletion: VersionRow }

function versions(db: DatabaseSync) {
  const cache = new Map<number, Version>()
  const select = db.prepare(
    `SELECT ${versionColumns}, s.uri, s.kind FROM kb_versions v JOIN kb_sources s ON s.id = v.source_id WHERE v.id = ?`,
  )
  return (id: number) => {
    let version = cache.get(id)
    if (!version) {
      version = select.get(id) as Version
      cache.set(id, version)
    }
    return version
  }
}

/** Steps 3–4: walk the ranking, keep `limit` hits (≤ 3 passages per source unless `sourceId` picks one, one deletion notice per source) and whole conflict groups. */
function pick(
  db: DatabaseSync,
  q: SearchQuery,
  limit: number,
  t: number,
  conflicts: ClaimConflicts,
  sourceId?: number,
): Draft[] {
  const ranked = kernelSearch(db, q.query, { where: visibleWhere(q.principal, t, sourceId) })
  const version = versions(db)
  const deletion = db.prepare(
    `SELECT ${versionColumns} FROM kb_versions v WHERE v.source_id = ? AND v.seq = ? AND v.state = 'deleted'`,
  )
  const drafts: Draft[] = []
  const passages = new Map<number, number>()
  const noticed = new Set<number>()
  const claims = new Set<number>()
  const addClaim = (claim: AnchoredClaim) => {
    claims.add(claim.id)
    drafts.push({ kind: 'claim', version: version(claim.version_id), claim })
  }
  for (const chunk of ranked) {
    if (drafts.length >= limit) break
    const id = Number(chunk.doc.slice(2))
    if (chunk.doc.startsWith('c:')) {
      const claim = claims.has(id) ? undefined : anchoredClaim(db, id, q.principal, t)
      if (!claim) continue
      addClaim(claim)
      if (sourceId === undefined)
        for (const side of conflicts.sides(claim)) if (!claims.has(side.id)) addClaim(side)
      continue
    }
    const v = version(id)
    if (validAt(v.effective_at, v.valid_to, t)) {
      const used = passages.get(v.source_id) ?? 0
      if (sourceId === undefined && used >= PER_SOURCE) continue
      passages.set(v.source_id, used + 1)
      drafts.push({
        kind: 'passage',
        version: v,
        lineStart: chunk.lineStart,
        lineEnd: chunk.lineEnd,
        text: chunk.text,
      })
      continue
    }
    if (noticed.has(v.source_id)) continue
    const removed = deletion.get(v.source_id, v.seq + 1) as VersionRow | undefined
    if (!removed) continue
    noticed.add(v.source_id)
    drafts.push({ kind: 'deleted', version: v, deletion: removed })
  }
  return drafts
}

function roleAt(db: DatabaseSync, version: Version, line: number): Role {
  if (version.kind === 'document') return 'source'
  return (
    turnsOf(db, version.id).find((turn) => turn.line_start <= line && line <= turn.line_end)?.role ?? 'user'
  )
}

type Built = { hit: KbHit; effective: number; sourceId: number }

/** Step 5: version metadata, role, trust, anchored claims and the cite. */
function build(
  db: DatabaseSync,
  draft: Draft,
  rank: number,
  q: SearchQuery,
  t: number,
  hasConflict: ClaimConflicts['has'],
): Built {
  const v = draft.version
  const origin = { kind: v.origin_kind, ...(v.origin === null ? {} : { ref: v.origin }) }
  const common = {
    uri: v.uri,
    sourceKind: v.kind,
    origin,
    trust: v.trust,
    rank,
    newest: false,
    newerSources: 0,
  }
  if (draft.kind === 'deleted') {
    const d = draft.deletion
    const hit: KbHit = {
      ...common,
      kind: 'deleted',
      cite: formatCite({ uri: v.uri, seq: d.seq }),
      seq: d.seq,
      title: d.title,
      role: 'source',
      contentHash: d.content_hash,
      effectiveAt: iso(d.effective_at),
      capturedAt: iso(d.captured_at),
      sourceStatus: 'deleted',
      lineStart: 0,
      lineEnd: 0,
      text: '',
      claims: [],
      deleted: { at: iso(d.effective_at), lastSeq: v.seq, lastEffectiveAt: iso(v.effective_at) },
    }
    return { hit, effective: d.effective_at, sourceId: v.source_id }
  }
  const lines =
    draft.kind === 'passage'
      ? { lineStart: draft.lineStart, lineEnd: draft.lineEnd, text: draft.text }
      : { lineStart: draft.claim.line_start, lineEnd: draft.claim.line_end, text: draft.claim.text }
  const later =
    q.asOf === undefined || v.valid_to === null
      ? {}
      : {
          laterChange: {
            status: (db
              .prepare('SELECT state FROM kb_versions WHERE source_id = ? AND seq = ?')
              .get(v.source_id, v.seq + 1)?.state === 'deleted'
              ? 'deleted'
              : 'superseded') as 'deleted' | 'superseded',
            at: iso(v.valid_to),
          },
        }
  const hit: KbHit = {
    ...common,
    kind: draft.kind,
    cite: formatCite({ uri: v.uri, seq: v.seq, lineStart: lines.lineStart, lineEnd: lines.lineEnd }),
    seq: v.seq,
    title: v.title,
    role: roleAt(db, v, lines.lineStart),
    contentHash: v.content_hash,
    effectiveAt: iso(v.effective_at),
    ...(v.valid_to === null ? {} : { validTo: iso(v.valid_to) }),
    capturedAt: iso(v.captured_at),
    sourceStatus: 'current',
    ...lines,
    claims:
      draft.kind === 'claim'
        ? [claimView(db, draft.claim, q.principal, t, hasConflict)]
        : claimViews(
            db,
            { versionId: v.id, from: lines.lineStart, to: lines.lineEnd, principal: q.principal, t },
            hasConflict,
          ),
    ...later,
  }
  return { hit, effective: v.effective_at, sourceId: v.source_id }
}

/** Step 7: with two or more sources, mark the latest source holding a `source` or `user` passage, trusted first. */
function markNewest(built: Built[]): void {
  if (new Set(built.map((b) => b.sourceId)).size < 2) return
  const latest = new Map<number, { effective: number; trusted: boolean; rank: number }>()
  for (const b of built) {
    if (b.hit.kind === 'deleted' || b.hit.role === 'assistant') continue
    const seen = latest.get(b.sourceId)
    if (!seen || b.effective > seen.effective)
      latest.set(b.sourceId, { effective: b.effective, trusted: b.hit.trust === 'trusted', rank: b.hit.rank })
  }
  const candidates = [...latest.entries()]
  const pool = candidates.some(([, c]) => c.trusted) ? candidates.filter(([, c]) => c.trusted) : candidates
  const newest = pool.sort(([, a], [, b]) => b.effective - a.effective || a.rank - b.rank)[0]?.[0]
  for (const b of built) {
    if (b.sourceId === newest) b.hit.newest = true
    else if (b.hit.kind !== 'deleted')
      b.hit.newerSources = candidates.filter(
        ([id, c]) => id !== b.sourceId && c.effective > b.effective,
      ).length
  }
}

/**
 * One read snapshot: the kernel ranks only rows visible to the reader at the query time, then claims are
 * expanded into conflict groups, deleted sources become notices, and the hits are put in time order.
 * With `uri`, only that source is searched; a uri the reader cannot see is searched like one that never
 * existed. With `uri` and `asOf`, a source with no version yet at that time gives `noRecordAtTime`.
 */
export function search(db: DatabaseSync, q: SearchQuery, now: number): SearchResult {
  checkTime(q.asOf, 'asOf')
  const t = q.asOf ?? now
  const limit = Math.min(60, Math.max(1, Math.floor(q.limit ?? 10) || 10))
  return readSnapshot(db, () => {
    // -1 matches no source, so a uri the reader cannot see searches like one that never existed.
    const sourceId = q.uri === undefined ? undefined : (visibleSource(db, q.uri, q.principal)?.id ?? -1)
    const sources = db
      .prepare(
        `SELECT count(DISTINCT s.id) AS n FROM kb_sources s JOIN kb_versions v ON v.source_id = s.id
          WHERE (s.principal IS NULL OR s.principal = ?) AND v.effective_at <= ?${sourceId === undefined ? '' : ' AND s.id = ?'}`,
      )
      .get(q.principal, t, ...(sourceId === undefined ? [] : [sourceId])) as { n: number }
    if (sourceId !== undefined && q.asOf !== undefined && sources.n === 0)
      return { hits: [], sources: 0, noRecordAtTime: true }
    const conflicts = claimConflicts(db, q.principal, t)
    const built = pick(db, q, limit, t, conflicts, sourceId).map((draft, i) =>
      build(db, draft, i + 1, q, t, conflicts.has),
    )
    built.sort((a, b) => a.effective - b.effective || a.hit.rank - b.hit.rank)
    markNewest(built)
    const result: SearchResult = { hits: built.map((b) => b.hit), sources: sources.n }
    if (
      sourceId === undefined &&
      built.length === 0 &&
      q.asOf !== undefined &&
      kernelSearch(db, q.query, { where: laterOnlyWhere(q.principal, t) }).length > 0
    )
      result.noRecordAtTime = true
    return result
  })
}
