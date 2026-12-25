import { type BigIntStats, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { HistoryIndexError } from './errors.js'
import { displayedData } from './model-body.js'
import { eventBody, extractText, projectionHash, type TextBlock } from './text.js'
import type { HistoryAccess } from './types.js'

const TITLE_EVENT = 'x/host/session-title'

export type SessionBasis = {
  /** Reindex cached text once, even if the ledger head has not advanced. */
  displayText: 1
  format: number
  incarnation: string | null
  boundary: number | null
  edge: {
    delegationKind: string
    parentKey: string
    parentIncarnation: string
    boundarySeq: number
    boundaryEventId: string
  } | null
}
export type LedgerSession = {
  basis: string
  parentId: string | null
  createdAt: string
  /** The ledger's append watermark: the seq of the session's last event, when the ledger records one. */
  head?: number
}

export type LedgerEvent = {
  derived?: boolean
  digest?: string | null
  lane?: Uint8Array
  sessionId: string
  seq: number
  /** The ledger's event id: the index checks it to tell an appended session from a rewritten one. */
  id: string | null
  ts: string
  type: string
  text: string
  body: string
  truncated: boolean
  sources: number[]
  /** The generated session title a trusted title event carries. */
  title?: string
}

export type SideTables = {
  workspaces: Map<string, WorkspaceRow>
  principals: Map<string, string>
  titles: Map<string, { incarnation: string; title: string }>
}

/** One read transaction over the ledger, so every answer comes from the same commit. */
export type LedgerReader = {
  sessions: ReadonlyMap<string, LedgerSession>
  /**
   * Sessions with an event stored after `rowid`, and the highest rowid now. Only a session without a
   * ledger row depends on this to be found; the ledger writes that row with the session's first event.
   */
  appended(rowid: number): { keys: string[]; rowid: number }
  tail(sessionId: string): number | undefined
  idAt(sessionId: string, seq: number): string | null | undefined
  events(sessionId: string, after: number, limit: number): LedgerEvent[]
  /**
   * Whether the newest commit, read outside this snapshot, still holds the session up to `seq` with event
   * `id` there. Asked before the index drops what another process indexed from a later snapshot.
   */
  holds(sessionId: string, seq: number, id: string | null, basis?: SessionBasis): boolean
  close(): void
}

type WorkspaceRow = { cwd: string }
type EventRow = {
  integrity_digest?: string
  lane?: Uint8Array | string
  seq: number
  id: string | null
  ts: string | number
  type: string
  origin: string
  trust: string
  source_event_seqs: string | null
  data: string
}

/**
 * Only ENOENT means a source is not there. Any other failure (EACCES, ENOTDIR on a path through a file)
 * means it cannot be read, which must not pass for an empty ledger or empty side tables.
 */
function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/** The sorted entries of `tables/`, none when the directory does not exist. Throws on any other error. */
function tableEntries(dataDir: string): string[] {
  const dir = join(dataDir, 'tables')
  try {
    statSync(dir)
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  return readdirSync(dir).sort()
}

function stampFile(path: string): string | undefined {
  try {
    const stat = statSync(path)
    return `${path}:${stat.mtimeMs}:${stat.size}`
  } catch (error) {
    return isMissing(error) ? `${path}:missing` : undefined
  }
}

/**
 * Size and mtime of the ledger, the side tables and their WALs; undefined when any of them cannot be
 * read. The -shm file is left out: a reader writes its read mark there. A commit that rewrites pages in
 * place can leave all of these as they were on a coarse clock, so `SourceWatch` is checked as well.
 */
export function sourceStamp(dataDir: string): string | undefined {
  const parts: string[] = []
  try {
    const names = tableEntries(dataDir).filter((name) => name.endsWith('.db') || name.endsWith('.db-wal'))
    const paths = [
      ...['sessions.db', 'sessions.db-wal'].map((name) => join(dataDir, name)),
      ...names.map((name) => join(dataDir, 'tables', name)),
    ]
    for (const path of paths) {
      const part = stampFile(path)
      if (part === undefined) return undefined
      parts.push(part)
    }
  } catch {
    return undefined
  }
  return 'lineage/3|' + parts.join('|')
}

function sourceDatabases(dataDir: string): string[] {
  const names = tableEntries(dataDir).filter((name) => name.endsWith('.db'))
  return [join(dataDir, 'sessions.db'), ...names.map((name) => join(dataDir, 'tables', name))]
}

export function directoryIdentity(dataDir: string, indexPath: string): string | undefined {
  try {
    const files: { path: string; realpath: string; id: string }[] = []
    for (const path of [indexPath, ...sourceDatabases(dataDir)]) {
      const file = statSync(path, { bigint: true, throwIfNoEntry: false })
      if (!file?.isFile() || file.dev === 0n || file.ino === 0n) return undefined
      const id = `${file.dev}:${file.ino}`
      if (id === files[0]?.id) throw new HistoryIndexError('INDEX')
      files.push({ path, realpath: realpathSync.native(path), id })
    }
    return JSON.stringify(files)
  } catch (error) {
    if (error instanceof HistoryIndexError) throw error
    return undefined
  }
}

type Watched = { db: DatabaseSync; serial: number }

/**
 * One read-only connection per ledger and side-table database, kept between syncs. `PRAGMA
 * data_version` on a connection changes whenever another connection commits, in WAL and rollback
 * journal mode alike, which size and mtime miss when a commit rewrites pages in place. The value is
 * only comparable on the connection that read it, so each part names its connection: a reopened
 * connection never matches what an earlier one read. Replacing a source file while it is watched is
 * not supported; close the index first.
 */
export class SourceWatch {
  private readonly watched = new Map<string, Watched>()
  private opened = 0

  /**
   * `${path}:${connection}:${data_version}` per database, `${path}:missing` for an absent ledger, in
   * sourceStamp's order. Undefined when any source cannot be read; the failing connection is closed.
   */
  versions(dataDir: string): string | undefined {
    let paths: string[]
    try {
      paths = sourceDatabases(dataDir)
    } catch {
      return undefined
    }
    const parts: string[] = []
    for (const path of paths) {
      const part = this.version(path)
      if (part === undefined) return undefined
      parts.push(part)
    }
    for (const [path, watched] of this.watched) {
      if (paths.includes(path)) continue
      watched.db.close()
      this.watched.delete(path)
    }
    return parts.join('|')
  }

  close(): void {
    for (const watched of this.watched.values()) watched.db.close()
    this.watched.clear()
  }

  private version(path: string): string | undefined {
    try {
      statSync(path)
    } catch (error) {
      this.drop(path)
      return isMissing(error) ? `${path}:missing` : undefined
    }
    try {
      let watched = this.watched.get(path)
      if (!watched) {
        const db = new DatabaseSync(path, { readOnly: true })
        watched = { db, serial: ++this.opened }
        this.watched.set(path, watched)
        db.exec('PRAGMA query_only = ON')
      }
      const row = watched.db.prepare('PRAGMA data_version').get() as { data_version: number } | undefined
      if (typeof row?.data_version !== 'number') throw new Error('no data_version')
      return `${path}:${watched.serial}:${row.data_version}`
    } catch {
      this.drop(path)
      return undefined
    }
  }

  private drop(path: string): void {
    const watched = this.watched.get(path)
    if (!watched) return
    this.watched.delete(path)
    watched.db.close()
  }
}

function tableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{
    name: string
  }>
  return new Set(rows.map((row) => row.name))
}

function columnNames(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return new Set(rows.map((row) => row.name))
}

function generatedTitle(data: unknown, origin: string, trust: string): string | undefined {
  if (origin !== 'system' || trust !== 'trusted' || data === null || typeof data !== 'object')
    return undefined
  const record = data as { status?: unknown; title?: unknown }
  if (record.status !== 'generated' || typeof record.title !== 'string') return undefined
  const title = record.title.trim()
  return title ? title.slice(0, 256) : undefined
}

function sourcesOf(raw: string | null): number[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is number => typeof item === 'number' && Number.isSafeInteger(item) && item >= 1,
    )
  } catch {
    return []
  }
}

/** Daemon side tables: workspace, owner and user title per session. */
export function readSideTables(dataDir: string, check?: () => void): SideTables {
  const workspaces = new Map<string, WorkspaceRow>()
  const principals = new Map<string, string>()
  const titles: SideTables['titles'] = new Map()
  const dir = join(dataDir, 'tables')
  try {
    for (const name of tableEntries(dataDir)) {
      if (!name.endsWith('.db')) continue
      check?.()
      const db = new DatabaseSync(join(dir, name), { readOnly: true })
      try {
        db.exec('PRAGMA query_only = ON')
        const tables = tableNames(db)
        if (tables.has('session_workspaces')) readWorkspaces(db, workspaces)
        check?.()
        if (tables.has('session_principal_ownership')) readPrincipals(db, principals)
        check?.()
        if (tables.has('session_preferences') && tables.has('session_title_instances')) readTitles(db, titles)
      } finally {
        db.close()
      }
    }
  } catch (error) {
    if (error instanceof HistoryIndexError) throw error
    throw new HistoryIndexError('LEDGER')
  }
  return { workspaces, principals, titles }
}

function readWorkspaces(db: DatabaseSync, into: Map<string, WorkspaceRow>): void {
  const columns = columnNames(db, 'session_workspaces')
  if (!columns.has('session_key') || !columns.has('cwd')) throw new HistoryIndexError('LEDGER')
  const rows = db.prepare('SELECT session_key, cwd FROM session_workspaces').all() as Array<{
    session_key: string
    cwd: string
  }>
  for (const row of rows) {
    if (!row.session_key || row.session_key.includes('\u0000') || !row.cwd || row.cwd.includes('\u0000'))
      continue
    const next: WorkspaceRow = { cwd: row.cwd }
    const current = into.get(row.session_key)
    if (current && current.cwd !== next.cwd) throw new HistoryIndexError('LEDGER')
    into.set(row.session_key, next)
  }
}

function readPrincipals(db: DatabaseSync, into: Map<string, string>): void {
  const rows = db.prepare(`SELECT session_id, principal_id FROM session_principal_ownership`).all() as Array<{
    session_id: string
    principal_id: string
  }>
  for (const row of rows) {
    if (!row.session_id || !row.principal_id) continue
    if (row.session_id.includes('\u0000') || row.principal_id.includes('\u0000')) continue
    const current = into.get(row.session_id)
    if (current !== undefined && current !== row.principal_id) throw new HistoryIndexError('LEDGER')
    into.set(row.session_id, row.principal_id)
  }
}

function readTitles(db: DatabaseSync, into: SideTables['titles']): void {
  const rows = db
    .prepare(
      'SELECT session_key, title, incarnation FROM session_preferences JOIN session_title_instances USING(session_key,title)',
    )
    .all() as Array<{ session_key: string; title: string; incarnation: string }>
  for (const row of rows) {
    if (
      typeof row.title !== 'string' ||
      !row.title.trim() ||
      typeof row.incarnation !== 'string' ||
      !row.incarnation
    )
      continue
    const previous = into.get(row.session_key)
    if (previous && (previous.title !== row.title || previous.incarnation !== row.incarnation))
      throw new HistoryIndexError('LEDGER')
    into.set(row.session_key, { incarnation: row.incarnation, title: row.title })
  }
}

export type ProjectionInput = {
  type: string
  ts: string | number
  origin: string
  trust: string
  data: unknown
  sourceEventSeqs?: readonly number[]
}

function project(
  e: ProjectionInput,
  sources: number[],
  raw: string,
  coverage?: ReadonlyMap<object, TextBlock>,
) {
  const derived =
    e.type === 'x/core/context-summary' ||
    (e.type === 'assistant/message' && sources.length > 0) ||
    (e.type === 'tool/result' &&
      /^tool:session_(?:search|recall|trace|event_search|event_read|event_trace|ref_read)$/.test(e.origin))
  const packed = eventBody(raw)
  const title = e.type === TITLE_EVENT ? generatedTitle(e.data, e.origin, e.trust) : undefined
  return {
    text: e.data === undefined ? '' : extractText(displayedData(e.type, e.data), coverage),
    body: packed.body,
    truncated: packed.truncated,
    sources,
    derived,
    ...(title ? { title } : {}),
  }
}

// A bounded JS slice can end inside a surrogate pair. SQLite stores that
// final orphan as U+FFFD, which is what the verified projection must hash.
const sqlitePrefix = (text: string) => (/[\uD800-\uDBFF]$/u.test(text) ? `${text.slice(0, -1)}\uFFFD` : text)

/** Bind all displayed/indexed columns to the physical event independently replayed by the verifier. */
export function physicalProjectionHash(e: ProjectionInput, coverage?: ReadonlyMap<object, TextBlock>) {
  const p = project(e, [...(e.sourceEventSeqs ?? [])], JSON.stringify(e.data), coverage)
  return projectionHash([
    e.type,
    String(e.ts),
    sqlitePrefix(p.text),
    sqlitePrefix(p.body),
    Number(p.truncated),
    JSON.stringify(p.sources),
    p.title ?? null,
    Number(p.derived),
  ])
}

function toEvent(sessionId: string, row: EventRow): LedgerEvent {
  let data: unknown
  try {
    data = JSON.parse(row.data)
  } catch {
    data = undefined
  }
  const sources = sourcesOf(row.source_event_seqs)
  return {
    sessionId,
    seq: row.seq,
    lane: typeof row.lane === 'string' ? Buffer.from(row.lane) : (row.lane ?? Buffer.from('main')),
    digest: row.integrity_digest ?? null,
    id: row.id ?? null,
    ts: String(row.ts),
    type: row.type,
    ...project(
      { ...row, data },
      sources,
      row.integrity_digest && data !== undefined ? JSON.stringify(data) : row.data,
    ),
  }
}

/** Pre-versioned ledgers predate v2 metadata. Every physical parent must also be legacy. */
function legacyHeader(tables: Set<string>, columns: Set<string>) {
  const hasMetadata = tables.has('ledger_context_sessions_v2')
  const format = columns.has('format_version') ? 'format_version' : hasMetadata ? 'NULL' : '1'
  const metadata = hasMetadata
    ? 'EXISTS(SELECT 1 FROM ledger_context_sessions_v2 m WHERE m.session_key=s.session_key)'
    : '0'
  return { format, metadata }
}

function legacyLineage(db: DatabaseSync, tables: Set<string>, columns: Set<string>) {
  const { format, metadata } = legacyHeader(tables, columns)
  const header = db.prepare(
    `SELECT parent_key, ${format} AS format, ${metadata} AS has_metadata FROM sessions s WHERE s.session_key=?`,
  )
  return (key: string) => {
    const seen = new Set<string>()
    for (;;) {
      if (seen.has(key) || seen.size >= 64) return false
      seen.add(key)
      const row = header.get(key)
      if (!row || row.format !== 1 || row.has_metadata) return false
      if (row.parent_key === null) return true
      if (typeof row.parent_key !== 'string' || !row.parent_key) return false
      key = row.parent_key
    }
  }
}

function readSessions(db: DatabaseSync, tables: Set<string>, check?: () => void): Map<string, LedgerSession> {
  const sessions = new Map<string, LedgerSession>()
  if (!tables.has('sessions')) return sessions
  const columns = columnNames(db, 'sessions')
  const legacy = legacyLineage(db, tables, columns)
  const head =
    columns.has('head_version') && columns.has('head_seq')
      ? 'head_version, head_seq'
      : 'NULL AS head_version, NULL AS head_seq'
  const format = columns.has('format_version') ? 'format_version' : '1'
  const boundary = columns.has('boundary_seq') ? 'boundary_seq' : 'NULL'
  const meta = tables.has('ledger_context_sessions_v2')
    ? '(SELECT metadata FROM ledger_context_sessions_v2 m WHERE m.session_key=s.session_key)'
    : 'NULL'
  const creation = columnNames(db, 'events').has('id')
    ? db.prepare(
        "SELECT id FROM events WHERE session_key=? AND seq=? AND type='session/start' AND json_valid(data) AND json_extract(data,'$.key')=?",
      )
    : undefined
  const rows = db
    .prepare(
      `SELECT session_key, parent_key, created_at, ${head}, ${format} AS format, ${boundary} AS boundary, ${meta} AS metadata FROM sessions s`,
    )
    .iterate() as Iterable<{
    session_key: string
    format: number
    boundary: number | null
    metadata: string | null
    parent_key: string | null
    created_at: string
    head_version: number | null
    head_seq: number | null
  }>
  for (const row of rows) {
    check?.()
    const parent = row.parent_key && row.parent_key !== row.session_key ? row.parent_key : null
    const watermark =
      row.head_version === 1 && Number.isSafeInteger(row.head_seq) ? { head: row.head_seq as number } : {}
    const start = creation?.get(row.session_key, (row.boundary ?? 0) + 1, row.session_key)?.id
    const basis: SessionBasis = {
      displayText: 1,
      format: row.format === 1 && !legacy(row.session_key) ? 0 : row.format,
      incarnation: typeof start === 'string' ? start : null,
      boundary: row.boundary,
      edge: row.format === 2 && row.metadata ? (JSON.parse(row.metadata)?.parentAnchor ?? null) : null,
    }
    sessions.set(row.session_key, {
      basis: JSON.stringify(basis),
      parentId: parent,
      createdAt: String(row.created_at ?? ''),
      ...watermark,
    })
  }
  return sessions
}

function legacyInstances(db: DatabaseSync): string {
  const allowed = new Map<string, string>()
  const tables = tableNames(db)
  if (tables.has('sessions') && tables.has('events') && columnNames(db, 'events').has('id')) {
    const columns = columnNames(db, 'sessions')
    const start = columns.has('boundary_seq') ? 'coalesce(s.boundary_seq,0)+1' : '1'
    const { format, metadata } = legacyHeader(tables, columns)
    const parents = new Map<string, string | null>()
    const rows = db
      .prepare(`SELECT s.session_key,s.parent_key,e.id FROM sessions s JOIN events e
      ON e.session_key=s.session_key AND e.seq=${start} AND e.type='session/start'
      WHERE ${format}=1 AND NOT (${metadata}) AND typeof(e.id)='text' AND length(e.id)>0
      AND json_valid(e.data) AND json_extract(e.data,'$.key')=s.session_key`)
      .iterate()
    for (const row of rows) {
      const key = row.session_key
      if (typeof key !== 'string' || (row.parent_key !== null && typeof row.parent_key !== 'string')) continue
      if (parents.has(key)) {
        // An ambiguous creation row cannot establish an incarnation.
        parents.set(key, key)
        continue
      }
      parents.set(key, row.parent_key)
      allowed.set(key, String(row.id))
    }
    for (const key of allowed.keys()) {
      let ancestor: string | null | undefined = key
      for (let depth = 0; depth < 64 && typeof ancestor === 'string'; depth++)
        ancestor = parents.get(ancestor)
      if (ancestor !== null) allowed.delete(key)
    }
  }
  return JSON.stringify(Object.fromEntries(allowed))
}

type LegacySource = {
  path: string
  file: BigIntStats
  db: DatabaseSync
  version: StatementSync
  cached?: { version: number; instances: string }
}

function sameLedgerFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.ctimeNs === right.ctimeNs
}

/** Intersect the pinned index with physical v1 instances and recheck the ledger before delivery. */
export class LegacyIdentities {
  private source: LegacySource | undefined

  read<T>(dir: string, read: (instances: string) => T): T {
    const path = join(dir, 'sessions.db')
    let file: BigIntStats
    try {
      file = statSync(path, { bigint: true })
    } catch (error) {
      this.close()
      if (isMissing(error)) return read('{}')
      throw error
    }
    let source = this.source
    if (!source || source.path !== path || !sameLedgerFile(source.file, file)) {
      this.close()
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        source = { path, file, db, version: db.prepare('PRAGMA data_version') }
        this.source = source
      } catch (error) {
        db.close()
        throw error
      }
    }

    const { db, version } = source
    try {
      db.exec('BEGIN')
      const generation = version.get()?.data_version
      if (typeof generation !== 'number') throw new HistoryIndexError('DENIED')
      // Compare data_version on the same connection. An external file change invalidates that connection.
      if (source.cached?.version !== generation)
        source.cached = { version: generation, instances: legacyInstances(db) }
      const result = read(source.cached.instances)
      db.exec('ROLLBACK')
      const current = statSync(path, { bigint: true })
      if (version.get()?.data_version !== generation || !sameLedgerFile(file, current))
        throw new HistoryIndexError('DENIED')
      return result
    } catch (error) {
      this.close()
      throw error
    }
  }

  close(): void {
    this.source?.db.close()
    this.source = undefined
  }
}

export function visibility(access: HistoryAccess, scoped: boolean): { sql: string; params: string[] } {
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
    sql: `json_extract(s.basis,'$.displayText')=1 AND ${legacy('s')} AND 1 = (SELECT 1 FROM sessions v WHERE v.session_id=? AND ${legacy('v')}) AND (s.session_id = ? OR (? <> '' AND s.workspace = ? AND (s.principal IS NULL OR s.principal = ?)))`,
    params: [access.self, access.self, access.workspace, access.workspace, access.principal],
  }
}

/** Read the physical creation row for this invocation, independently of index freshness. */
export function historyIdentity(dataDir: string, session: string) {
  try {
    using db = new DatabaseSync(join(dataDir, 'sessions.db'), { readOnly: true })
    db.exec('BEGIN')
    const cols = columnNames(db, 'sessions')
    if (!cols.has('session_key')) return
    const format = cols.has('format_version') ? 's.format_version' : '1'
    const start = cols.has('boundary_seq') ? 'coalesce(s.boundary_seq,0)+1' : '1'
    const row = db
      .prepare(`SELECT ${format} AS format, e.id FROM sessions s JOIN events e
      ON e.session_key=s.session_key AND e.seq=${start} AND e.type='session/start'
      WHERE s.session_key=? AND json_extract(e.data,'$.key')=s.session_key`)
      .get(session)
    if (!row || typeof row.id !== 'string' || !row.id || (row.format !== 1 && row.format !== 2)) return
    if (row.format === 1 && !legacyLineage(db, tableNames(db), cols)(session)) return
    return { format: row.format, incarnation: row.id }
  } catch {
    return undefined
  }
}

/** Autocommit reads on a second connection, so each sees the newest commit. */
function newestReader(path: string, id: string) {
  let db: DatabaseSync | undefined
  return {
    holds(sessionId: string, seq: number, expected: string | null, basis?: SessionBasis): boolean {
      db ??= new DatabaseSync(path, { readOnly: true })
      if (
        basis?.incarnation &&
        db
          .prepare(`SELECT ${id} FROM events WHERE session_key=? AND seq=?`)
          .get(sessionId, (basis.boundary ?? 0) + 1)?.id !== basis.incarnation
      )
        return false
      if (seq <= 0)
        return db.prepare('SELECT 1 FROM events WHERE session_key = ? LIMIT 1').get(sessionId) !== undefined
      const row = db
        .prepare(`SELECT ${id} FROM events WHERE session_key = ? AND seq = ?`)
        .get(sessionId, seq) as { id: string | null } | undefined
      return row !== undefined && (row.id ?? null) === expected
    },
    close: () => db?.close(),
  }
}

function appendedSince(db: DatabaseSync, rowid: number): { keys: string[]; rowid: number } {
  let top: number
  try {
    top = Number(
      (db.prepare('SELECT MAX(rowid) AS top FROM events').get() as { top: number | null }).top ?? 0,
    )
  } catch {
    // An events table without rowids has nothing to range over; every session is a candidate.
    const rows = db.prepare('SELECT DISTINCT session_key FROM events').all() as Array<{ session_key: string }>
    return { keys: rows.map((row) => row.session_key), rowid: 0 }
  }
  // A top below the mark means rows were removed and rowids can be handed out again.
  const rows = db
    .prepare('SELECT DISTINCT session_key FROM events WHERE rowid > ?')
    .all(top < rowid ? 0 : rowid) as Array<{ session_key: string }>
  return { keys: rows.map((row) => row.session_key), rowid: top }
}

/** Open the ledger read-only, never migrated. Undefined when the data directory has no ledger yet. */
export function openLedger(dataDir: string, check?: () => void): LedgerReader | undefined {
  const path = join(dataDir, 'sessions.db')
  try {
    statSync(path)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw new HistoryIndexError('LEDGER')
  }
  const guard = <T>(read: () => T): T => {
    try {
      return read()
    } catch (error) {
      if (error instanceof HistoryIndexError) throw error
      throw new HistoryIndexError('LEDGER')
    }
  }
  const db = guard(() => new DatabaseSync(path, { readOnly: true }))
  try {
    return guard(() => {
      db.exec('PRAGMA query_only = ON')
      db.exec('BEGIN')
      const tables = tableNames(db)
      if (!tables.has('events')) throw new HistoryIndexError('LEDGER')
      const columns = columnNames(db, 'events')
      const lane = columns.has('lane') ? 'lane' : "'main' AS lane"
      const id = columns.has('id') ? 'id' : 'NULL AS id'
      const tail = db.prepare('SELECT MAX(seq) AS tail FROM events WHERE session_key = ?')
      const at = db.prepare(`SELECT ${id} FROM events WHERE session_key = ? AND seq = ?`)
      const rows = db.prepare(
        `SELECT seq, ${id}, ${lane}, ${columns.has('integrity_digest') ? 'integrity_digest' : 'NULL AS integrity_digest'}, ts, type, origin, trust, source_event_seqs, data FROM events
         WHERE session_key = ? AND seq > ? ORDER BY seq LIMIT ?`,
      )
      const newest = newestReader(path, id)
      return {
        sessions: readSessions(db, tables, check),
        appended: (rowid) => guard(() => appendedSince(db, rowid)),
        tail: (sessionId) =>
          guard(() => {
            const value = (tail.get(sessionId) as { tail: number | null } | undefined)?.tail
            return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
          }),
        idAt: (sessionId, seq) =>
          guard(() => {
            const row = at.get(sessionId, seq) as { id: string | null } | undefined
            return row ? (row.id ?? null) : undefined
          }),
        events: (sessionId, after, limit) =>
          guard(() =>
            (rows.all(sessionId, after, Math.max(0, Math.min(500, limit))) as EventRow[])
              .filter((row) => Number.isSafeInteger(row.seq))
              .map((row) => toEvent(sessionId, row)),
          ),
        holds: (sessionId, seq, expected, basis) =>
          guard(() => newest.holds(sessionId, seq, expected, basis)),
        close: () => {
          newest.close()
          db.close()
        },
      }
    })
  } catch (error) {
    db.close()
    throw error
  }
}
