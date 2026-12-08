import type { DatabaseSync } from 'node:sqlite'
import type { RebuildReason } from '@agnes/lexical-search'
import { ensureCjk } from './cjk-backfill.js'
import { HistoryIndexError } from './errors.js'

/**
 * v5 adds a porter-stemmed English table beside the literal one. Any other layout of this index is
 * dropped and indexed again from the ledger on the next sync.
 */
export const SCHEMA_VERSION = 5
/**
 * New with v5, so an older build meets a file it does not own and refuses it instead of dropping the
 * tables and rebuilding at its own version.
 */
export const APPLICATION_ID = 0x41474859
const LEGACY_APPLICATION_ID = 0x41474858
/** Every table any version of this index created, dropped before the current layout is created. */
const DROPPED = ['docs_en', 'docs_cjk', 'docs_fts', 'docs', 'readers', 'sessions', 'meta'] as const

function pragmaNumber(db: DatabaseSync, name: 'application_id' | 'user_version'): number {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, number> | undefined
  const value = row?.[name]
  return typeof value === 'number' ? value : Number(value ?? 0)
}

function isCurrent(db: DatabaseSync): boolean {
  return (
    pragmaNumber(db, 'application_id') === APPLICATION_ID &&
    pragmaNumber(db, 'user_version') === SCHEMA_VERSION
  )
}

/** The DDL keeps the indentation it had when it lived in store.ts, so stored table SQL is unchanged. */
function createTables(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      parent_id TEXT,
      principal TEXT,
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
 * Open-time setup: connection pragmas, then the tables when the file is already at the current version,
 * or the one-transaction upgrade otherwise.
 */
export function prepareSchema(db: DatabaseSync): void {
  // journal_mode cannot change inside a transaction.
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA busy_timeout = 2000')
  db.exec('PRAGMA journal_size_limit = 4194304')
  if (!isCurrent(db)) {
    upgradeSchema(db)
    return
  }
  createTables(db)
  ensureCjk(db)
}

/**
 * Create the current layout in one IMMEDIATE transaction, checking the version again under the write
 * lock: another connection may have upgraded since this one looked. An empty file is new; a file with
 * the legacy id is dropped and recreated; anything else is refused with nothing dropped. Any failure
 * rolls back to the file as it was. The tables are left empty with a `last_rebuild` record; the next
 * sync fills them from the ledger.
 */
export function upgradeSchema(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    if (isCurrent(db)) {
      db.exec('COMMIT')
      createTables(db)
      ensureCjk(db)
      return
    }
    const applicationId = pragmaNumber(db, 'application_id')
    const tables = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'`).get() as {
      n: number
    }
    let cause: { reason: RebuildReason; from?: string }
    if (applicationId === 0 && tables.n === 0) cause = { reason: 'new' }
    else if (applicationId === LEGACY_APPLICATION_ID)
      cause = { reason: 'schema', from: String(pragmaNumber(db, 'user_version')) }
    else throw new HistoryIndexError('INDEX')
    for (const table of DROPPED) db.exec(`DROP TABLE IF EXISTS ${table}`)
    db.exec(`PRAGMA application_id = ${APPLICATION_ID}`)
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
