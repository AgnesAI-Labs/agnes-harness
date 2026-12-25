import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lastRebuild } from '@agnes/lexical-search'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HistoryIndexError, historyIndexPath, openHistoryIndex as openPublicIndex } from '../src/index.js'
import * as ledgerSource from '../src/ledger.js'
import { sourceStamp } from '../src/ledger.js'
import { EXPLICIT_APPLICATION_ID, upgradeSchema } from '../src/schema.js'
import { HistoryIndex, openHistoryIndex } from '../src/store.js'
import { syncLedger } from '../src/sync.js'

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
function ledger(dir: string, journal: 'WAL' | 'DELETE' = 'WAL') {
  const db = new DatabaseSync(join(dir, 'sessions.db'))
  db.exec(`PRAGMA journal_mode = ${journal}`)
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
    exec: (sql: string) => db.exec(sql),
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
    reassign: (key: string, principal: string) =>
      db
        .prepare('UPDATE session_principal_ownership SET principal_id = ? WHERE session_id = ?')
        .run(principal, key),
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

/** Everything a search can see, plus a check that both FTS indexes match their content table. */
function dump(path: string) {
  const db = new DatabaseSync(path)
  try {
    db.exec(`INSERT INTO docs_fts(docs_fts, rank) VALUES ('integrity-check', 1)`)
    db.exec(`INSERT INTO docs_en(docs_en, rank) VALUES ('integrity-check', 1)`)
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

/** A fixed mtime, as a file system with a coarse clock reports for commits inside one tick. */
const PINNED = 1_700_000_000

function pin(...paths: string[]): void {
  for (const path of paths) utimesSync(path, PINNED, PINNED)
}

function recalled(index: HistoryIndex, query: string, principal = ''): string[] {
  return index
    .query({
      kind: 'recall',
      access: { kind: 'local', principal },
      title: '',
      workspace: '',
      sessionId: '',
      omitSelf: false,
      query,
    })
    .items.map((item) => item.sessionId)
}

function failure(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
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

  it('reads a session longer than one batch across ledger pages, and a second handle adds no duplicates', () => {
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
    const { generation } = first.sync(dir)
    // The second handle saw the commit on its own connections: it reads the ledger but writes nothing.
    expect(second.sync(dir)).toEqual({ synced: true, generation })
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
    const db = new DatabaseSync(path)
    db.exec("DROP TABLE docs_cjk; DELETE FROM meta WHERE key LIKE 'cjk_%'")
    open(path).close()
    const index = new HistoryIndex(db, path)
    indexes.push(index)
    // Without a recorded tokenizer version there is no old tokenizer to name: the record stays as built.
    expect(lastRebuild(db)).toEqual({ reason: 'new', at: expect.any(String) })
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
    const tokens = db.prepare('SELECT 1 FROM docs_cjk LIMIT 1')
    const meta = db.prepare('SELECT key, value FROM meta ORDER BY key')
    const saved = meta.all()
    expect(
      failure(() =>
        index.sync(dir, () => {
          if (db.isTransaction && tokens.get()) throw new HistoryIndexError('DENIED')
        }),
      ),
    ).toMatchObject({ code: 'DENIED' })
    expect(db.isTransaction).toBe(false)
    expect(tokens.get()).toBeUndefined()
    expect(meta.all()).toEqual(saved)
    expect(index.query(request)).toMatchObject({ items: [], partial: true })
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
    expect(lastRebuild(db)).toEqual({ reason: 'tokenizer', from: 'previous-ICU', at: expect.any(String) })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 6 })
    book.close()
  })

  it('lets a second connection that read the legacy version skip the upgrade another one finished', () => {
    const dir = tempDir()
    const book = ledger(dir)
    book.session('a')
    book.say('a', 'alpha bridge repair')
    book.session('b')
    book.say('b', 'kestrel nest survey')
    const path = join(dir, 'history-index.db')
    const legacy = new DatabaseSync(path)
    legacy.exec('PRAGMA application_id = 1095190616') // 0x41474858
    legacy.exec('PRAGMA user_version = 4')
    legacy.exec('CREATE TABLE readers (session_id TEXT NOT NULL, principal TEXT NOT NULL)')
    legacy.close()
    const index = open(path)
    expect(index.sync(dir).synced).toBe(true)
    // As if this connection had read version 4 before the first one upgraded: it re-reads inside its
    // own write transaction and finds version 6.
    using late = new DatabaseSync(path)
    late.exec('PRAGMA busy_timeout = 2000')
    upgradeSchema(late, EXPLICIT_APPLICATION_ID)
    expect(late.prepare('PRAGMA user_version').get()).toEqual({ user_version: 6 })
    expect(dump(path).docs.length).toBeGreaterThan(0)
    expectFresh(dir, path)
    expect(lastRebuild(late)).toEqual({ reason: 'schema', from: '4', at: expect.any(String) })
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

  it('reads the ledger after a commit that reuses the WAL with the mtime pinned', () => {
    const dir = tempDir()
    const book = ledger(dir)
    book.exec('PRAGMA wal_autocheckpoint = 0')
    book.session('base')
    book.many('base', 2000)
    book.exec('PRAGMA wal_checkpoint(RESTART)')
    book.session('x')
    book.say('x', 'osprey sighting')
    const db = join(dir, 'sessions.db')
    const wal = `${db}-wal`
    const files = () => ({
      size: statSync(db).size,
      walSize: statSync(wal).size,
      head: readFileSync(db).subarray(0, 32),
      walHead: readFileSync(wal).subarray(0, 32),
    })
    pin(db, wal)
    const index = open(join(dir, 'history-index.db'))
    index.sync(dir)
    expect(recalled(index, 'osprey')).toEqual(['x'])
    const before = files()
    book.discard('x')
    // The discard is written inside the reused WAL: only the mtime tells it apart.
    expect(files()).toEqual(before)
    pin(db, wal)
    expect(index.sync(dir).synced).toBe(true)
    expect(recalled(index, 'osprey')).toEqual([])
    book.close()
  })

  it('reads the ledger after a rollback-journal delete with the mtime pinned', () => {
    const dir = tempDir()
    const book = ledger(dir, 'DELETE')
    book.session('keep')
    book.say('keep', 'kestrel stays')
    book.session('x')
    book.say('x', 'osprey sighting')
    const db = join(dir, 'sessions.db')
    pin(db)
    const index = open(join(dir, 'history-index.db'))
    index.sync(dir)
    expect(recalled(index, 'osprey')).toEqual(['x'])
    const size = statSync(db).size
    book.discard('x')
    expect(statSync(db).size).toBe(size)
    pin(db)
    expect(index.sync(dir).synced).toBe(true)
    expect(recalled(index, 'osprey')).toEqual([])
    book.close()
  })

  it('hides a session reassigned in place in a side table with the mtime pinned', () => {
    const dir = tempDir()
    const book = ledger(dir)
    const tables = side(dir)
    book.session('a')
    book.say('a', 'kestrel survey')
    tables.workspace('a', '/work/a')
    tables.owner('a', 'owner-a')
    const table = join(dir, 'tables', 'daemon.db')
    pin(table)
    const index = open(join(dir, 'history-index.db'))
    index.sync(dir)
    const listed = () =>
      index
        .query({
          kind: 'list',
          access: { kind: 'local', principal: 'owner-a' },
          query: '',
          title: '',
          workspace: '',
          sessionId: '',
          omitSelf: false,
        })
        .items.map((item) => item.sessionId)
    expect(listed()).toEqual(['a'])
    const size = statSync(table).size
    tables.reassign('a', 'owner-b')
    expect(statSync(table).size).toBe(size)
    pin(table)
    expect(index.sync(dir).synced).toBe(true)
    expect(listed()).toEqual([])
    book.close()
    tables.close()
  })

  it('takes the ledger snapshot inside the index write lock', () => {
    const dir = tempDir()
    const book = ledger(dir)
    book.session('keep')
    book.say('keep', 'kestrel stays')
    book.session('x')
    book.say('x', 'osprey sighting')
    const path = join(dir, 'history-index.db')
    // The worker's handle, and the admin side's raw connection to the same index.
    const worker = open(path)
    worker.sync(dir)
    using admin = new DatabaseSync(path)
    admin.exec('PRAGMA busy_timeout = 2000')
    syncLedger(admin, dir, sourceStamp(dir))
    expect(recalled(worker, 'osprey')).toEqual(['x'])
    using probe = new DatabaseSync(path)
    probe.exec('PRAGMA busy_timeout = 0')
    let locked: boolean | undefined
    const realOpen = ledgerSource.openLedger
    const snapshot = vi.spyOn(ledgerSource, 'openLedger').mockImplementation((dataDir: string) => {
      const reader = realOpen(dataDir)
      try {
        probe.exec('BEGIN IMMEDIATE')
        probe.exec('ROLLBACK')
        locked = false
      } catch {
        locked = true
      }
      // Discarded after the snapshot: this sync still sees x.
      book.discard('x')
      return reader
    })
    try {
      syncLedger(admin, dir, sourceStamp(dir))
    } finally {
      snapshot.mockRestore()
    }
    expect(locked).toBe(true)
    expect(worker.sync(dir).synced).toBe(true)
    expect(recalled(worker, 'osprey')).toEqual([])
    expect(admin.prepare(`SELECT count(*) AS n FROM docs WHERE session_id = 'x'`).get()).toEqual({ n: 0 })
    expect(admin.prepare(`SELECT count(*) AS n FROM sessions WHERE session_id = 'x'`).get()).toEqual({ n: 0 })
    expectFresh(dir, path)
    book.close()
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses side tables it cannot stat instead of reading them as empty',
    () => {
      const dir = tempDir()
      const book = ledger(dir)
      const tables = side(dir)
      book.session('a')
      book.say('a', 'kestrel survey')
      tables.owner('a', 'owner-a')
      tables.close()
      const path = join(dir, 'history-index.db')
      const index = open(path)
      index.sync(dir)
      const shared = () => {
        using db = new DatabaseSync(path)
        return db.prepare('SELECT count(*) AS n FROM sessions WHERE principal IS NULL').get()
      }
      expect(shared()).toEqual({ n: 0 })
      const link = join(dir, 'tables')
      const away = join(dir, 'tables-away')
      renameSync(link, away)
      const outside = tempDir()
      const locked = join(outside, 'locked')
      mkdirSync(join(locked, 'inner'), { recursive: true })
      writeFileSync(join(outside, 'plain-file'), '')
      chmodSync(locked, 0o000)
      try {
        // EACCES through a directory without permissions, ENOTDIR through a plain file.
        for (const target of [join(locked, 'inner'), join(outside, 'plain-file', 'inner')]) {
          symlinkSync(target, link)
          expect(failure(() => index.sync(dir))).toMatchObject({ code: 'LEDGER' })
          expect(shared()).toEqual({ n: 0 })
          expect(index.principals()).toEqual(['owner-a'])
          unlinkSync(link)
        }
      } finally {
        chmodSync(locked, 0o700)
      }
      renameSync(away, link)
      expect(index.sync(dir).synced).toBe(true)
      expect(index.principals()).toEqual(['owner-a'])
      book.close()
    },
  )

  it('compares data_version only within one connection', () => {
    const dir = tempDir()
    const book = ledger(dir, 'DELETE')
    book.session('keep')
    book.say('keep', 'kestrel stays')
    book.session('x')
    book.say('x', 'osprey sighting')
    const db = join(dir, 'sessions.db')
    pin(db)
    const index = open(join(dir, 'history-index.db'))
    index.sync(dir)
    expect(recalled(index, 'osprey')).toEqual(['x'])
    // Another connection deletes x under an exclusive lock: nothing can read the ledger meanwhile.
    using holder = new DatabaseSync(db)
    holder.exec('BEGIN EXCLUSIVE')
    holder.exec(`DELETE FROM events WHERE session_key = 'x'`)
    holder.exec(`DELETE FROM sessions WHERE session_key = 'x'`)
    pin(db)
    expect(failure(() => index.sync(dir))).toMatchObject({ code: 'LEDGER' })
    holder.exec('COMMIT')
    pin(db)
    // The watch reopened its connection: its count is not compared with the one it had before.
    expect(index.sync(dir).synced).toBe(true)
    expect(recalled(index, 'osprey')).toEqual([])
    expect(index.sync(dir).synced).toBe(false)
    // A side table that appears after a sync is read on the next one.
    mkdirSync(join(dir, 'tables'))
    const extra = new DatabaseSync(join(dir, 'tables', 'extra.db'))
    extra.exec(
      'CREATE TABLE session_principal_ownership (session_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL)',
    )
    extra.prepare('INSERT INTO session_principal_ownership VALUES (?, ?)').run('keep', 'owner-a')
    extra.close()
    expect(index.sync(dir).synced).toBe(true)
    expect(index.principals()).toEqual(['owner-a'])
    book.close()
  })

  it('treats a missing ledger as empty and picks it up once created', () => {
    const dir = tempDir()
    const index = open(join(dir, 'history-index.db'))
    expect(index.sync(dir)).toEqual({ generation: 1, synced: true })
    expect(index.sync(dir)).toEqual({ generation: 1, synced: false })
    const book = ledger(dir)
    book.session('late')
    book.say('late', 'osprey arrives')
    expect(index.sync(dir).synced).toBe(true)
    expect(recalled(index, 'osprey')).toEqual(['late'])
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
  db.exec('PRAGMA user_version=7')
  expect(() => HistoryIndex.openV2(dir)).toThrow(expect.objectContaining({ code: 'INDEX' }))
  expect(db.prepare("SELECT value FROM meta WHERE key='sentinel'").get()?.value).toBe('preserved')
  expect(db.prepare('PRAGMA application_id').get()?.application_id).not.toBe(0x41474832)
  expect(path).not.toBe(join(dir, 'history-index-v2', 'index.db'))
  db.close()
  openHistoryIndex(join(dir, 'history-index.db')).close()
})

it('invalidates a directory cursor captured while a writer is between 500-row ledger pages', () => {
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
  const reader = open(path)
  const db = new DatabaseSync(path)
  const writer = new HistoryIndex(db, path)
  indexes.push(writer)
  writer.sync(dir)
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
  const meta = db.prepare('SELECT key, value FROM meta ORDER BY key')
  const watermark = db.prepare("SELECT value FROM meta WHERE key='ledger_rowid'")
  const previous = watermark.get()?.value
  const saved = meta.all()
  const before = dump(path)
  const inProgress = db.prepare(`SELECT 1 FROM sessions WHERE session_id='left' AND title='Harbor'
    AND NOT EXISTS (SELECT 1 FROM docs WHERE text='last message')`)
  try {
    const cursor = reader.query(query).next
    if (!cursor) throw new Error('missing cursor before sync')
    book.title('left', 'Harbor')
    book.many('left', 1200)
    book.say('left', 'last message')
    const interrupt = () => {
      if (inProgress.get()) throw new HistoryIndexError('DENIED')
    }
    const beforeCommit = () => {
      if (watermark.get()?.value !== previous) throw new HistoryIndexError('DENIED')
    }
    for (const check of [interrupt, beforeCommit]) {
      expect(failure(() => writer.sync(dir, check))).toMatchObject({ code: 'DENIED' })
      expect(db.isTransaction).toBe(false)
      expect(meta.all()).toEqual(saved)
      expect(dump(path)).toEqual(before)
      expect(reader.query({ ...query, cursor }).items).toMatchObject([{ sessionId: 'right' }])
    }
    let middle: ReturnType<typeof reader.query> | undefined
    writer.sync(dir, () => {
      if (!middle && inProgress.get()) middle = reader.query(query)
    })
    if (!middle?.next) throw new Error('missing page between ledger pages')
    const next = { ...query, cursor: middle.next }
    expect(reader.query(query).generation).toBe(middle.generation + 1)
    expect(() => reader.query(next)).toThrow(/out of date/)
    expectFresh(dir, path)
  } finally {
    book.close()
    tables.close()
  }
})
