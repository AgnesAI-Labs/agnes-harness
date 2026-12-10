import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { AliasMap } from './aliases.js'
import { bestPerDoc, fuse } from './fuse.js'
import { buildQuery } from './query.js'
import { tokenize, tokenizerVersion } from './tokenize.js'

/** `title`, when not undefined, replaces the document title for this chunk only. */
export type Chunk = { text: string; lineStart: number; lineEnd: number; title?: string | undefined }
export type SearchDocument = { doc: string; title?: string; fingerprint: string; chunks: readonly Chunk[] }
export type IndexedChunk = Chunk & { id: number; doc: string; ord: number; fingerprint: string }
/** A boolean SQL fragment over the chunk alias `c`, with its values bound through `params`. */
export type SearchFilter = { sql: string; params: readonly SQLInputValue[] }
export type RebuildReason = 'new' | 'schema' | 'tokenizer' | 'explicit'
/** The `last_rebuild` meta record written by the rebuild that produced the current tables. */
export type RebuildNote = {
  reason: RebuildReason
  at: string
  from?: string
  docs?: number
  chunks?: number
  ms?: number
}

/** Version of the table layout. Changing it rebuilds every index on its next `ensureIndex`. */
export const SCHEMA = '1'
const columns = 'c.id, c.doc, c.ord, c.line_start AS lineStart, c.line_end AS lineEnd, c.text, c.fingerprint'

export function transaction<T>(db: DatabaseSync, run: () => T): T {
  const nested = db.isTransaction
  db.exec(nested ? 'SAVEPOINT lexical_write' : 'BEGIN IMMEDIATE')
  try {
    const result = run()
    db.exec(nested ? 'RELEASE lexical_write' : 'COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec(nested ? 'ROLLBACK TO lexical_write; RELEASE lexical_write' : 'ROLLBACK')
    throw error
  }
}

function createTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE chunks(id INTEGER PRIMARY KEY, doc TEXT NOT NULL, ord INTEGER NOT NULL,
      line_start INTEGER NOT NULL, line_end INTEGER NOT NULL, text TEXT NOT NULL, fingerprint TEXT NOT NULL,
      UNIQUE(doc, ord));
    CREATE VIRTUAL TABLE fts_en USING fts5(title, body, tokenize='porter unicode61');
    CREATE VIRTUAL TABLE fts_cjk USING fts5(tokens, tokenize='unicode61');
  `)
}

function titleOf(text: string) {
  const title = tokenize(text)
  return { en: title.english.join(' '), cjk: [...title.words, ...title.bigrams] }
}

/** Returns the number of chunks inserted. */
function insert(db: DatabaseSync, document: SearchDocument): number {
  const chunk = db.prepare(
    'INSERT INTO chunks(doc, ord, line_start, line_end, text, fingerprint) VALUES(?,?,?,?,?,?)',
  )
  const en = db.prepare('INSERT INTO fts_en(rowid,title,body) VALUES(?,?,?)')
  const cjk = db.prepare('INSERT INTO fts_cjk(rowid,tokens) VALUES(?,?)')
  const documentTitle = titleOf(document.title ?? document.doc)
  for (const [ord, part] of document.chunks.entries()) {
    const title = part.title === undefined ? documentTitle : titleOf(part.title)
    const { lastInsertRowid } = chunk.run(
      document.doc,
      ord,
      part.lineStart,
      part.lineEnd,
      part.text,
      document.fingerprint,
    )
    const body = tokenize(part.text)
    en.run(lastInsertRowid, title.en, body.english.join(' '))
    cjk.run(lastInsertRowid, [...title.cjk, ...body.words, ...body.bigrams].join(' '))
  }
  return document.chunks.length
}

function erase(db: DatabaseSync, doc: string) {
  for (const table of ['fts_en', 'fts_cjk'])
    db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT id FROM chunks WHERE doc = ?)`).run(doc)
  db.prepare('DELETE FROM chunks WHERE doc = ?').run(doc)
}

export function upsertDoc(db: DatabaseSync, document: SearchDocument): void {
  transaction(db, () => {
    erase(db, document.doc)
    insert(db, document)
  })
}

export function removeDoc(db: DatabaseSync, doc: string): void {
  transaction(db, () => erase(db, doc))
}

/** Replaces all tables in one transaction and records why in `meta.last_rebuild`; a failure keeps the old record. */
export function rebuildAll(
  db: DatabaseSync,
  documents: Iterable<SearchDocument>,
  cause: { reason: RebuildReason; from?: string } = { reason: 'explicit' },
): void {
  transaction(db, () => {
    const started = performance.now()
    db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.exec('DROP TABLE IF EXISTS chunks; DROP TABLE IF EXISTS fts_en; DROP TABLE IF EXISTS fts_cjk')
    createTables(db)
    let docs = 0
    let chunks = 0
    for (const document of documents) {
      chunks += insert(db, document)
      docs++
    }
    const put = db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)')
    put.run('schema', SCHEMA)
    put.run('tokenizer_version', tokenizerVersion)
    const ms = Math.round((performance.now() - started) * 10) / 10
    const from = cause.from === undefined ? {} : { from: cause.from }
    const note = { reason: cause.reason, ...from, at: new Date().toISOString(), docs, chunks, ms }
    put.run('last_rebuild', JSON.stringify(note))
  })
}

export function ensureIndex(db: DatabaseSync, documents: () => Iterable<SearchDocument>): boolean {
  db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const get = db.prepare('SELECT value FROM meta WHERE key = ?')
  const schema = get.get('schema')?.value
  const tokenizer = get.get('tokenizer_version')?.value
  if (schema === SCHEMA && tokenizer === tokenizerVersion) return false
  const cause: { reason: RebuildReason; from?: string } =
    schema === undefined
      ? { reason: 'new' }
      : schema !== SCHEMA
        ? { reason: 'schema', from: String(schema) }
        : tokenizer === undefined
          ? { reason: 'tokenizer' }
          : { reason: 'tokenizer', from: String(tokenizer) }
  rebuildAll(db, documents(), cause)
  return true
}

/** The record of the last completed rebuild; undefined when there is none or it cannot be read. */
export function lastRebuild(db: DatabaseSync): RebuildNote | undefined {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()
  if (!table) return undefined
  const value = db.prepare("SELECT value FROM meta WHERE key = 'last_rebuild'").get()?.value
  if (typeof value !== 'string') return undefined
  let note: unknown
  try {
    note = JSON.parse(value)
  } catch {
    return undefined
  }
  if (typeof note !== 'object' || note === null) return undefined
  const { reason, at } = note as Partial<RebuildNote>
  return typeof reason === 'string' && typeof at === 'string' ? (note as RebuildNote) : undefined
}

export function listChunks(db: DatabaseSync): IndexedChunk[] {
  return db.prepare(`SELECT ${columns} FROM chunks c ORDER BY doc,ord`).all() as IndexedChunk[]
}

/**
 * Ranks chunks through up to three channels (English, CJK tokens, and isolated Han characters matched in
 * the raw text) fused by reciprocal rank.
 *
 * `where` keeps only chunks the caller may return, inside each channel before its `LIMIT`, so rows it
 * rejects never take a place. Its `sql` is a fixed boolean fragment from the caller's source over the chunk
 * alias `c` (it may use subqueries on other tables of the same database); every value goes through
 * `params`, and the fragment contains no `ORDER BY`, `LIMIT` or `;`. The fragment is not validated; SQLite
 * reports a bad one when the query runs. Ranking statistics still cover the whole table.
 *
 * The channels are separate statements. A caller that needs them, and any metadata it reads for the hits,
 * to see one commit opens `BEGIN` on the same connection, calls `search` and its lookups, then ends it.
 */
export function search(
  db: DatabaseSync,
  input: string,
  options: { aliases?: AliasMap; aggregate?: boolean; limit?: number; where?: SearchFilter } = {},
) {
  const query = buildQuery(input, options.aliases)
  const cap =
    options.limit === undefined || !Number.isFinite(options.limit)
      ? 200
      : Math.max(1, Math.floor(options.limit))
  const filter = options.where ? ` AND (${options.where.sql})` : ''
  const params = options.where?.params ?? []
  const channel = (table: 'fts_en' | 'fts_cjk', match: string): IndexedChunk[] =>
    match
      ? (db
          .prepare(`SELECT ${columns} FROM ${table} JOIN chunks c ON c.id=${table}.rowid
      WHERE ${table} MATCH ?${filter} ORDER BY rank,c.doc,c.ord LIMIT ?`)
          .all(match, ...params, cap) as IndexedChunk[])
      : []
  const single = (chars: string[]): IndexedChunk[] =>
    chars.length
      ? (db
          .prepare(`SELECT ${columns} FROM chunks c
      WHERE (${chars.map(() => 'c.text LIKE ?').join(' OR ')})${filter}
      ORDER BY ${chars.map(() => "(length(c.text) - length(replace(c.text, ?, '')))").join(' + ')} DESC,c.doc,c.ord
      LIMIT ?`)
          .all(...chars.map((char) => `%${char}%`), ...params, ...chars, cap) as IndexedChunk[])
      : []
  const ranked = fuse(
    [channel('fts_en', query.en), channel('fts_cjk', query.cjk), single(query.chars)],
    (chunk) => chunk.id,
  ).map(({ item, score }) => ({ ...item, score }))
  return options.aggregate ? bestPerDoc(ranked, (chunk) => chunk.doc) : ranked
}
