import type { DatabaseSync } from 'node:sqlite'
import type { RebuildReason } from '@agnes/lexical-search'
import { ensureCjk } from './cjk-backfill.js'
import { HistoryIndexError } from './errors.js'

/**
 * v6 holds physical event identity, lane and the session creation/parent basis, and a porter-stemmed
 * English table beside the literal one. An older layout of this index is dropped and indexed again from
 * the ledger on the next sync. A newer one is refused, as an older build refuses this one: it meets an
 * id it does not own or a version above its own, instead of dropping the tables and rebuilding at its
 * own version.
 */
export const SCHEMA_VERSION = 6
/** The index at a path the caller names, where the legacy index lived. */
export const EXPLICIT_APPLICATION_ID = 0x41474845
/** The index in its own directory under the data directory. */
export const DIRECTORY_APPLICATION_ID = 0x41474835
/** The id every layout up to v4 carried at the explicit path. */
const LEGACY_APPLICATION_ID = 0x41474858
/** The id the first layout with the porter table carried at the explicit path, at v5. */
const PORTER_APPLICATION_ID = 0x41474859
/** Every table any version of this index created, dropped before the current layout is created. */
const DROPPED = ['docs_en', 'docs_cjk', 'docs_fts', 'docs', 'readers', 'sessions', 'meta'] as const

function pragmaNumber(db: DatabaseSync, name: 'application_id' | 'user_version'): number {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, number> | undefined
  const value = row?.[name]
  return typeof value === 'number' ? value : Number(value ?? 0)
}

function isCurrent(db: DatabaseSync, applicationId: number): boolean {
  return (
    pragmaNumber(db, 'application_id') === applicationId &&
    pragmaNumber(db, 'user_version') === SCHEMA_VERSION &&
    // Recreating a missing FTS table alone would leave a current watermark
    // over an empty index. Rebuild the owned projection in that case.
    Number(
      db
        .prepare(
          "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('sessions','docs','meta','docs_fts','docs_en')",
        )
        .get()?.n,
    ) === 5
  )
}

/** The DDL keeps the indentation it had when it lived in store.ts, so stored table SQL is unchanged. */
function createTables(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  // Pages are bound to the index file they came from. Looked up first: opening a current index writes nothing.
  if (!db.prepare(`SELECT 1 FROM meta WHERE key = 'instance'`).get())
    db.exec("INSERT OR IGNORE INTO meta VALUES('instance',lower(hex(randomblob(16))))")
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      parent_id TEXT,
      principal TEXT,
      basis TEXT NOT NULL,
      indexed_seq INTEGER NOT NULL DEFAULT 0,
      indexed_id TEXT,
      first_ts TEXT,
      generated_title TEXT,
      prompt TEXT
    )`)
  db.exec('CREATE INDEX IF NOT EXISTS sessions_workspace ON sessions(workspace)')
  db.exec('CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_id, session_id)')
  db.exec(`CREATE TABLE IF NOT EXISTS docs (
      rowid INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_id TEXT,
      digest TEXT,
      trusted_title TEXT,
      derived INTEGER NOT NULL DEFAULT 0,
      lane BLOB NOT NULL,
      ts TEXT NOT NULL,
      type TEXT NOT NULL,
      text TEXT NOT NULL,
      body TEXT NOT NULL,
      sources TEXT NOT NULL,
      truncated INTEGER NOT NULL DEFAULT 0,
      UNIQUE(session_id, seq)
    )`)
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
      text,
      content = 'docs',
      content_rowid = 'rowid',
      tokenize = 'unicode61'
    )`)
  // Same tokenizer as the lexical-search English table, so recall matches word forms; search stays literal.
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS docs_en USING fts5(
      text,
      content = 'docs',
      content_rowid = 'rowid',
      tokenize = 'porter unicode61'
    )`)
}

/**
 * Open-time setup: connection pragmas, then the tables when the file is already at the current version
 * under `applicationId`, or the one-transaction upgrade otherwise.
 */
export function prepareSchema(db: DatabaseSync, applicationId: number): void {
  // journal_mode cannot change inside a transaction.
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA busy_timeout = 2000')
  db.exec('PRAGMA journal_size_limit = 4194304')
  if (!isCurrent(db, applicationId)) {
    upgradeSchema(db, applicationId)
    return
  }
  createTables(db)
  ensureCjk(db)
}

/**
 * Create the current layout in one IMMEDIATE transaction, checking the version again under the write
 * lock: another connection may have upgraded since this one looked. An empty file is new. A file with
 * `applicationId` at an older version is dropped and recreated. So is one with an earlier id when the
 * index is opened at the explicit path: the legacy id at any version, the first porter id up to the
 * current version. Anything else is refused with nothing dropped: a newer version, the id of the other
 * index, a file that is not an index. Any failure rolls back to the file as it was. The tables are left
 * empty with a `last_rebuild` record; the next sync fills them from the ledger.
 */
export function upgradeSchema(db: DatabaseSync, applicationId: number): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    if (isCurrent(db, applicationId)) {
      db.exec('COMMIT')
      createTables(db)
      ensureCjk(db)
      return
    }
    const found = pragmaNumber(db, 'application_id')
    const version = pragmaNumber(db, 'user_version')
    const tables = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'`).get() as {
      n: number
    }
    const explicit = applicationId === EXPLICIT_APPLICATION_ID
    const legacy = explicit && found === LEGACY_APPLICATION_ID
    let cause: { reason: RebuildReason; from?: string }
    if (version > SCHEMA_VERSION && !legacy) throw new HistoryIndexError('INDEX')
    if (found === 0 && tables.n === 0) cause = { reason: 'new' }
    else if (legacy || found === applicationId || (explicit && found === PORTER_APPLICATION_ID))
      cause = { reason: 'schema', from: String(version) }
    else throw new HistoryIndexError('INDEX')
    for (const table of DROPPED) db.exec(`DROP TABLE IF EXISTS ${table}`)
    db.exec(`PRAGMA application_id = ${applicationId}`)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    createTables(db)
    ensureCjk(db)
    db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('last_rebuild', ?)`).run(
      JSON.stringify({ ...cause, at: new Date().toISOString() }),
    )
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
