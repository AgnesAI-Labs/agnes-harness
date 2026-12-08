import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { historyIndexPath, openHistoryIndex as openPublicIndex } from '../src/index.js'
import * as ledgerSource from '../src/ledger.js'
import { HistoryIndex, openHistoryIndex } from '../src/store.js'

const dirs: string[] = []
const indexes: HistoryIndex[] = []

afterEach(() => {
  for (const index of indexes.splice(0)) index.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agh-history-sync-'))
  dirs.push(dir)
  return dir
}

/** A ledger shaped like the daemon's: keyed events and a sessions row per session. */
function ledger(dir: string) {
  const db = new DatabaseSync(join(dir, 'sessions.db'))
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`CREATE TABLE IF NOT EXISTS events (
    session_key TEXT NOT NULL, seq INTEGER NOT NULL, ts TEXT NOT NULL, id TEXT NOT NULL, type TEXT NOT NULL,
    origin TEXT NOT NULL, trust TEXT NOT NULL, source_event_seqs TEXT, data TEXT NOT NULL,
    PRIMARY KEY (session_key, seq))`)
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    session_key TEXT PRIMARY KEY, parent_key TEXT, created_at TEXT NOT NULL)`)
  const insert = db.prepare(
    `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const tail = db.prepare('SELECT MAX(seq) AS seq FROM events WHERE session_key = ?')
  const next = (key: string) => ((tail.get(key) as { seq: number | null }).seq ?? 0) + 1
  return {
    session(key: string, parent: string | null = null) {
      db.prepare('INSERT INTO sessions (session_key, parent_key, created_at) VALUES (?, ?, ?)').run(
        key,
        parent,
        `2026-02-01T00:00:00Z#${key}`,
      )
      insert.run(
        key,
        1,
        't',
        key + ':start',
        'session/start',
        'system',
        'trusted',
        null,
        JSON.stringify({ key }),
      )
    },
    say(key: string, text: string, sources?: number[], id?: string) {
      const seq = next(key)
      insert.run(
        key,
        seq,
        `2026-02-01T00:${String(seq).padStart(2, '0')}:00Z`,
        id ?? `${key}:${seq}`,
        'user/message',
        'user',
        'untrusted',
        sources ? JSON.stringify(sources) : null,
        JSON.stringify({ content: [{ type: 'text', text }] }),
      )
    },
    reply(key: string, text: string) {
      const seq = next(key)
      insert.run(
        key,
        seq,
        `2026-02-01T01:${String(seq).padStart(2, '0')}:00Z`,
        `${key}:${seq}`,
        'assistant/message',
        'model',
        'untrusted',
        null,
        JSON.stringify({ content: [{ type: 'text', text }] }),
      )
    },
    title(key: string, title: string) {
      const seq = next(key)
      insert.run(
        key,
        seq,
        '2026-02-01T02:00:00Z',
        `${key}:${seq}`,
        'x/host/session-title',
        'system',
        'trusted',
        null,
        JSON.stringify({ status: 'generated', title }),
      )
    },
    discard(key: string) {
      db.prepare('DELETE FROM events WHERE session_key = ?').run(key)
      db.prepare('DELETE FROM sessions WHERE session_key = ?').run(key)
    },
    many(key: string, count: number) {
      db.exec('BEGIN')
      for (let n = 0; n < count; n++) this.say(key, `bulk line ${n} kestrel`)
      db.exec('COMMIT')
    },
    close: () => db.close(),
  }
}

function side(dir: string) {
  mkdirSync(join(dir, 'tables'), { recursive: true })
  const db = new DatabaseSync(join(dir, 'tables', 'daemon.db'))
  db.exec(
    'CREATE TABLE IF NOT EXISTS session_workspaces (session_key TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT)',
  )
  db.exec(
    'CREATE TABLE IF NOT EXISTS session_principal_ownership (session_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL)',
  )
  db.exec('CREATE TABLE IF NOT EXISTS session_preferences (session_key TEXT PRIMARY KEY, title TEXT)')
  return {
    workspace: (key: string, cwd: string, title: string | null = null) =>
      db.prepare('INSERT OR REPLACE INTO session_workspaces VALUES (?, ?, ?)').run(key, cwd, title),
    owner: (key: string, principal: string) =>
      db.prepare('INSERT OR REPLACE INTO session_principal_ownership VALUES (?, ?)').run(key, principal),
    rename: (key: string, title: string) =>
      db.prepare('INSERT OR REPLACE INTO session_preferences VALUES (?, ?)').run(key, title),
    forget: (key: string) => {
      db.prepare('DELETE FROM session_workspaces WHERE session_key = ?').run(key)
      db.prepare('DELETE FROM session_principal_ownership WHERE session_id = ?').run(key)
    },
    close: () => db.close(),
  }
}

function open(path: string): HistoryIndex {
  const index = openHistoryIndex(path)
  indexes.push(index)
  return index
}

/** Everything a search can see, plus a check that the FTS index matches its content table. */
function dump(path: string) {
  const db = new DatabaseSync(path)
  try {
    db.exec(`INSERT INTO docs_fts(docs_fts, rank) VALUES ('integrity-check', 1)`)
    return {
      sessions: db
        .prepare(
          `SELECT session_id, workspace, title, created_at, parent_id, principal, indexed_seq, indexed_id,
           first_ts, generated_title, prompt FROM sessions ORDER BY session_id`,
        )
        .all(),
      docs: db
        .prepare(
          'SELECT session_id, seq, ts, type, text, body, sources, truncated FROM docs ORDER BY session_id, seq',
        )
        .all(),
      hits: ['kestrel', 'bridge', 'Harbor', 'later'].map((term) =>
        db
          .prepare(
            `SELECT d.session_id, d.seq FROM docs_fts JOIN docs d ON d.rowid = docs_fts.rowid
             WHERE docs_fts MATCH ? ORDER BY d.session_id, d.seq`,
          )
          .all(`"${term}"`),
      ),
    }
  } finally {
    db.close()
  }
}

/** The incremental index must equal one built from nothing over the same ledger. */
function expectFresh(dir: string, incremental: string): void {
  const fresh = join(tempDir(), 'history-index.db')
  open(fresh).sync(dir)
  expect(dump(incremental)).toEqual(dump(fresh))
}

describe('incremental history sync', () => {
  it('matches a fresh build after appends, titles, renames, discards and a rewritten session', () => {
    const dir = tempDir()
    const book = ledger(dir)
    const tables = side(dir)
    book.session('a')
    book.say('a', 'alpha bridge repair')
    book.reply('a', 'the bridge needs bolts')
    book.session('b', 'a')
    book.say('b', 'kestrel nest survey')
    tables.workspace('a', '/work/a')
    tables.workspace('b', '/work/a', 'Workspace title')
    tables.owner('a', 'owner-a')
    tables.owner('b', 'owner-a')
    const path = join(dir, 'history-index.db')
    const index = open(path)
    expect(index.sync(dir)).toEqual({ generation: 1, synced: true })
    expectFresh(dir, path)

    book.title('a', 'Harbor plans')
    book.say('a', 'later question', [1])
    book.session('c')
    book.reply('c', 'no prompt yet')
    expect(index.sync(dir)).toEqual({ generation: 2, synced: true })
    expectFresh(dir, path)

    book.say('c', 'first prompt arrives later')
    tables.rename('b', 'Renamed kestrel work')
    expect(index.sync(dir).generation).toBe(3)
    expectFresh(dir, path)

    book.discard('b')
    tables.forget('b')
    expect(index.sync(dir).generation).toBe(4)
    expectFresh(dir, path)

    book.discard('c')
    book.session('c')
    book.say('c', 'rewritten kestrel', undefined, 'c:new')
    expect(index.sync(dir).generation).toBe(5)
    expectFresh(dir, path)
    book.close()
    tables.close()
  })

  it('reads a session longer than one batch across transactions, and a second handle adds no duplicates', () => {
    const dir = tempDir()
    const book = ledger(dir)
    book.session('long')
    book.many('long', 4500)
    const path = join(dir, 'history-index.db')
    const first = open(path)
    first.sync(dir)
    book.many('long', 10)
    const second = open(path)
    second.sync(dir)
    book.say('long', 'one more kestrel')
    first.sync(dir)
    expect(second.sync(dir).synced).toBe(false)
    const counted = dump(path)
    expect(counted.docs.filter((doc) => doc.session_id === 'long' && Number(doc.seq) >= 1)).toHaveLength(4512)
    expectFresh(dir, path)
    book.close()
  })

  it('backfills legacy rows in bounded batches and resets only CJK on tokenizer changes', () => {
    const dir = tempDir()
    const path = join(dir, 'history-index.db')
    const book = ledger(dir)
    book.session('a')
    book.say('a', '旧城街道设计')
    book.many('a', 2010)
    book.say('a', '高原气候研究')
    const first = open(path)
    first.sync(dir)
    first.close()
    const before = dump(path)
    using db = new DatabaseSync(path)
    db.exec("DROP TABLE docs_cjk; DELETE FROM meta WHERE key LIKE 'cjk_%'")
    const index = open(path)
    const request = {
      kind: 'recall' as const,
      access: { kind: 'local' as const, principal: '' },
      title: '',
      workspace: '',
      sessionId: '',
      omitSelf: false,
      query: '街道',
    }
    expect(index.query(request)).toMatchObject({ items: [], partial: true })
    expect(index.query({ ...request, query: 'kestrel' }).items.length).toBeGreaterThan(0)
    book.say('a', '今日通车计划')
    index.sync(dir)
    expect(index.query(request)).toMatchObject({ items: [{ sessionId: 'a', seq: 2 }], partial: true })
    expect(index.query({ ...request, query: '通车' })).toMatchObject({
      items: [{ seq: 2014 }],
      partial: true,
    })
    expect(index.query({ ...request, query: '高原' }).items).toEqual([])
    expect(
      Number(
        db
          .prepare(
            "SELECT count(*) AS n FROM docs WHERE seq>=1 AND rowid <= (SELECT CAST(value AS INTEGER) FROM meta WHERE key='cjk_backfill_rowid')",
          )
          .get()?.n,
      ),
    ).toBeLessThanOrEqual(2000)
    for (let i = 0; i < 20 && index.query(request).partial; i++) index.sync(dir)
    expect(index.query(request).partial).toBeUndefined()
    expect(db.prepare('SELECT rowid FROM docs WHERE seq<1').all().length).toBeGreaterThan(0)
    expect(
      db.prepare('SELECT rowid FROM docs_cjk WHERE rowid IN (SELECT rowid FROM docs WHERE seq<1)').all(),
    ).toEqual([])
    expect(index.query({ ...request, query: '高原' }).items).toMatchObject([{ seq: 2013 }])
    expect(index.query({ ...request, kind: 'search', sessionId: 'a', query: '高原' }).items).toEqual([])
    expect(dump(path).docs.slice(0, -1)).toEqual(before.docs)
    const current = dump(path)
    db.exec("UPDATE meta SET value='previous-ICU' WHERE key='cjk_tokenizer_version'")
    index.sync(dir)
    expect(index.query(request).partial).toBe(true)
    expect(index.query({ ...request, query: '高原' }).items).toEqual([])
    expect(dump(path)).toEqual(current)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 5 })
    book.close()
  })

  it('drops the title document after ledger deletion while a side table still names the session, like a fresh build', () => {
    const dir = tempDir()
    const book = ledger(dir)
    const tables = side(dir)
    book.session('kept')
    book.say('kept', 'kestrel before the discard')
    tables.workspace('kept', '/work/a', 'Side title')
    const path = join(dir, 'history-index.db')
    const index = open(path)
    index.sync(dir)
    book.discard('kept')
    expect(index.sync(dir).generation).toBe(2)
    expect(
      dump(path)
        .docs.filter((doc) => doc.session_id === 'kept')
        .map((doc) => doc.seq),
    ).toEqual([])
    expectFresh(dir, path)
    book.close()
    tables.close()
  })

  it('leaves a session alone when another process indexed it from a newer commit than this snapshot', () => {
    const dir = tempDir()
    const book = ledger(dir)
    book.session('x')
    book.say('x', 'kestrel one')
    book.say('x', 'kestrel two')
    const path = join(dir, 'history-index.db')
    const index = open(path)
    index.sync(dir)
    const before = dump(path)
    book.say('x', 'kestrel three')
    const realOpen = ledgerSource.openLedger
    // A snapshot taken before x existed, or before its second event, while the index is already past it.
    const stale = vi.spyOn(ledgerSource, 'openLedger').mockImplementation((dataDir: string) => {
      const reader = realOpen(dataDir)
      if (!reader) return reader
      return {
        ...reader,
        sessions: new Map(),
        appended: () => ({ keys: [], rowid: 0 }),
        tail: (key) => (key === 'x' ? 1 : reader.tail(key)),
      }
    })
    try {
      expect(index.sync(dir)).toEqual({ synced: true, generation: 1 })
    } finally {
      stale.mockRestore()
    }
    expect(dump(path)).toEqual(before)
    book.close()
  })

  it('stales a search cursor once an append can reorder bm25 pages', () => {
    const dir = tempDir()
    const book = ledger(dir)
    const tables = side(dir)
    for (const key of ['a', 'b', 'c']) {
      book.session(key)
      book.reply(key, `${key} notes about the harbor and other things`)
      tables.owner(key, 'owner-a')
    }
    const index = open(join(dir, 'history-index.db'))
    index.sync(dir)
    const query = {
      access: { kind: 'local' as const, principal: 'owner-a' },
      kind: 'search' as const,
      query: 'harbor',
      title: '',
      workspace: '',
      sessionId: '',
      omitSelf: false,
      limit: 1,
    }
    const cursor = index.query(query).next
    if (!cursor) throw new Error('expected a next cursor')
    book.session('d')
    book.reply('d', 'harbor')
    tables.owner('d', 'owner-a')
    index.sync(dir)
    expect(() => index.query({ ...query, cursor })).toThrow(/out of date/)
    expect(index.query(query).items.map((item) => item.sessionId)).toEqual(['d'])
    book.close()
    tables.close()
  })
})

it('rejects the other index generation before rebuilding any tables', () => {
  const dir = tempDir()
  const path = HistoryIndex.v2Path(dir)
  expect(historyIndexPath(dir)).toBe(path)
  openPublicIndex(historyIndexPath(dir)).close()
  HistoryIndex.openV2(dir).close()
  const db = new DatabaseSync(path)
  db.exec("INSERT INTO meta(key,value) VALUES ('sentinel','preserved')")
  db.exec('PRAGMA user_version = 1')
  expect(() => openHistoryIndex(path)).toThrow(expect.objectContaining({ code: 'INDEX' }))
  expect(db.prepare("SELECT value FROM meta WHERE key='sentinel'").get()?.value).toBe('preserved')
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
  db.exec('PRAGMA user_version=6')
  expect(() => HistoryIndex.openV2(dir)).toThrow(expect.objectContaining({ code: 'INDEX' }))
  expect(db.prepare("SELECT value FROM meta WHERE key='sentinel'").get()?.value).toBe('preserved')
  expect(db.prepare('PRAGMA application_id').get()?.application_id).not.toBe(0x41474832)
  expect(path).not.toBe(join(dir, 'history-index-v2', 'index.db'))
  db.close()
  openHistoryIndex(join(dir, 'history-index.db')).close()
})

it('invalidates a directory cursor captured between 500-row writer commits', () => {
  const dir = tempDir()
  const book = ledger(dir)
  const tables = side(dir)
  for (const key of ['left', 'right']) {
    book.session(key)
    book.say(key, 'first')
    tables.workspace(key, '/w')
    tables.owner(key, 'owner')
  }
  const path = join(dir, 'history-index.db')
  const writer = open(path)
  writer.sync(dir)
  const reader = open(path)
  const query = {
    kind: 'list',
    access: { kind: 'local', principal: 'owner' },
    query: '',
    title: '',
    workspace: '/w',
    sessionId: '',
    omitSelf: false,
    limit: 1,
  } as const
  const openReal = ledgerSource.openLedger
  let middle: ReturnType<typeof writer.query> | undefined
  const observe = vi.spyOn(ledgerSource, 'openLedger').mockImplementation((root) => {
    const book = openReal(root)
    if (!book) return book
    return {
      ...book,
      events(key, after, limit) {
        if (after >= 500 && !middle) middle = reader.query(query)
        return book.events(key, after, limit)
      },
    }
  })
  try {
    book.many('left', 1200)
    writer.sync(dir)
    if (!middle?.next) throw new Error('missing page between commits')
    expect(reader.query(query).generation).toBeGreaterThan(middle.generation)
    expect(() => reader.query({ ...query, cursor: middle!.next! })).toThrow(/out of date/)
  } finally {
    observe.mockRestore()
    book.close()
    tables.close()
  }
})
