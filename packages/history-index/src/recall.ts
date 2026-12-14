import type { DatabaseSync } from 'node:sqlite'
import { buildQuery, fuse, tokenize } from '@agnes/lexical-search'
import { cjkPartial } from './cjk-backfill.js'
import { HistoryIndexError, searchError } from './errors.js'
import type { ProjectionInput, SessionBasis } from './ledger.js'
import type { PhysicalOwner } from './passages.js'
import { HISTORY_FETCH_CAP, projectionHash } from './text.js'
import type { HistoryPage, HistoryQuery, HistoryRow } from './types.js'

function excerpt(text: string, words: string[]) {
  const lower = text.toLowerCase()
  let at = -1
  for (const term of words) {
    at = lower.indexOf(term)
    if (at >= 0) break
  }
  const start = Math.max(0, at - 50)
  return (start ? '…' : '') + text.slice(start, start + 160) + (text.length > start + 160 ? '…' : '')
}

const singleEnglishWord = /^[a-z]{4,}$/

function englishVariants(term: string): string[] {
  if (!singleEnglishWord.test(term)) return []
  const variants: string[] = []
  if (term.endsWith('ies') && term.length >= 5) variants.push(`${term.slice(0, -3)}y`)
  else if (/(?:sh|ch|x|z|s)es$/u.test(term) && term.length >= 5) variants.push(term.slice(0, -2))
  else if (term.endsWith('s') && !/(?:ss|us|is)$/u.test(term) && term.length >= 5)
    variants.push(term.slice(0, -1))
  else variants.push(`${term}s`)

  if (term.endsWith('ing') && term.length >= 6) {
    const stem = term.slice(0, -3)
    variants.push(stem, `${stem}e`)
    if (/(.)\1$/u.test(stem) && stem.length >= 4) variants.push(stem.slice(0, -1))
  } else if (term.endsWith('ed') && term.length >= 5) {
    const stem = term.slice(0, -2)
    variants.push(stem, term.slice(0, -1))
    if (/(.)\1$/u.test(stem) && stem.length >= 4) variants.push(stem.slice(0, -1))
  } else if (!/(?:s|ed|ing)$/u.test(term)) {
    variants.push(`${term}ed`, `${term}ing`)
  }
  return variants
}

function expandEnglishInflections(match: string): string {
  if (!match) return ''
  const terms = new Set<string>()
  for (const part of match.matchAll(/"((?:[^"]|"")*)"/gu)) {
    const term = part[1]!.replaceAll('""', '"')
    if (term) terms.add(term)
  }
  for (const term of [...terms]) {
    for (const variant of englishVariants(term)) {
      if (terms.size >= 128) break
      terms.add(variant)
    }
    if (terms.size >= 128) break
  }
  return Array.from(terms)
    .slice(0, 128)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(' OR ')
}

export function recallEvents(
  db: DatabaseSync,
  request: HistoryQuery,
  where: string,
  params: (string | number)[],
  limit: number,
  readGeneration: () => number,
): HistoryPage {
  if (request.cursor) throw new HistoryIndexError('INVALID_CURSOR')
  if (!request.query.trim() || request.query.length > 256) throw new HistoryIndexError('INVALID_QUERY')
  const query = buildQuery(request.query)
  const { words, bigrams, english } = tokenize(request.query)
  const terms = [...words, ...bigrams, ...english]
  type Row = HistoryRow & { id: number; seq: number; derived: number }
  // The channels rank without building a snippet; only the rows on the page get theirs, below.
  const columns = 'e.rowid AS id,e.derived,e.session_id AS sessionId,e.seq,e.ts,e.type,s.title,s.workspace'
  const channel = (table: 'docs_en' | 'docs_cjk', match: string): Row[] => {
    if (!match) return []
    const sql = `SELECT ${columns}
      FROM ${table} JOIN docs e ON e.rowid=${table}.rowid JOIN sessions s ON s.session_id=e.session_id
      WHERE ${table} MATCH ? AND e.seq>=1 AND ${where}
      ORDER BY e.derived,rank,e.session_id,e.seq LIMIT ?`
    return db.prepare(sql).all(match, ...params, HISTORY_FETCH_CAP + 1) as Row[]
  }
  // Match the isolated Han characters in one pass over each event. Preserve LIKE's NUL boundary.
  const singles = (chars: string[]): Row[] => {
    if (!chars.length) return []
    const match = new RegExp(`[${chars.join('')}]`, 'u')
    db.function('history_single_han', { deterministic: true }, (text) => {
      if (typeof text !== 'string') return 0
      const found = match.exec(text)
      return found && text.lastIndexOf('\0', found.index) < 0 ? 1 : 0
    })
    const sql = `SELECT ${columns}
      FROM docs e CROSS JOIN sessions s ON s.session_id=e.session_id
      WHERE e.seq>=1 AND history_single_han(e.text)=1 AND ${where}
      ORDER BY e.derived,e.rowid DESC LIMIT ?`
    return db.prepare(sql).all(...params, HISTORY_FETCH_CAP + 1) as Row[]
  }
  // Reading the generation first pins a WAL snapshot for every channel, the snippets and the backfill status.
  const ownsSnapshot = !db.isTransaction
  if (ownsSnapshot) db.exec('BEGIN')
  try {
    const generation = readGeneration()
    const english = channel('docs_en', query.en)
    const ranked = fuse(
      [
        english,
        // The CJK table holds English glued to Han as its own token, without stemming: inflections reach it.
        channel('docs_cjk', [query.cjk, expandEnglishInflections(query.en)].filter(Boolean).join(' OR ')),
        singles(query.chars),
      ],
      (row) => row.id,
    )
    ranked.sort((a, b) => a.item.derived - b.item.derived)
    // A hit keeps the row of the first channel that found it: an English hit shows the FTS snippet,
    // any other an excerpt of its text around the first query term.
    const fromEnglish = new Set(english.map((row) => row.id))
    // node:sqlite binds a JS number as REAL, which an FTS5 rowid constraint does not match: bind a bigint.
    const highlight = db.prepare(
      "SELECT snippet(docs_en,0,'[',']','…',12) AS snippet FROM docs_en WHERE docs_en MATCH ? AND rowid=?",
    )
    const text = db.prepare('SELECT text FROM docs WHERE rowid=?')
    const items = ranked.slice(0, limit).map(({ item: { id, derived: _derived, ...item } }) => {
      const snippet = fromEnglish.has(id)
        ? String((highlight.get(query.en, BigInt(id)) as { snippet: string }).snippet)
        : excerpt(String((text.get(id) as { text: string }).text), terms)
      return { ...item, snippet }
    })
    const page = {
      items,
      truncated: ranked.length > limit,
      generation,
      ...(cjkPartial(db) &&
      db
        .prepare(`SELECT 1 FROM docs e JOIN sessions s ON e.session_id=s.session_id
        WHERE e.seq>=1 AND e.rowid>(SELECT CAST(value AS INTEGER) FROM meta WHERE key='cjk_backfill_rowid')
        AND e.rowid<=(SELECT CAST(value AS INTEGER) FROM meta WHERE key='cjk_backfill_end') AND ${where} LIMIT 1`)
        .get(...params)
        ? { partial: true }
        : {}),
    }
    if (ownsSnapshot) db.exec('COMMIT')
    return page
  } catch (error) {
    if (ownsSnapshot && db.isTransaction) db.exec('ROLLBACK')
    throw searchError(error)
  }
}

/** Host-supplied proof for this call. An index entry only proposes coordinates to it. */
export interface HistoryView {
  independent?(session: string, incarnation: string, cut: number): Promise<HistoryView | undefined>
  session: string
  incarnation: string
  lane: string
  cut: number
  workspace: string
  principal: string
  authEpoch: string
  digest: string
  projectAuthorized(project: (event: ProjectionInput) => string): Promise<ReadonlyMap<number, string>>
  authorizeEvent(
    origin: { session: string; incarnation: string; lane: string },
    seq: number,
    eventId: string,
    digest: string,
    type: string,
  ): boolean
  verifyDelivery(): Promise<boolean>
  purpose: 'search' | 'audit'
  authorize(origin: { session: string; incarnation: string; lane: string }, requiredSeq: number): boolean
  current(): boolean
}

type Range = { key: string; first: number; last: number; inc: string; parent: string | null }
function rangesOf(db: DatabaseSync, view: HistoryView) {
  const session = db.prepare('SELECT basis, parent_id, indexed_seq FROM main.sessions WHERE session_id=?')
  const event = db.prepare('SELECT event_id FROM main.docs WHERE session_id=? AND seq=? AND lane=?')
  if (Buffer.from(view.lane).toString() !== view.lane) throw new HistoryIndexError('DENIED')
  const lane = Buffer.from(view.lane)
  const ranges: Range[] = []
  const cuts: { key: string; seq: number; id: string }[] = []
  const seen = new Set<string>()
  let key = view.session,
    inc = view.incarnation,
    last = view.cut
  for (;;) {
    if (seen.size >= 64 || seen.has(key)) throw new HistoryIndexError('DENIED')
    seen.add(key)
    const row = session.get(key)
    if (!row || typeof row.basis !== 'string') throw new HistoryIndexError('INDEX')
    const b = JSON.parse(row.basis) as SessionBasis
    if (!inc || b.incarnation !== inc || ![1, 2].includes(b.format)) throw new HistoryIndexError('DENIED')
    const first = (b.boundary ?? 0) + 1
    if (!Number.isSafeInteger(first) || first < 1 || !Number.isSafeInteger(last))
      throw new HistoryIndexError('INDEX')
    if (last >= first) {
      if (Number(row.indexed_seq) < last) throw new HistoryIndexError('INDEX')
      const origin = { session: key, incarnation: inc, lane: view.lane }
      if (!view.authorize(origin, first) || !view.authorize(origin, last))
        throw new HistoryIndexError('DENIED')
    }
    const edge = b.edge
    const parent = edge?.delegationKind === 'fork' && b.format === 2 ? edge.parentKey : null
    ranges.push({ key, inc, first, last, parent })
    if (!parent || !edge) break
    if (edge.boundarySeq !== b.boundary || parent !== row.parent_id) throw new HistoryIndexError('DENIED')
    cuts.push({ key: parent, seq: edge.boundarySeq, id: edge.boundaryEventId })
    key = parent
    inc = edge.parentIncarnation
    last = Math.min(last, edge.boundarySeq)
  }
  for (const cut of cuts) {
    // A fork can itself cut inside an inherited prefix. Find its physical owner in the checked chain.
    const path = ranges.slice(ranges.findIndex((r) => r.key === cut.key))
    const owner = path.find((r) => r.first <= cut.seq)
    if (!owner || event.get(owner.key, cut.seq, lane)?.event_id !== cut.id)
      throw new HistoryIndexError('DENIED')
  }
  return ranges
}

/** All query plans, including FTS rank, citations and neighbors, see only the approved rows.
 * Temporary views and range rows live on this connection inside the synchronous read transaction. */
export function inHistoryView<T>(
  db: DatabaseSync,
  view: HistoryView,
  target: string,
  read: (owner: PhysicalOwner, lineage: readonly string[]) => T,
  hashes: Pick<ReadonlyMap<number, string>, 'get'>,
  seq?: number,
  peers: readonly { view: HistoryView; hashes: Pick<ReadonlyMap<number, string>, 'get'> }[] = [],
): T {
  if (!view.current() || db.isTransaction) throw new HistoryIndexError('DENIED')
  db.exec('SAVEPOINT history_view')
  try {
    const primaryRanges = rangesOf(db, view)
    const ranges = [...primaryRanges]
    const primary = { view, hashes }
    const proofs = new Map(ranges.map((r) => [r.key, primary]))
    for (const peer of peers) {
      if (peer.view.lane !== view.lane || peer.view.workspace !== view.workspace)
        throw new HistoryIndexError('DENIED')
      const independent = rangesOf(db, peer.view)
      if (independent.length !== 1 || independent[0]!.parent || proofs.has(peer.view.session))
        throw new HistoryIndexError('DENIED')
      proofs.set(peer.view.session, peer)
      ranges.push(...independent)
    }
    const at = target ? ranges.findIndex((r) => r.key === target) : 0
    if (at < 0 || (seq !== undefined && seq > ranges[at]!.last)) throw new HistoryIndexError('DENIED')
    const shown = target ? ranges.slice(at).filter((r) => proofs.get(r.key) === proofs.get(target)) : ranges
    const origins = new Map(
      shown.map((r) => [r.key, { session: r.key, incarnation: r.inc, lane: view.lane }]),
    )
    if (seq !== undefined) {
      const src = shown.find((r) => r.first <= seq && seq <= r.last)
      if (src && !proofs.get(src.key)!.view.authorize(origins.get(src.key)!, seq))
        throw new HistoryIndexError('DENIED')
    }
    // Check each physical candidate, including every neighbor and citation, before it reaches FTS or the DTO.
    db.function('history_event_allowed', { varargs: true }, (session, seq, id, digest, type, ...columns) => {
      const origin = typeof session === 'string' && origins.get(session)
      const proof = origin && proofs.get(origin.session)
      return proof &&
        typeof seq === 'number' &&
        typeof id === 'string' &&
        typeof digest === 'string' &&
        proof.view.authorize(origin, seq) &&
        typeof type === 'string' &&
        proof.view.authorizeEvent(origin, seq, id, digest, type) &&
        proof.hashes.get(seq) === projectionHash([type, ...columns])
        ? 1
        : 0
    })
    const allowed =
      'history_event_allowed(h.origin,e.seq,e.event_id,e.digest,e.type,e.ts,e.text,e.body,e.truncated,e.sources,e.trusted_title,e.derived)'
    db.exec(
      'CREATE TEMP TABLE history_scope(origin TEXT PRIMARY KEY, shown TEXT, parent TEXT, lo INTEGER, hi INTEGER, lane BLOB, workspace TEXT)',
    )
    const put = db.prepare('INSERT INTO history_scope VALUES(?,?,?,?,?,?,?)')
    for (const r of shown.filter((r) => r.last >= r.first))
      put.run(r.key, target || r.key, r.parent, r.first, r.last, Buffer.from(view.lane), view.workspace)
    db.exec(`CREATE TEMP VIEW docs AS
      SELECT e.rowid AS rowid, h.origin AS history_origin, h.shown AS session_id, e.seq, e.ts, e.type, e.text, e.body, e.sources,
        e.truncated, e.trusted_title, e.derived, h.lane
      FROM main.docs e JOIN history_scope h ON h.origin=e.session_id AND h.lane=e.lane AND e.seq BETWEEN h.lo AND h.hi
      WHERE ${allowed}=1`)
    if (
      seq !== undefined &&
      db
        .prepare(
          `SELECT 1 FROM main.docs e JOIN history_scope h ON h.origin=e.session_id AND e.seq BETWEEN h.lo AND h.hi WHERE e.seq=? AND (e.lane<>h.lane OR ${allowed}=0)`,
        )
        .get(seq)
    )
      throw new HistoryIndexError('DENIED')
    // The current session title may have been set after the cut or on a different lane.
    db.exec(`CREATE TEMP TABLE sessions AS SELECT h.shown AS session_id, coalesce(
      (SELECT trusted_title FROM docs d WHERE d.session_id=h.shown AND trusted_title IS NOT NULL ORDER BY seq DESC LIMIT 1),
      (SELECT substr(text,1,56) FROM docs d WHERE d.session_id=h.shown AND type='user/message' AND text<>'' ORDER BY seq LIMIT 1),
      h.shown) AS title, h.workspace,
      '' AS created_at, max(CASE WHEN h.shown=h.origin AND h.parent IN (SELECT shown FROM history_scope) THEN h.parent END) AS parent_id,
      NULL AS principal, '{}' AS basis FROM history_scope h GROUP BY h.shown`)
    const owner: PhysicalOwner = (issuer, n) => {
      const key =
        issuer === view ? primaryRanges.find((r) => r.first <= n && n <= r.last)?.key : issuer.session
      return key && origins.has(key) && proofs.get(key)?.view === issuer ? key : undefined
    }
    const result = read(
      owner,
      primaryRanges.map((r) => r.key),
    )
    if (!view.current()) throw new HistoryIndexError('DENIED')
    return result
  } finally {
    db.exec('ROLLBACK TO history_view')
    db.exec('RELEASE history_view')
    db.function('history_event_allowed', { varargs: true }, () => 0)
  }
}
