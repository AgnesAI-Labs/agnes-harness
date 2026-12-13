import { chmodSync, existsSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { backfillCjk } from './cjk-backfill.js'
import { HistoryIndexError, searchError } from './errors.js'
import { physicalProjectionHash, SourceWatch, sourceStamp, withLegacyIdentities } from './ledger.js'
import { eventPage, type PhysicalOwner, SearchPassages } from './passages.js'
import { type HistoryView, inHistoryView, recallEvents } from './recall.js'
import { DIRECTORY_APPLICATION_ID, EXPLICIT_APPLICATION_ID, prepareSchema } from './schema.js'
import { syncLedger, TITLE_SEQ } from './sync.js'
import {
  cursorFilters,
  cursorMatches,
  decodeCursor,
  encodeCursor,
  ftsPhrase,
  HISTORY_FETCH_CAP,
  HISTORY_PAGE_MAX,
  likeContains,
} from './text.js'

export type HistoryAccess =
  | { kind: 'caller'; self: string; workspace: string; principal: string }
  | { kind: 'local'; principal: string; workspaces?: readonly string[] }

export type HistoryRow = {
  sessionId: string
  title: string
  workspace: string
  ts: string
  seq?: number
  type?: string
}

export type HistoryItem = HistoryRow & {
  snippet: string
  group?: 'events' | 'wording' | 'derived' | 'inbox'
  /** The literal, unhighlighted snippet occupies exactly this UTF-8 range in the text block. */
  sourceSpan?: { block: number; startByte: number; endByte: number }
}

export type HistoryPage = {
  items: HistoryItem[]
  partial?: boolean
  next?: string
  truncated: boolean
  generation: number
}

export type HistoryQuery = {
  workspaceMatch?: 'exact' | 'contains'
  access: HistoryAccess
  kind: 'search' | 'list' | 'recall'
  query: string
  title: string
  workspace: string
  sessionId: string
  omitSelf: boolean
  /** When omitting the caller, still match original events replaced by compaction on this lane. */
  compactedSelfLane?: string
  /** Optional presentation only for the active session tool. Not used for cursor queries. */
  eventTurn?: number
  beforeSeq?: number
  /** Narrow a literal search to one event in the named session. Never expands its visibility. */
  seq?: number
  cursor?: string
  limit?: number
}

export type StoredSession = {
  sessionId: string
  title: string
  workspace: string
  createdAt: string
}

export type StoredEvent = {
  sessionId: string
  seq: number
  ts: string
  type: string
  text: string
  body: string
  truncated: boolean
  sources: number[]
}

export type LineageNode = { kind: 'session'; session: StoredSession } | { kind: 'unavailable' }

export type SessionTrace = {
  session: StoredSession | undefined
  ancestors: LineageNode[]
  descendants: LineageNode[]
  truncated: boolean
}

export type EventTrace = {
  event: StoredEvent
  sources: Array<{ kind: 'event'; event: StoredEvent } | { kind: 'unavailable' }>
  citedBy: StoredEvent[]
}

type HitRow = HistoryRow & { seq: number; type: string; text: string; snippet: string; priority: number }

function tighten(path: string): void {
  try {
    chmodSync(path, 0o600)
  } catch {
    // Windows rejects POSIX modes; the directory is still private to the user profile.
  }
  for (const suffix of ['-wal', '-shm']) {
    const side = `${path}${suffix}`
    if (!existsSync(side)) continue
    try {
      chmodSync(side, 0o600)
    } catch {
      // Same as the main file.
    }
  }
}

function pageLimit(value: number | undefined): number {
  if (value === undefined) return 20
  if (!Number.isSafeInteger(value) || value < 1 || value > HISTORY_PAGE_MAX)
    throw new HistoryIndexError('INVALID_REQUEST')
  return value
}

export function openHistoryIndex(indexPath: string): HistoryIndex {
  return openGeneration(indexPath, EXPLICIT_APPLICATION_ID)
}

function openGeneration(indexPath: string, expectedId: number): HistoryIndex {
  if (basename(indexPath) === 'sessions.db') throw new HistoryIndexError('INDEX')
  const dir = dirname(indexPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    // Windows rejects POSIX modes.
  }
  const ledger = join(expectedId === DIRECTORY_APPLICATION_ID ? dirname(dir) : dir, 'sessions.db')
  if (existsSync(ledger) && existsSync(indexPath) && realpathSync(ledger) === realpathSync(indexPath))
    throw new HistoryIndexError('INDEX')
  const db = new DatabaseSync(indexPath)
  try {
    tighten(indexPath)
    prepareSchema(db, expectedId)
    return new HistoryIndex(db, indexPath, dirname(ledger))
  } catch (error) {
    db.close()
    if (error instanceof HistoryIndexError) throw error
    throw new HistoryIndexError('INDEX')
  }
}

const V2_DIRECTORY = 'history-index-v5'
const V2_FILENAME = 'index.db'
export class HistoryIndex {
  static v2Path(dataDir: string): string {
    return join(dataDir, V2_DIRECTORY, V2_FILENAME)
  }

  static openV2(dataDir: string): HistoryIndex {
    return openGeneration(HistoryIndex.v2Path(dataDir), DIRECTORY_APPLICATION_ID)
  }

  /** Read the pinned index snapshot, then recheck the Host prefix before delivering the result. */
  async withView<T>(view: HistoryView, target: string, read: () => T, seq?: number): Promise<T> {
    if (!view.current() || !view.projectAuthorized) throw new HistoryIndexError('DENIED')
    const passages = view.purpose === 'search' && seq === undefined ? new SearchPassages(view) : undefined
    const project = (v: HistoryView) =>
      passages ? passages.project(v) : v.projectAuthorized(physicalProjectionHash)
    const hashes = await project(view)
    const peers: { view: HistoryView; hashes: Pick<ReadonlyMap<number, string>, 'get'> }[] = []
    if (view.independent && target !== view.session && view.purpose === 'search') {
      const candidates = this.db
        .prepare(`SELECT session_id, indexed_seq, json_extract(basis,'$.incarnation') AS incarnation
        FROM main.sessions WHERE session_id <> ? AND (? = '' OR session_id = ?) AND parent_id IS NULL AND
        principal = ? AND workspace = ? AND json_extract(basis,'$.format')=2`)
        .all(view.session, target, target, view.principal, view.workspace)
      for (const c of candidates) {
        const peer = await view.independent(
          String(c.session_id),
          String(c.incarnation),
          Number(c.indexed_seq),
        )
        if (!peer) continue
        peers.push({ view: peer, hashes: await project(peer) })
      }
    }
    const result = inHistoryView(
      this.db,
      view,
      target,
      (owner, lineage) => {
        this.viewEpoch = JSON.stringify([
          view.authEpoch,
          view.session,
          view.incarnation,
          view.lane,
          view.cut,
          view.digest,
          peers.map((p) => [p.view.session, p.view.authEpoch, p.view.digest]),
        ])
        this.passages = passages && { passages, owner, view, target, lineage }
        try {
          return read()
        } finally {
          this.passages = undefined
          this.viewEpoch = undefined
        }
      },
      hashes,
      seq,
      peers,
    )
    for (const peer of peers) if (!(await peer.view.verifyDelivery())) throw new HistoryIndexError('DENIED')
    if (!(await view.verifyDelivery()) || peers.some((p) => !p.view.current()) || !view.current())
      throw new HistoryIndexError('DENIED')
    return result
  }

  private viewEpoch: string | undefined
  private passages:
    | {
        passages: SearchPassages
        owner: PhysicalOwner
        view: HistoryView
        target: string
        lineage: readonly string[]
      }
    | undefined
  private closed = false
  private readonly watch = new SourceWatch()
  /** What the sources looked like when this handle last synced successfully. */
  private synced: { stamp: string; versions: string } | undefined

  constructor(
    private readonly db: DatabaseSync,
    private readonly path: string,
    private dataDir = dirname(path),
  ) {
    db.exec('CREATE TEMP TABLE legacy_instances(session_key TEXT PRIMARY KEY, incarnation TEXT NOT NULL)')
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.watch.close()
    this.db.close()
  }

  generation(): number {
    this.live()
    return Number(this.meta('generation') ?? '0')
  }

  principals(): string[] {
    this.live()
    const rows = this.db
      .prepare(`SELECT DISTINCT principal FROM sessions WHERE principal IS NOT NULL ORDER BY principal`)
      .all() as Array<{ principal: string }>
    return rows.map((row) => row.principal)
  }

  legacyCaller(session: string, incarnation: string): string {
    if (!this.db.isTransaction) return this.readSnapshot(() => this.legacyCaller(session, incarnation))
    const row = this.db
      .prepare(`SELECT principal FROM sessions JOIN temp.legacy_instances ON session_key=session_id
      AND incarnation=json_extract(basis,'$.incarnation') WHERE session_id=?
      AND json_extract(basis,'$.format')=1 AND json_extract(basis,'$.incarnation')=?`)
      .get(session, incarnation)
    if (!row) throw new HistoryIndexError('DENIED')
    return String(row.principal ?? '')
  }

  principalOf(sessionId: string): string {
    this.live()
    const row = this.db.prepare(`SELECT principal FROM sessions WHERE session_id = ?`).get(sessionId) as
      | { principal: string | null }
      | undefined
    return row?.principal ?? ''
  }

  /**
   * Bring the index up to the ledger and side tables in `dataDir`, reading only what was appended
   * since the last sync. The ledger is skipped only when this handle synced before and no source
   * changed since: same files, sizes and mtimes, and no commit seen on its watch connections. The
   * first sync of a handle, and any sync after a source could not be read, reads the ledger. Both
   * are read before the ledger: a commit in between is either read now or changes the next check.
   */
  sync(dataDir: string): { generation: number; synced: boolean } {
    this.live()
    this.dataDir = dataDir
    backfillCjk(this.db)
    const stamp = sourceStamp(dataDir)
    const versions = this.watch.versions(dataDir)
    const last = this.synced
    if (last && last.stamp === stamp && last.versions === versions)
      return { generation: this.generation(), synced: false }
    this.synced = undefined
    syncLedger(this.db, dataDir, stamp)
    tighten(this.path)
    if (stamp !== undefined && versions !== undefined) this.synced = { stamp, versions }
    return { generation: this.generation(), synced: true }
  }

  canRead(sessionId: string, access: HistoryAccess): boolean {
    this.live()
    if (!this.db.isTransaction) return this.readSnapshot(() => this.canRead(sessionId, access))
    const visible = visibility(access, this.viewEpoch !== undefined)
    const row = this.db
      .prepare(`SELECT 1 AS ok FROM sessions s WHERE s.session_id = ? AND ${visible.sql} LIMIT 1`)
      .get(sessionId, ...visible.params) as { ok: number } | undefined
    return row?.ok === 1
  }

  readSnapshot<T>(read: () => T): T {
    if (this.db.isTransaction) return read()
    this.db.exec('BEGIN')
    try {
      return withLegacyIdentities(this.dataDir, (instances) => {
        const insert = this.db.prepare('INSERT INTO temp.legacy_instances VALUES(?,?)')
        for (const [key, incarnation] of instances) insert.run(key, incarnation)
        return read()
      })
    } finally {
      this.db.exec('ROLLBACK')
    }
  }

  query(request: HistoryQuery): HistoryPage {
    this.live()
    return this.readSnapshot(() => this.queryPage(request))
  }

  private queryPage(request: HistoryQuery): HistoryPage {
    const limit = pageLimit(request.limit)
    if (
      request.seq !== undefined &&
      (request.kind !== 'search' ||
        !request.sessionId ||
        !Number.isSafeInteger(request.seq) ||
        request.seq < 1)
    )
      throw new HistoryIndexError('INVALID_QUERY')
    if (request.kind === 'recall') {
      try {
        const visible = visibility(request.access, this.viewEpoch !== undefined)
        const params: Array<string | number> = [...visible.params]
        const where = visible.sql + this.eventFilters(request, params)
        return recallEvents(this.db, request, where, params, limit, () => this.generation())
      } catch (error) {
        if (error instanceof HistoryIndexError) throw error
        throw searchError(error)
      }
    }
    const filters = cursorFilters(request, JSON.stringify([this.meta('instance'), this.viewEpoch]))
    let offset = 0
    if (request.cursor) {
      const cursor = decodeCursor(request.cursor)
      if (!cursor) throw new HistoryIndexError('INVALID_CURSOR')
      if (!cursorMatches(cursor, this.generation(), filters, limit))
        throw new HistoryIndexError('STALE_CURSOR')
      offset = cursor.o
    }
    if (request.kind === 'list') return this.list(request, limit, offset)
    return this.search(request, limit, offset)
  }

  /** Bounded recent excerpt. Authorization is rechecked even when the requested id was a search hit. */
  referenceExcerpt(
    access: HistoryAccess,
    sessionId: string,
  ): { title: string; text: string; truncated: boolean } {
    this.live()
    if (!this.db.isTransaction) return this.readSnapshot(() => this.referenceExcerpt(access, sessionId))
    this.requireSession(access, sessionId)
    const session = this.session(sessionId)
    if (!session) throw new HistoryIndexError('NOT_FOUND')
    const rows = this.db
      .prepare(
        `SELECT seq, type, text, truncated FROM docs WHERE session_id = ? AND seq >= 1 AND type IN ('user/message', 'assistant/message') ORDER BY seq DESC LIMIT 25`,
      )
      .all(sessionId) as Array<{ seq: number; type: string; text: string; truncated: number }>
    const retained = rows.slice(0, 24).reverse()
    return {
      title: session.title || sessionId,
      text: retained.map((row) => `#${row.seq} ${row.type}\n${row.text}`).join('\n\n'),
      truncated: rows.length > 24 || retained.some((row) => row.truncated !== 0),
    }
  }

  readEvent(
    access: HistoryAccess,
    sessionId: string,
    seq: number,
    before: number,
    after: number,
    neighbors: 'events' | 'messages' = 'events',
  ): { event: StoredEvent; before: StoredEvent[]; after: StoredEvent[] } {
    this.live()
    if (!this.db.isTransaction)
      return this.readSnapshot(() => this.readEvent(access, sessionId, seq, before, after, neighbors))
    this.requireSession(access, sessionId)
    const event = this.event(sessionId, seq)
    if (!event) throw new HistoryIndexError('NOT_FOUND')
    return {
      event,
      before: this.neighbors(sessionId, seq, before, 'before', neighbors),
      after: this.neighbors(sessionId, seq, after, 'after', neighbors),
    }
  }

  traceSession(access: HistoryAccess, sessionId: string): SessionTrace {
    this.live()
    if (!this.db.isTransaction) return this.readSnapshot(() => this.traceSession(access, sessionId))
    if (this.session(sessionId) || access.kind !== 'caller' || sessionId !== access.self)
      this.requireSession(access, sessionId)
    const session = this.session(sessionId)
    const ancestors: LineageNode[] = []
    let parentId = session ? this.parentId(session.sessionId) : null
    const seen = new Set<string>([sessionId])
    while (parentId && ancestors.length < 32) {
      if (seen.has(parentId) || !this.canRead(parentId, access)) {
        ancestors.push({ kind: 'unavailable' })
        break
      }
      const parent = this.session(parentId)
      if (!parent) {
        ancestors.push({ kind: 'unavailable' })
        break
      }
      seen.add(parentId)
      ancestors.push({ kind: 'session', session: parent })
      parentId = this.parentId(parent.sessionId)
    }
    const descendants: LineageNode[] = []
    const queue = [sessionId]
    let truncated = false
    while (queue.length > 0 && descendants.length < 64) {
      const current = queue.shift()
      if (!current) break
      for (const childId of this.childIds(current)) {
        if (seen.has(childId)) continue
        if (!this.canRead(childId, access)) {
          descendants.push({ kind: 'unavailable' })
          continue
        }
        const child = this.session(childId)
        if (!child) {
          descendants.push({ kind: 'unavailable' })
          continue
        }
        seen.add(childId)
        descendants.push({ kind: 'session', session: child })
        if (descendants.length >= 64) {
          truncated = true
          break
        }
        queue.push(childId)
      }
    }
    if (queue.length > 0) truncated = true
    return { session, ancestors, descendants, truncated }
  }

  traceEvent(access: HistoryAccess, sessionId: string, seq: number): EventTrace {
    this.live()
    if (!this.db.isTransaction) return this.readSnapshot(() => this.traceEvent(access, sessionId, seq))
    this.requireSession(access, sessionId)
    const event = this.event(sessionId, seq)
    if (!event) throw new HistoryIndexError('NOT_FOUND')
    const sources = event.sources.map((sourceSeq) => {
      const source = this.event(sessionId, sourceSeq)
      return source ? { kind: 'event' as const, event: source } : { kind: 'unavailable' as const }
    })
    const citedBy = this.citations(sessionId, seq)
    return { event, sources, citedBy }
  }

  private search(request: HistoryQuery, limit: number, offset: number): HistoryPage {
    const phrase = ftsPhrase(request.query)
    if (!phrase || request.query.trim().length > 256) throw new HistoryIndexError('INVALID_QUERY')
    const visible = visibility(request.access, this.viewEpoch !== undefined)
    const params: Array<string | number> = [phrase, request.sessionId ? 1 : TITLE_SEQ, ...visible.params]
    const filters = this.eventFilters(request, params)
    const ranking =
      this.passages?.target === request.sessionId
        ? this.passages.passages.eventRanking(request, params)
        : undefined
    // Materialize FTS auxiliaries in their MATCH context. Pick the first hit per session before
    // applying the page boundary so a session with many matches cannot crowd out later sessions.
    let candidates = `SELECT e.session_id AS sessionId, e.seq, e.ts, e.type, substr(e.text,1,160) AS text,
      snippet(docs_fts, 0, '[', ']', '…', 12) AS snippet, s.title, s.workspace,
      ${ranking ?? '1+e.derived'} AS priority, (length(e.text)-length(highlight(docs_fts,0,'[',']'))) AS score, length(e.text) AS width FROM docs_fts
      JOIN docs e ON e.rowid=docs_fts.rowid JOIN sessions s ON s.session_id=e.session_id
      WHERE docs_fts MATCH ? AND e.seq>=? AND ${visible.sql}${filters}`
    if (!request.sessionId) {
      params.push(likeContains(request.query.trim()), ...visible.params)
      candidates += ` UNION ALL SELECT s.session_id, ${TITLE_SEQ}, s.created_at, 'x/history/title',
        s.title, s.title, s.title, s.workspace, 0, 0, length(s.title) FROM sessions s
        WHERE s.title LIKE ? ESCAPE '\\' AND ${visible.sql}${this.filters(request, params)}`
    }
    const order = ranking ? 'priority, seq DESC' : 'priority, score, width, ts, sessionId, seq'
    // The inbox often duplicates the accepted message a few events earlier.
    // Prefer a usable event on equal matches, without hiding pending messages.
    const perSession = "priority, score, width, (type = 'inbox'), ts, seq"
    const grouped = request.sessionId
      ? 'SELECT * FROM hits'
      : `SELECT * FROM (SELECT *, row_number() OVER (PARTITION BY sessionId ORDER BY ${perSession}) AS n FROM hits) WHERE n=1`
    try {
      const rows = this.db
        .prepare(`WITH hits AS MATERIALIZED (${candidates})
        SELECT * FROM (${grouped}) ORDER BY ${order} LIMIT ? OFFSET ?`)
        .all(...params, limit + 1, offset) as HitRow[]
      const focused = request.sessionId === this.passages?.view.session ? request.seq : undefined
      const current = !!ranking || focused !== undefined
      if (
        // Repeated questions can fill the entire index page. The active
        // session tool ranks deep matches before applying its display limit.
        (current ||
          !rows.length ||
          (request.sessionId && request.seq === undefined && rows.length < limit)) &&
        !request.cursor &&
        this.passages &&
        request.access.kind === 'caller' &&
        request.access.self === this.passages.view.session &&
        request.access.workspace === this.passages.view.workspace &&
        request.sessionId === this.passages.target &&
        (request.sessionId || (request.omitSelf && request.compactedSelfLane === this.passages.view.lane)) &&
        /[\p{L}\p{N}]/u.test(request.query)
      ) {
        const { passages, owner } = this.passages
        const items = rows.map(toItem)
        const values: (string | number)[] = [...visible.params]
        const where = visible.sql + this.eventFilters(request, values)
        const deeper = passages.search(
          this.db,
          owner,
          request.query.trim(),
          where,
          values,
          !request.sessionId,
          ranking ? HISTORY_FETCH_CAP : limit,
          current ? { seq: focused, indexed: items } : undefined,
        )
        if (current) return eventPage(items, ranking ? rows : undefined, deeper, limit, this.generation())
        const indexed = new Set(rows.map((r) => r.seq))
        items.push(...deeper.items.filter((r) => r.seq !== undefined && !indexed.has(r.seq)))
        return {
          items: items.slice(0, limit),
          truncated: deeper.truncated || items.length > limit,
          generation: this.generation(),
        }
      }
      return this.page(request, rows.slice(0, limit).map(toItem), limit, offset, rows.length > limit)
    } catch (error) {
      throw searchError(error)
    }
  }

  private list(request: HistoryQuery, limit: number, offset: number): HistoryPage {
    if (request.title.length > 256 || request.workspace.length > 4096 || request.query.length > 256)
      throw new HistoryIndexError('INVALID_REQUEST')
    const visible = visibility(request.access, this.viewEpoch !== undefined)
    const params: Array<string | number> = [...visible.params]
    let sql = `SELECT session_id AS sessionId, title, workspace, created_at AS ts
      FROM sessions s WHERE ${visible.sql}`
    sql += this.filters(request, params)
    sql += ' ORDER BY created_at, session_id LIMIT ? OFFSET ?'
    params.push(limit + 1, offset)
    const rows = this.db.prepare(sql).all(...params) as Array<{
      sessionId: string
      title: string
      workspace: string
      ts: string
    }>
    const more = rows.length > limit
    const items = (more ? rows.slice(0, limit) : rows).map((row) => ({
      sessionId: row.sessionId,
      title: row.title,
      workspace: row.workspace,
      snippet: row.title,
      ts: row.ts,
    }))
    const generation = this.generation()
    const next = more
      ? encodeCursor({
          ...cursorFilters(request, JSON.stringify([this.meta('instance'), this.viewEpoch])),
          g: generation,
          o: offset + items.length,
          n: limit,
        })
      : undefined
    return { items, ...(next ? { next } : {}), truncated: false, generation }
  }

  // Global search sees the physical sessions in a fork separately. Their
  // inherited rows are part of the caller's conversation, never independent peers.
  private callerScope(request: HistoryQuery, self: string) {
    const scope = this.passages
    if (
      request.omitSelf &&
      !request.sessionId &&
      !scope?.target &&
      scope?.view.session === self &&
      scope.lineage.length > 1
    )
      return { sql: 'IN (SELECT value FROM json_each(?))', value: JSON.stringify(scope.lineage) }
    return { sql: '= ?', value: self }
  }

  private eventFilters(request: HistoryQuery, params: Array<string | number>): string {
    let sql = this.filters(request, params, request.compactedSelfLane)
    if (request.seq !== undefined) {
      sql += ' AND e.seq = ?'
      params.push(request.seq)
    }
    if (request.beforeSeq !== undefined && request.access.kind === 'caller') {
      const scope = this.callerScope(request, request.access.self)
      sql += ` AND NOT (e.session_id ${scope.sql} AND e.seq >= ?)`
      params.push(scope.value, request.beforeSeq)
    }
    return sql
  }

  private filters(request: HistoryQuery, params: Array<string | number>, compactedSelfLane?: string): string {
    let sql = ''
    if (request.workspace) {
      // Local administration exposes a path-contains filter; caller tools keep exact workspace selection.
      sql +=
        request.access.kind === 'local' && request.workspaceMatch === 'contains'
          ? ' AND instr(lower(s.workspace), lower(?)) > 0'
          : ' AND s.workspace = ?'
      params.push(request.workspace)
    }
    if (request.title) {
      sql += ` AND s.title LIKE ? ESCAPE '\\'`
      params.push(likeContains(request.title))
    }
    if (request.sessionId) {
      sql += ' AND s.session_id = ?'
      params.push(request.sessionId)
    }
    if (request.omitSelf && request.access.kind === 'caller') {
      const scope = this.callerScope(request, request.access.self)
      params.push(scope.value)
      sql +=
        compactedSelfLane === undefined
          ? ` AND NOT (s.session_id ${scope.sql})`
          : ` AND (NOT (s.session_id ${scope.sql}) OR (${compactedOriginals(scope.sql)}))`
      if (compactedSelfLane !== undefined) params.push(compactedSelfLane, scope.value, compactedSelfLane)
    }
    return sql
  }

  private page(
    request: HistoryQuery,
    items: HistoryItem[],
    limit: number,
    offset: number,
    more: boolean,
  ): HistoryPage {
    const generation = this.generation()
    const next = more
      ? encodeCursor({
          ...cursorFilters(request, JSON.stringify([this.meta('instance'), this.viewEpoch])),
          g: generation,
          o: offset + items.length,
          n: limit,
        })
      : undefined
    return { items, ...(next ? { next } : {}), truncated: false, generation }
  }

  private requireSession(access: HistoryAccess, sessionId: string): void {
    if (this.canRead(sessionId, access)) return
    if (access.kind === 'caller' && sessionId === access.self) throw new HistoryIndexError('NOT_FOUND')
    throw new HistoryIndexError('DENIED')
  }

  private session(sessionId: string): StoredSession | undefined {
    const row = this.db
      .prepare(
        `SELECT session_id AS sessionId, title, workspace, created_at AS createdAt FROM sessions WHERE session_id = ?`,
      )
      .get(sessionId) as StoredSession | undefined
    return row
  }

  private parentId(sessionId: string): string | null {
    const row = this.db.prepare(`SELECT parent_id FROM sessions WHERE session_id = ?`).get(sessionId) as
      | { parent_id: string | null }
      | undefined
    return row?.parent_id ?? null
  }

  private childIds(sessionId: string): string[] {
    const rows = this.db
      .prepare(`SELECT session_id FROM sessions WHERE parent_id = ? ORDER BY session_id`)
      .all(sessionId) as Array<{ session_id: string }>
    return rows.map((row) => row.session_id)
  }

  private event(sessionId: string, seq: number): StoredEvent | undefined {
    if (!Number.isSafeInteger(seq) || seq < 1) return undefined
    const row = this.db
      .prepare(
        `SELECT session_id AS sessionId, seq, ts, type, text, body, truncated, sources
         FROM docs WHERE session_id = ? AND seq = ?`,
      )
      .get(sessionId, seq) as
      | {
          sessionId: string
          seq: number
          ts: string
          type: string
          text: string
          body: string
          truncated: number
          sources: string
        }
      | undefined
    if (!row) return undefined
    return { ...row, truncated: row.truncated === 1, sources: parseSources(row.sources) }
  }

  private citations(sessionId: string, seq: number): StoredEvent[] {
    const rows = this.db
      .prepare(
        `SELECT session_id AS sessionId, seq, ts, type, text, body, truncated, sources
         FROM docs WHERE session_id = ? AND seq >= 1 AND ? IN (SELECT value FROM json_each(sources)) ORDER BY seq LIMIT 20`,
      )
      .all(sessionId, seq) as Array<{
      sessionId: string
      seq: number
      ts: string
      type: string
      text: string
      body: string
      truncated: number
      sources: string
    }>
    return rows.map((row) => ({ ...row, truncated: row.truncated === 1, sources: parseSources(row.sources) }))
  }

  private neighbors(
    sessionId: string,
    seq: number,
    count: number,
    side: 'before' | 'after',
    kind: 'events' | 'messages',
  ): StoredEvent[] {
    if (count <= 0) return []
    // Query the caller's authorized view. Keep event coordinates, even when
    // skipping internal rows. A truncated body cannot establish its message kind.
    const earlier = side === 'before'
    const messages = kind === 'messages'
    const filter = messages
      ? `AND seq ${earlier ? '>=' : '<='} ? AND type IN ('user/message','assistant/message')
         AND derived = 0 AND truncated = 0 AND text <> ''
         AND CASE WHEN json_valid(body) THEN
           coalesce(json_extract(body,'$.kind'),'') <> 'runtime_context'
           AND coalesce(json_extract(body,'$.system'),0) = 0
           AND coalesce(json_extract(body,'$.stopReason'),'end_turn') = 'end_turn'
           AND CASE json_type(body,'$.content')
             WHEN 'array' THEN NOT EXISTS (
               SELECT 1 FROM json_each(body,'$.content') part
               WHERE CASE WHEN part.type = 'object' THEN
                 (json_extract(part.value,'$.type') IS NOT 'text'
                   AND (docs.type <> 'assistant/message' OR json_extract(part.value,'$.type') IS NOT 'thinking'))
                 OR json_type(part.value,'$.reference') IS NOT NULL
               ELSE 1 END
             )
             ELSE json_type(body,'$.content') IS NULL AND json_type(body,'$.text') = 'text'
           END
         ELSE 0 END`
      : ''
    const sql = `SELECT session_id AS sessionId, seq, ts, type, text, body, truncated, sources
      FROM docs WHERE session_id = ? AND seq >= 1 AND seq ${earlier ? '<' : '>'} ? ${filter}
      ORDER BY seq ${earlier ? 'DESC' : 'ASC'} LIMIT ?`
    const bound = messages ? [seq + (earlier ? -HISTORY_FETCH_CAP : HISTORY_FETCH_CAP)] : []
    const rows = this.db.prepare(sql).all(sessionId, seq, ...bound, count) as Array<{
      sessionId: string
      seq: number
      ts: string
      type: string
      text: string
      body: string
      truncated: number
      sources: string
    }>
    const events = rows.map((row) => ({
      ...row,
      truncated: row.truncated === 1,
      sources: parseSources(row.sources),
    }))
    return side === 'before' ? events.reverse() : events
  }

  private meta(key: string): string | undefined {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as
      | { value: string }
      | undefined
    return row?.value
  }

  private live(): void {
    if (this.closed) throw new HistoryIndexError('INDEX')
  }
}

function visibility(access: HistoryAccess, scoped: boolean): { sql: string; params: string[] } {
  if (scoped) {
    return access.kind === 'local' && access.workspaces
      ? {
          sql: 's.workspace IN (SELECT value FROM json_each(?))',
          params: [JSON.stringify(access.workspaces)],
        }
      : { sql: '1', params: [] }
  }
  const legacy = (alias: string) =>
    `json_extract(${alias}.basis,'$.format')=1 AND json_type(${alias}.basis,'$.incarnation')='text' AND length(json_extract(${alias}.basis,'$.incarnation'))>0
    AND EXISTS (SELECT 1 FROM temp.legacy_instances i WHERE i.session_key=${alias}.session_id AND i.incarnation=json_extract(${alias}.basis,'$.incarnation'))
    AND EXISTS (SELECT 1 FROM main.docs start WHERE start.session_id=${alias}.session_id AND start.seq=coalesce(json_extract(${alias}.basis,'$.boundary'),0)+1
      AND start.type='session/start' AND start.event_id=json_extract(${alias}.basis,'$.incarnation'))`
  if (access.kind === 'local') {
    return {
      sql:
        `(s.principal IS NULL OR s.principal = ?) AND ${legacy('s')}` +
        (access.workspaces ? ' AND s.workspace IN (SELECT value FROM json_each(?))' : ''),
      params: [access.principal, ...(access.workspaces ? [JSON.stringify(access.workspaces)] : [])],
    }
  }
  return {
    sql: `json_extract(s.basis,'$.displayText')=1 AND ${legacy('s')} AND EXISTS (SELECT 1 FROM sessions v WHERE v.session_id=? AND ${legacy('v')}) AND (s.session_id = ? OR (? <> '' AND s.workspace = ? AND (s.principal IS NULL OR s.principal = ?)))`,
    params: [access.self, access.self, access.workspace, access.workspace, access.principal],
  }
}

function toItem(row: HitRow): HistoryItem {
  const item: HistoryItem = {
    sessionId: row.sessionId,
    title: row.title,
    workspace: row.workspace,
    snippet: row.snippet || row.text.slice(0, 160),
    ts: row.ts,
  }
  if (row.seq >= 1) {
    item.seq = row.seq
    item.type = row.type
  }
  return item
}

// Core writes the replacement immediately after the opening marker. Its source list names the
// removed surface nodes even for a replacement in the middle of the conversation.
const compactedOriginals = (scope: string) => `e.lane = CAST(? AS BLOB) AND e.seq IN (
  SELECT source.value FROM docs opening
  JOIN docs replacement ON replacement.session_id = opening.session_id
    AND replacement.lane = opening.lane AND replacement.seq = opening.seq + 1
  CROSS JOIN json_each(replacement.sources) source
  WHERE opening.session_id ${scope} AND opening.lane = CAST(? AS BLOB)
    AND opening.type = 'x/core/compaction-begin' AND replacement.type = 'assistant/message'
    AND replacement.derived = 1
) AND NOT EXISTS (
  SELECT 1 FROM docs opening WHERE opening.session_id = e.session_id AND opening.lane = e.lane
    AND opening.seq = e.seq - 1 AND opening.type = 'x/core/compaction-begin'
)`

function parseSources(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is number => typeof item === 'number')
  } catch {
    return []
  }
}
