import { DatabaseSync } from 'node:sqlite'
import { ensureIndex, lastRebuild, rebuildAll, type SearchDocument } from '@agnes/lexical-search'
import { addClaim, correct, retract } from './claims.js'
import { ingest, type SourceRow, type VersionRow, versionColumns, versionDocument } from './ingest.js'
import { read, readSnapshot } from './read.js'
import { search } from './search.js'
import { type Catalog, KnowledgeError, type KnowledgeStore, type Reader } from './types.js'

/** `AGHK`: marks a knowledge base file. */
export const APPLICATION_ID = 0x4147484b
export const USER_VERSION = 1

const TABLES = `
CREATE TABLE IF NOT EXISTS kb_sources (
  id INTEGER PRIMARY KEY,
  uri TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('document','conversation')),
  principal TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS kb_sources_key ON kb_sources (COALESCE(principal, ''), uri);
CREATE TABLE IF NOT EXISTS kb_versions (
  id INTEGER PRIMARY KEY,
  source_id INTEGER NOT NULL REFERENCES kb_sources(id),
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('text','file','web')),
  origin TEXT,
  trust TEXT NOT NULL CHECK (trust IN ('trusted','untrusted')),
  state TEXT NOT NULL CHECK (state IN ('live','deleted')),
  effective_at INTEGER NOT NULL, valid_to INTEGER,
  captured_at INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  text TEXT NOT NULL,
  UNIQUE (source_id, seq));
CREATE INDEX IF NOT EXISTS kb_versions_current ON kb_versions (source_id) WHERE valid_to IS NULL;
CREATE TABLE IF NOT EXISTS kb_turns (
  version_id INTEGER NOT NULL REFERENCES kb_versions(id),
  ord INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  line_start INTEGER NOT NULL, line_end INTEGER NOT NULL,
  PRIMARY KEY (version_id, ord));
CREATE TABLE IF NOT EXISTS kb_claims (
  id INTEGER PRIMARY KEY,
  subject TEXT NOT NULL,
  text TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('source','user','inferred')),
  version_id INTEGER NOT NULL REFERENCES kb_versions(id),
  line_start INTEGER NOT NULL, line_end INTEGER NOT NULL,
  quote TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('current','corrected','retracted')),
  valid_from INTEGER NOT NULL, valid_to INTEGER,
  replaced_by INTEGER REFERENCES kb_claims(id), reason TEXT,
  principal TEXT);
CREATE INDEX IF NOT EXISTS kb_claims_subject ON kb_claims (subject, status);
CREATE INDEX IF NOT EXISTS kb_claims_version ON kb_claims (version_id);
`

const pragma = (db: DatabaseSync, name: string) =>
  Number(Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0] ?? 0)

/** `fresh`: an empty file this store may initialize. Anything but this store's own format is stale. */
function format(db: DatabaseSync): 'ours' | 'fresh' | 'stale' {
  const id = pragma(db, 'application_id')
  const version = pragma(db, 'user_version')
  if (id === APPLICATION_ID && version === USER_VERSION) return 'ours'
  const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as {
    n: number
  }
  return id === 0 && version === 0 && tables.n === 0 ? 'fresh' : 'stale'
}

function stale(file: string): KnowledgeError {
  return new KnowledgeError('KB_STORE_STALE', `${file} is not a knowledge base this version can read.`)
}

/** Every index document, rebuilt from the `kb_*` tables: live versions, then claims. */
export function* documentsFromTables(db: DatabaseSync): Generator<SearchDocument> {
  const versions = db
    .prepare(
      `SELECT ${versionColumns}, s.kind FROM kb_versions v JOIN kb_sources s ON s.id = v.source_id
        WHERE v.state = 'live' ORDER BY v.id`,
    )
    .all() as (VersionRow & { kind: SourceRow['kind'] })[]
  for (const version of versions) yield versionDocument(db, version, version.kind)
  const claims = db
    .prepare('SELECT id, subject, text, line_start, line_end FROM kb_claims ORDER BY id')
    .all() as {
    id: number
    subject: string
    text: string
    line_start: number
    line_end: number
  }[]
  for (const claim of claims)
    yield {
      doc: `c:${claim.id}`,
      title: claim.subject,
      fingerprint: `${claim.id}`,
      chunks: [{ text: claim.text, lineStart: claim.line_start, lineEnd: claim.line_end }],
    }
}

function open(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    if (format(db) === 'stale') throw stale(file)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('BEGIN IMMEDIATE')
    try {
      const found = format(db)
      if (found === 'stale') throw stale(file)
      if (found === 'fresh')
        db.exec(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${USER_VERSION}`)
      db.exec(TABLES)
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
    ensureIndex(db, () => documentsFromTables(db))
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

type CatalogCache = Map<string, { revision: number; catalog: Catalog }>

/** Cached per reader until any connection writes a version: `max(kb_versions.id)` names the state. */
export function catalog(db: DatabaseSync, r: Reader, cache: CatalogCache = new Map()): Catalog {
  return readSnapshot(db, () => {
    const { revision } = db.prepare('SELECT coalesce(max(id), 0) AS revision FROM kb_versions').get() as {
      revision: number
    }
    const cached = cache.get(r.principal)
    if (cached?.revision === revision)
      return { records: cached.catalog.records, current: [...cached.catalog.current] }
    const records = db
      .prepare(
        `SELECT count(*) AS n FROM kb_versions v JOIN kb_sources s ON s.id = v.source_id
          WHERE s.principal IS NULL OR s.principal = ?`,
      )
      .get(r.principal) as { n: number }
    const current = db
      .prepare(
        `SELECT s.uri, v.title, v.seq, v.effective_at AS effectiveAt, v.trust
          FROM kb_versions v JOIN kb_sources s ON s.id = v.source_id
          WHERE v.valid_to IS NULL AND v.state = 'live' AND (s.principal IS NULL OR s.principal = ?)
          ORDER BY v.effective_at DESC, s.uri, s.id`,
      )
      .all(r.principal) as Catalog['current']
    const result = { records: records.n, current: current.map((row) => ({ ...row })) }
    cache.set(r.principal, { revision, catalog: result })
    return result
  })
}

/** Opens (creating when absent) the knowledge base at `file`. `clock` is for loading scripts and tests. */
export function openKnowledgeStore(file: string, clock: () => number = Date.now): KnowledgeStore {
  const db = open(file)
  const catalogs: CatalogCache = new Map()
  return {
    ingest: (i, w) => ingest(db, i, w, clock()),
    addClaim: (c, w) => addClaim(db, c, w, clock()),
    correct: (c, w) => correct(db, c, w, clock()),
    retract: (c, w) => retract(db, c, w, clock()),
    search: (q) => search(db, q, clock()),
    read: (q) => read(db, q, clock()),
    catalog: (r) => catalog(db, r, catalogs),
    rebuildIndex: () => {
      rebuildAll(db, documentsFromTables(db), { reason: 'explicit' })
      const note = lastRebuild(db)
      return { docs: note?.docs ?? 0, chunks: note?.chunks ?? 0 }
    },
    close: () => db.close(),
  }
}
