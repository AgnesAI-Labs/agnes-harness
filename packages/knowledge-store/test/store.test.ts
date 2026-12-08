import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lastRebuild, listChunks } from '@agnes/lexical-search'
import { afterEach, describe, expect, it } from 'vitest'
import { APPLICATION_ID, openKnowledgeStore, USER_VERSION } from '../src/index.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function file() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-store-'))
  dirs.push(dir)
  return join(dir, 'kb.db')
}

const me = { principal: 'alice' }
const text = { kind: 'text' } as const

function seed(path: string) {
  let now = Date.UTC(2026, 0, 1)
  const store = openKnowledgeStore(path, () => (now += 1000))
  store.ingest(
    { uri: 'notes', text: 'release train leaves on friday\n\nrollback needs approval', origin: text },
    me,
  )
  store.ingest(
    {
      uri: 'chat',
      turns: [
        { role: 'user', text: 'when does the release train leave' },
        { role: 'assistant', text: 'every friday at noon' },
      ],
      origin: text,
    },
    me,
  )
  store.ingest({ uri: 'notes', text: 'release train leaves on thursday', origin: text }, me)
  store.addClaim(
    {
      subject: 'Release day',
      text: 'The train leaves on Thursday',
      origin: 'source',
      cite: '[kb:notes@v2#L1-1]',
      quote: 'thursday',
    },
    me,
  )
  return store
}

const pragma = (db: DatabaseSync, name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0]
const chunkView = (path: string) => {
  using db = new DatabaseSync(path)
  return listChunks(db).map(({ doc, ord, lineStart, lineEnd, text: body }) => ({
    doc,
    ord,
    lineStart,
    lineEnd,
    body,
  }))
}

describe('knowledge store file', () => {
  it('marks a new file and creates the four tables in WAL mode', () => {
    const path = file()
    openKnowledgeStore(path).close()
    using db = new DatabaseSync(path)
    expect(pragma(db, 'application_id')).toBe(APPLICATION_ID)
    expect(pragma(db, 'user_version')).toBe(USER_VERSION)
    expect(pragma(db, 'journal_mode')).toBe('wal')
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'kb_%' ORDER BY name")
      .all()
    expect(tables.map((t) => t.name)).toEqual(['kb_claims', 'kb_sources', 'kb_turns', 'kb_versions'])
  })

  it('refuses an unknown user_version without touching the tables', () => {
    const path = file()
    seed(path).close()
    {
      using db = new DatabaseSync(path)
      db.exec('PRAGMA user_version = 2')
    }
    expect(() => openKnowledgeStore(path)).toThrow(expect.objectContaining({ code: 'KB_STORE_STALE' }))
    using db = new DatabaseSync(path)
    expect(db.prepare('SELECT count(*) AS n FROM kb_versions').get()?.n).toBe(3)
    expect(pragma(db, 'user_version')).toBe(2)
  })

  it('refuses a file with tables but no application id', () => {
    const path = file()
    {
      using db = new DatabaseSync(path)
      db.exec('CREATE TABLE notes(x)')
    }
    expect(() => openKnowledgeStore(path)).toThrow(expect.objectContaining({ code: 'KB_STORE_STALE' }))
    using db = new DatabaseSync(path)
    expect(pragma(db, 'application_id')).toBe(0)
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((t) => t.name),
    ).toEqual(['notes'])
  })

  it('rebuilds the index from the kb tables when the tokenizer version changes', () => {
    const path = file()
    seed(path).close()
    const before = chunkView(path)
    expect(before.length).toBeGreaterThan(0)
    {
      using db = new DatabaseSync(path)
      db.exec("UPDATE meta SET value = 'old' WHERE key = 'tokenizer_version'; DELETE FROM chunks")
    }
    const store = openKnowledgeStore(path)
    store.close()
    expect(chunkView(path)).toEqual(before)
    using db = new DatabaseSync(path)
    expect(lastRebuild(db)).toMatchObject({ reason: 'tokenizer', from: 'old' })
  })
})

describe('index rebuilds', () => {
  const top = (store: ReturnType<typeof openKnowledgeStore>) =>
    ['release train', 'friday', 'thursday', 'rollback approval'].map((query) =>
      store
        .search({ query, ...me })
        .hits.slice(0, 10)
        .map((h) => [h.uri, h.seq, h.lineStart, h.lineEnd, h.role]),
    )

  it('records an explicit rebuild and returns the same top results after it', () => {
    const path = file()
    const store = seed(path)
    const before = top(store)
    expect(before.flat().length).toBeGreaterThan(0)
    expect(store.rebuildIndex()).toEqual({ docs: 4, chunks: 6 })
    expect(JSON.stringify(top(store))).toBe(JSON.stringify(before))
    store.close()
    using db = new DatabaseSync(path)
    expect(lastRebuild(db)?.reason).toBe('explicit')
  })

  it('rebuilds on open when the kernel schema changed', () => {
    const path = file()
    seed(path).close()
    {
      using db = new DatabaseSync(path)
      db.exec("UPDATE meta SET value = '0' WHERE key = 'schema'")
    }
    openKnowledgeStore(path).close()
    using db = new DatabaseSync(path)
    expect(lastRebuild(db)).toMatchObject({ reason: 'schema', from: '0' })
  })
})

describe('catalog', () => {
  it("follows every version written by another connection and keeps each reader's view apart", () => {
    const path = file()
    const a = openKnowledgeStore(path)
    const b = openKnowledgeStore(path)
    a.ingest({ uri: 'x', text: 'one', origin: text }, me)
    expect(a.catalog(me)).toMatchObject({ records: 1, current: [{ uri: 'x', seq: 1 }] })
    expect(a.catalog({ principal: '' })).toEqual({ records: 0, current: [] })
    b.ingest({ uri: 'x', text: 'two', origin: text }, me)
    expect(a.catalog(me)).toMatchObject({ records: 2, current: [{ uri: 'x', seq: 2 }] })
    b.ingest({ uri: 'x', deleted: true, origin: text }, me)
    expect(a.catalog(me)).toEqual({ records: 3, current: [] })
    expect(a.catalog({ principal: '' })).toEqual({ records: 0, current: [] })
    a.close()
    b.close()
  })
})
