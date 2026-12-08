import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lastRebuild } from '@agnes/lexical-search'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { searchHistoryDirectory } from '../src/directory.js'
import { HistoryIndexError } from '../src/errors.js'
import * as ledger from '../src/ledger.js'
import { sourceStamp } from '../src/ledger.js'
import { type HistoryAccess, type HistoryIndex, openHistoryIndex } from '../src/store.js'

const dirs: string[] = []
const indexes: HistoryIndex[] = []

afterEach(() => {
  for (const index of indexes.splice(0)) index.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agh-history-'))
  dirs.push(dir)
  return dir
}

function sha(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function seed(dir: string): void {
  const ledger = new DatabaseSync(join(dir, 'sessions.db'))
  ledger.exec(`CREATE TABLE events (
    session_key TEXT NOT NULL, seq INTEGER NOT NULL, ts TEXT NOT NULL, id TEXT NOT NULL,
    type TEXT NOT NULL, origin TEXT NOT NULL, trust TEXT NOT NULL, source_event_seqs TEXT, data TEXT NOT NULL
  )`)
  ledger.exec(`CREATE TABLE sessions (
    session_key TEXT PRIMARY KEY, parent_key TEXT, boundary_seq INTEGER, created_at TEXT NOT NULL
  )`)
  const event = ledger.prepare(
    `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const session = ledger.prepare(
    `INSERT INTO sessions (session_key, parent_key, created_at) VALUES (?, ?, ?)`,
  )
  const say = (key: string, seq: number, text: string, sources?: number[]) =>
    event.run(
      key,
      seq,
      `2026-01-01T00:00:0${seq}Z`,
      `${key}:${seq}`,
      'user/message',
      'user',
      'untrusted',
      sources ? JSON.stringify(sources) : null,
      JSON.stringify({ content: [{ type: 'text', text }] }),
    )
  session.run('self', 'parent-secret', '2026-01-01T00:00:00Z')
  session.run('peer', null, '2026-01-01T00:00:01Z')
  session.run('other-owner', null, '2026-01-01T00:00:02Z')
  session.run('away', null, '2026-01-01T00:00:03Z')
  session.run('readerless', null, '2026-01-01T00:00:04Z')
  session.run('parent-secret', null, '2026-01-01T00:00:05Z')
  session.run('child-ok', 'self', '2026-01-01T00:00:06Z')
  session.run('child-secret', 'self', '2026-01-01T00:00:07Z')
  event.run(
    'self',
    1,
    '2026-01-01T00:00:01Z',
    'self:title',
    'x/host/session-title',
    'system',
    'trusted',
    null,
    JSON.stringify({ status: 'generated', title: 'Bridge notes' }),
  )
  say('self', 2, 'alpha bridge repair')
  say('self', 3, 'follow the bridge', [2])
  say('peer', 1, 'alpha bridge repair extra')
  say('other-owner', 1, 'alpha bridge repair secret')
  say('away', 1, 'alpha bridge repair elsewhere')
  say('readerless', 1, 'alpha bridge repair public')
  say('parent-secret', 1, 'hidden parent text')
  say('child-ok', 1, 'visible child')
  say('child-secret', 1, 'hidden child')
  say('secret-only', 1, 'secret')
  ledger.close()

  const tables = join(dir, 'tables')
  mkdirSync(tables)
  const side = new DatabaseSync(join(tables, 'daemon.db'))
  side.exec(`CREATE TABLE session_workspaces (session_key TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT)`)
  side.exec(`CREATE TABLE session_principal_ownership (
    session_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL,
    reservation_kind TEXT NOT NULL, reservation_state TEXT NOT NULL
  )`)
  const workspace = side.prepare(`INSERT INTO session_workspaces (session_key, cwd, title) VALUES (?, ?, ?)`)
  const owner = side.prepare(
    `INSERT INTO session_principal_ownership
     (session_id, principal_id, reservation_kind, reservation_state) VALUES (?, ?, 'new', 'ready')`,
  )
  for (const [key, cwd] of [
    ['self', '/work/a'],
    ['peer', '/work/a'],
    ['other-owner', '/work/a'],
    ['away', '/work/b'],
    ['readerless', '/work/a'],
    ['parent-secret', '/work/b'],
    ['child-ok', '/work/a'],
    ['child-secret', '/work/b'],
    ['secret-only', '/work/a'],
  ] as const) {
    workspace.run(key, cwd, null)
  }
  for (const [key, principal] of [
    ['self', 'owner-a'],
    ['peer', 'owner-a'],
    ['other-owner', 'owner-b'],
    ['away', 'owner-a'],
    ['parent-secret', 'owner-b'],
    ['child-ok', 'owner-a'],
    ['child-secret', 'owner-b'],
    ['secret-only', 'owner-a'],
  ] as const) {
    owner.run(key, principal)
  }
  side.close()
}

function openSeed(before?: (dir: string) => void): {
  dir: string
  index: HistoryIndex
  access: HistoryAccess
} {
  const dir = tempDir()
  seed(dir)
  before?.(dir)
  const index = openHistoryIndex(join(dir, 'history-index.db'))
  indexes.push(index)
  index.sync(dir)
  const access: HistoryAccess = { kind: 'caller', self: 'self', workspace: '/work/a', principal: 'owner-a' }
  return { dir, index, access }
}

describe('history index', () => {
  it('defaults local filters to exact and refuses cursors from a different match mode', () => {
    const { index } = openSeed()
    const base = {
      access: { kind: 'local' as const, principal: 'owner-a' },
      kind: 'list' as const,
      query: '',
      title: '',
      workspace: '/work',
      sessionId: '',
      omitSelf: false,
      limit: 1,
    }
    expect(index.query(base).items).toEqual([])
    const page = index.query({ ...base, workspaceMatch: 'contains' })
    expect(page.items).toHaveLength(1)
    expect(page.next).toBeDefined()
    if (!page.next) throw new Error('Expected a second page')
    expect(() => index.query({ ...base, cursor: page.next as string })).toThrow()
    expect(index.query({ ...base, workspaceMatch: 'contains', cursor: page.next }).items).toHaveLength(1)
  })
  it('keeps caller workspace filters exact even when a fragment matches an authorized workspace', () => {
    const { index, access } = openSeed()
    for (const kind of ['list', 'search'] as const) {
      const result = index.query({
        access,
        kind,
        query: kind === 'search' ? 'alpha' : '',
        title: '',
        workspace: '/work',
        sessionId: '',
        omitSelf: false,
      })
      expect(result.items).toEqual([])
    }
  })
  it('recalls events across terms with the same workspace, owner, omitSelf and beforeSeq filters as search', () => {
    const { dir, index, access } = openSeed()
    const request = { access, title: '', workspace: '', sessionId: '', omitSelf: true, query: 'repair alpha' }
    expect(index.query({ ...request, kind: 'search' }).items).toEqual([])
    const hits = index.query({ ...request, kind: 'recall' }).items
    expect(hits.map((item) => [item.sessionId, item.seq]).sort()).toEqual([
      ['peer', 1],
      ['readerless', 1],
    ])
    expect(index.query({ ...request, kind: 'recall', workspace: '/work' }).items).toEqual([])
    expect(
      index.query({ ...request, kind: 'recall', sessionId: 'self', omitSelf: false, beforeSeq: 2 }).items,
    ).toEqual([])
    const local = index.query({ ...request, kind: 'recall', access: { kind: 'local', principal: 'owner-b' } })
    expect(local.items.map((item) => item.sessionId).sort()).toEqual(['other-owner', 'readerless'])
    const recall = { ...request, kind: 'recall' as const }
    const error = (code: 'INVALID_QUERY' | 'INVALID_CURSOR' | 'FAILED') =>
      expect.objectContaining({ name: 'HistoryIndexError', code })
    expect(() => index.query({ ...recall, query: ' ' })).toThrowError(error('INVALID_QUERY'))
    expect(() => index.query({ ...recall, cursor: 'invalid' })).toThrowError(error('INVALID_CURSOR'))
    using db = new DatabaseSync(join(dir, 'history-index.db'))
    db.exec('DROP TABLE docs_cjk')
    expect(() => index.query({ ...request, kind: 'recall' })).toThrowError(new HistoryIndexError('FAILED'))
    db.exec('DROP TABLE meta')
    expect(() => index.query(recall)).toThrowError(error('FAILED'))
  })

  it('pins recall hits and backfill status to the generation read before a concurrent sync', () => {
    const { dir, index, access } = openSeed()
    const path = join(dir, 'history-index.db')
    const writer = openHistoryIndex(path)
    indexes.push(writer)
    using db = new DatabaseSync(path)
    db.exec("UPDATE meta SET value=(SELECT MAX(rowid) FROM docs) WHERE key='cjk_backfill_end'")
    const request = {
      kind: 'recall' as const,
      access,
      title: '',
      workspace: '',
      sessionId: 'peer',
      omitSelf: true,
      query: 'alpha 橘子',
    }
    const before = index.query(request)
    expect(before.partial).toBe(true)
    expect(before.items.map((row) => row.seq)).toEqual([1])

    using source = new DatabaseSync(join(dir, 'sessions.db'))
    source
      .prepare("INSERT INTO events VALUES ('peer',2,'t2','peer:2','user/message','user','untrusted',NULL,?)")
      .run(JSON.stringify({ content: [{ type: 'text', text: '橘子 alpha' }] }))
    const generation = index.generation.bind(index)
    vi.spyOn(index, 'generation').mockImplementationOnce(() => {
      const at = generation()
      expect(writer.sync(dir)).toEqual({ synced: true, generation: at + 1 })
      return at
    })
    expect(index.query(request)).toEqual(before)
    const after = index.query(request)
    expect(after.generation).toBe(before.generation + 1)
    expect(after.partial).toBeUndefined()
    expect(after.items.map((row) => row.seq).sort()).toEqual([1, 2])
  })

  it('matches regular English inflections and ignores stopwords in recall while search stays literal', () => {
    const { index, access } = openSeed((dir) => {
      const ledger = new DatabaseSync(join(dir, 'sessions.db'))
      const ins = ledger.prepare(
        `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
         VALUES (?, ?, ?, ?, 'user/message', 'user', 'untrusted', NULL, ?)`,
      )
      const put = (sid: string, seq: number, text: string) =>
        ins.run(
          sid,
          seq,
          `2026-01-01T00:00:1${seq}Z`,
          `${sid}:${seq}`,
          JSON.stringify({ content: [{ type: 'text', text }] }),
        )
      put('readerless', 2, 'follow-up appointment confirmed')
      put('peer', 2, `schedule solar upgrade ${'细节。'.repeat(70)}我们使用Kubernetes部署应用`)
      put('peer', 3, 'We deployed the new caching layer; cache entries expire hourly')
      put('readerless', 3, '我们准备deploy应用')
      ledger.close()
    })
    const base = { access, title: '', workspace: '', sessionId: '', omitSelf: true }
    const recalled = (query: string) =>
      index.query({ ...base, kind: 'recall', query }).items.map((item) => [item.sessionId, item.seq])
    // Word forms through the porter table.
    for (const query of ['deploys', 'deploying', 'caches', 'entry'])
      expect(recalled(query)).toContainEqual(['peer', 3])
    // English glued to Han is one unicode61 token; the CJK channel's inflections still reach it.
    for (const query of ['deploying', 'deploys', 'deployed'])
      expect(recalled(query)).toContainEqual(['readerless', 3])
    expect(index.query({ ...base, kind: 'search', query: 'appointments' }).items).toEqual([])
    expect(
      index
        .query({ ...base, kind: 'recall', query: 'appointments' })
        .items.map((item) => [item.sessionId, item.seq]),
    ).toEqual([['readerless', 2]])
    expect(
      index
        .query({ ...base, kind: 'recall', query: "What didn't I confirm about my appointments?" })
        .items.map((item) => [item.sessionId, item.seq]),
    ).toEqual([['readerless', 2]])
    expect(index.query({ ...base, kind: 'search', query: 'upgrading' }).items).toEqual([])
    expect(index.query({ ...base, kind: 'recall', query: 'Kubernetes' }).items).toMatchObject([
      { sessionId: 'peer', seq: 2, snippet: expect.stringContaining('Kubernetes') },
    ])
    expect(
      index
        .query({ ...base, kind: 'recall', query: 'upgrading' })
        .items.map((item) => [item.sessionId, item.seq]),
    ).toEqual([['peer', 2]])
  })

  it('gives every recall hit the snippet of its own event', () => {
    const { index, access } = openSeed((dir) => {
      const ledger = new DatabaseSync(join(dir, 'sessions.db'))
      const ins = ledger.prepare(
        `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
         VALUES (?, ?, ?, ?, 'user/message', 'user', 'untrusted', NULL, ?)`,
      )
      const put = (sid: string, seq: number, text: string) =>
        ins.run(
          sid,
          seq,
          `2026-01-01T00:00:1${seq}Z`,
          `${sid}:${seq}`,
          JSON.stringify({ content: [{ type: 'text', text }] }),
        )
      put('peer', 2, 'The cache layer expired overnight')
      put('readerless', 2, 'Caching rules for the gateway')
      put('peer', 3, '缓存策略需要调整')
      ledger.close()
    })
    const page = index.query({
      access,
      kind: 'recall',
      query: 'caches 缓存',
      title: '',
      workspace: '',
      sessionId: '',
      omitSelf: true,
    })
    const snippets = Object.fromEntries(
      page.items.map((item) => [`${item.sessionId}:${item.seq}`, item.snippet]),
    )
    expect(snippets).toEqual({
      'peer:2': 'The [cache] layer expired overnight',
      'readerless:2': '[Caching] rules for the gateway',
      'peer:3': '缓存策略需要调整',
    })
  })

  it('recalls a single Han character only from events the caller may see', () => {
    const say = (dir: string, events: Array<[string, number, string]>) => {
      const ledger = new DatabaseSync(join(dir, 'sessions.db'))
      const ins = ledger.prepare(
        `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
         VALUES (?, ?, '2026-01-02T00:00:00Z', ?, 'user/message', 'user', 'untrusted', NULL, ?)`,
      )
      for (const [sid, seq, text] of events)
        ins.run(sid, seq, `${sid}:${seq}`, JSON.stringify({ content: [{ type: 'text', text }] }))
      ledger.close()
    }
    const { dir, index, access } = openSeed((dir) =>
      say(dir, [
        ['peer', 2, '把他踢出群聊'],
        ['peer', 3, '踢 一下'],
        ['readerless', 2, '审批后再踢'],
        ['away', 2, '踢 批 另一个工作区'],
        ['self', 4, '踢 批 自己'],
      ]),
    )
    // Indexed later, so these come first in the channel's newest-first order: they would fill its limit
    // if it were applied before the visibility filter.
    say(
      dir,
      Array.from(
        { length: 500 },
        (_, n) => ['other-owner', n + 2, `踢 批 别人 ${n}`] as [string, number, string],
      ),
    )
    index.sync(dir)
    const base = { access, kind: 'recall' as const, title: '', workspace: '', sessionId: '', omitSelf: true }
    expect(index.query({ ...base, query: '踢' }).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: 'peer', seq: 2, snippet: expect.stringContaining('踢出') }),
      ]),
    )
    const both = index.query({ ...base, query: '踢 批', limit: 50 }).items
    expect(both.map((item) => [item.sessionId, item.seq]).sort()).toEqual([
      ['peer', 2],
      ['peer', 3],
      ['readerless', 2],
    ])
    expect(
      index.query({ ...base, access: { kind: 'local', principal: 'owner-b' }, query: '踢' }).items,
    ).toHaveLength(20)
  })

  it('creates the v5 schema: indexed tails, parent index, external-content FTS and a porter English table', () => {
    const { dir, index } = openSeed()
    index.close()
    const db = new DatabaseSync(join(dir, 'history-index.db'), { readOnly: true })
    try {
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 5 })
      expect(db.prepare('PRAGMA application_id').get()).toEqual({ application_id: 1095190617 })
      expect(
        db
          .prepare(`SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`)
          .all(),
      ).toEqual([
        { type: 'index', name: 'sessions_parent' },
        { type: 'index', name: 'sessions_workspace' },
        { type: 'table', name: 'docs' },
        { type: 'table', name: 'docs_cjk' },
        { type: 'table', name: 'docs_cjk_config' },
        { type: 'table', name: 'docs_cjk_content' },
        { type: 'table', name: 'docs_cjk_data' },
        { type: 'table', name: 'docs_cjk_docsize' },
        { type: 'table', name: 'docs_cjk_idx' },
        { type: 'table', name: 'docs_en' },
        { type: 'table', name: 'docs_en_config' },
        { type: 'table', name: 'docs_en_data' },
        { type: 'table', name: 'docs_en_docsize' },
        { type: 'table', name: 'docs_en_idx' },
        { type: 'table', name: 'docs_fts' },
        { type: 'table', name: 'docs_fts_config' },
        { type: 'table', name: 'docs_fts_data' },
        { type: 'table', name: 'docs_fts_docsize' },
        { type: 'table', name: 'docs_fts_idx' },
        { type: 'table', name: 'meta' },
        { type: 'table', name: 'sessions' },
      ])
      expect(
        (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((c) => c.name),
      ).toEqual([
        'session_id',
        'workspace',
        'title',
        'created_at',
        'parent_id',
        'principal',
        'indexed_seq',
        'indexed_id',
        'first_ts',
        'generated_title',
        'prompt',
      ])
      expect(
        db.prepare(`SELECT indexed_seq, indexed_id FROM sessions WHERE session_id = 'self'`).get(),
      ).toEqual({
        indexed_seq: 3,
        indexed_id: 'self:3',
      })
      const fts = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'docs_fts'`).get() as { sql: string }
      expect(fts.sql).toMatch(/content\s*=\s*'docs'/)
      expect(fts.sql).toMatch(/content_rowid\s*=\s*'rowid'/)
      const en = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'docs_en'`).get() as { sql: string }
      expect(en.sql).toMatch(/porter/)
      expect(en.sql).toMatch(/content\s*=\s*'docs'/)
      expect(en.sql).toMatch(/content_rowid\s*=\s*'rowid'/)
      expect(lastRebuild(db)).toEqual({ reason: 'new', at: expect.any(String) })
      expect(
        db
          .prepare(
            `SELECT session_id, principal FROM sessions WHERE session_id IN ('readerless', 'self') ORDER BY session_id`,
          )
          .all(),
      ).toEqual([
        { session_id: 'readerless', principal: null },
        { session_id: 'self', principal: 'owner-a' },
      ])
    } finally {
      db.close()
    }
  })

  it.each([2, 3, 4])(
    'drops a legacy v%i index and recreates it at v5 with a schema rebuild record',
    (version) => {
      const dir = tempDir()
      const path = join(dir, 'history-index.db')
      const old = new DatabaseSync(path)
      old.exec('PRAGMA application_id = 1095190616') // 0x41474858
      old.exec(`PRAGMA user_version = ${version}`)
      old.exec(
        'CREATE TABLE readers (session_id TEXT NOT NULL, principal TEXT NOT NULL, PRIMARY KEY (session_id, principal))',
      )
      old.close()
      const index = openHistoryIndex(path)
      indexes.push(index)
      index.close()
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 5 })
        expect(db.prepare(`SELECT name FROM sqlite_master WHERE name = 'readers'`).get()).toBeUndefined()
        expect(lastRebuild(db)).toEqual({ reason: 'schema', from: String(version), at: expect.any(String) })
      } finally {
        db.close()
      }
    },
  )

  it('rolls back an interrupted upgrade and keeps the legacy index', () => {
    const dir = tempDir()
    const path = join(dir, 'history-index.db')
    const old = new DatabaseSync(path)
    old.exec('PRAGMA application_id = 1095190616') // 0x41474858
    old.exec('PRAGMA user_version = 4')
    old.exec('CREATE TABLE sessions (session_id TEXT PRIMARY KEY, title TEXT NOT NULL)')
    old.exec('CREATE TABLE docs (rowid INTEGER PRIMARY KEY, session_id TEXT NOT NULL, text TEXT NOT NULL)')
    old.exec(`INSERT INTO sessions VALUES ('kept', 'Kept title')`)
    old.exec(`INSERT INTO docs (session_id, text) VALUES ('kept', 'kept text')`)
    // The last table the upgrade drops is a view here, so DROP TABLE fails after the others are gone.
    old.exec('CREATE VIEW meta AS SELECT session_id AS key, title AS value FROM sessions')
    old.close()
    expect(() => openHistoryIndex(path)).toThrowError(expect.objectContaining({ code: 'INDEX' }))
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare('PRAGMA application_id').get()).toEqual({ application_id: 1095190616 })
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 })
      expect(
        db
          .prepare(`SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`)
          .all(),
      ).toEqual([
        { type: 'table', name: 'docs' },
        { type: 'table', name: 'sessions' },
        { type: 'view', name: 'meta' },
      ])
      expect(db.prepare('SELECT session_id, title FROM sessions').all()).toEqual([
        { session_id: 'kept', title: 'Kept title' },
      ])
      expect(db.prepare('SELECT session_id, text FROM docs').all()).toEqual([
        { session_id: 'kept', text: 'kept text' },
      ])
    } finally {
      db.close()
    }
  })

  it('refuses an index with the current application id but another version, and a foreign file with tables', () => {
    for (const [applicationId, version] of [
      [0x41474859, 6],
      [0, 0],
    ] as const) {
      const dir = tempDir()
      const path = join(dir, 'history-index.db')
      const file = new DatabaseSync(path)
      file.exec(`PRAGMA application_id = ${applicationId}`)
      file.exec(`PRAGMA user_version = ${version}`)
      file.exec(`CREATE TABLE notes (body TEXT)`)
      file.exec(`INSERT INTO notes VALUES ('keep me')`)
      file.close()
      expect(() => openHistoryIndex(path)).toThrowError(expect.objectContaining({ code: 'INDEX' }))
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('PRAGMA application_id').get()).toEqual({ application_id: applicationId })
        expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: version })
        expect(db.prepare('SELECT body FROM notes').all()).toEqual([{ body: 'keep me' }])
      } finally {
        db.close()
      }
    }
  })

  it('finds a literal phrase and hides other workspaces, owners, and the caller', () => {
    const { dir, index, access } = openSeed()
    const ledger = sha(join(dir, 'sessions.db'))
    const page = index.query({
      access,
      kind: 'search',
      query: 'alpha bridge',
      title: '',
      workspace: '',
      sessionId: '',
      omitSelf: true,
      limit: 20,
    })
    expect(page.items.map((item) => item.sessionId).sort()).toEqual(['peer', 'readerless'])
    expect(page.items.some((item) => item.snippet.toLowerCase().includes('alpha'))).toBe(true)
    // Whole-ledger hits for 'peer' are collapsed into its title row (titles fall back to the first
    // prompt), so pin the FTS snippet column with a session-scoped search, which skips title matching.
    const scoped = index.query({
      access,
      kind: 'search',
      query: 'alpha bridge',
      title: '',
      workspace: '',
      sessionId: 'peer',
      omitSelf: true,
      limit: 20,
    })
    expect(scoped.items.map((item) => item.snippet)).toEqual(['[alpha bridge] repair extra'])
    expect(sha(join(dir, 'sessions.db'))).toBe(ledger)
    const substring = index.query({
      access,
      kind: 'search',
      query: 'ridg',
      title: '',
      workspace: '',
      // Within a session only event text is searched; title substrings are a session-search feature.
      sessionId: 'peer',
      omitSelf: true,
    })
    expect(substring.items).toEqual([])
    const operators = index.query({
      access,
      kind: 'search',
      query: 'alpha OR secret',
      title: '',
      workspace: '',
      sessionId: '',
      omitSelf: true,
    })
    expect(operators.items).toEqual([])
  })

  it('finds visible renamed and provisional CJK titles while retaining caller and workspace filters', () => {
    // The ledger never rewrites an event, so the provisional prompts are in place before the first sync.
    const { dir, index, access } = openSeed((seeded) => {
      const ledger = new DatabaseSync(join(seeded, 'sessions.db'))
      ledger
        .prepare(
          "UPDATE events SET data = ? WHERE type = 'user/message' AND seq = 1 AND session_key IN ('peer', 'away', 'other-owner')",
        )
        .run(JSON.stringify({ content: [{ type: 'text', text: '读取示例销售 CSV，计算收入。' }] }))
      ledger.close()
    })
    const side = new DatabaseSync(join(dir, 'tables', 'daemon.db'))
    side.exec('CREATE TABLE session_preferences (session_key TEXT PRIMARY KEY, title TEXT)')
    side.prepare('INSERT INTO session_preferences VALUES (?, ?)').run('self', '销售报告（人工标题）')
    side.close()
    const before = sha(join(dir, 'sessions.db'))
    index.sync(dir)
    const query = {
      access,
      kind: 'search' as const,
      query: '销售',
      title: '',
      workspace: '',
      sessionId: '',
      omitSelf: false,
    }
    const page = index.query(query)
    expect(page.items.map((item) => item.sessionId).sort()).toEqual(['peer', 'self'])
    expect(page.items.find((item) => item.sessionId === 'peer')?.title).toBe('读取示例销售 CSV，计算收入。')
    expect(page.items.find((item) => item.sessionId === 'self')?.title).toBe('销售报告（人工标题）')
    expect(index.query({ ...query, omitSelf: true }).items.map((item) => item.sessionId)).toEqual(['peer'])
    expect(index.query({ ...query, query: '%' }).items).toEqual([])
    expect(index.query({ ...query, sessionId: 'peer' }).items).toEqual([])
    expect(sha(join(dir, 'sessions.db'))).toBe(before)
  })

  it('lists titles in the caller workspace, keeps a cursor while nothing indexed changes and rejects it after an append', () => {
    const { dir, index, access } = openSeed()
    const titled = index.query({
      access,
      kind: 'list',
      query: '',
      title: 'Bridge notes',
      workspace: '',
      sessionId: '',
      omitSelf: false,
      limit: 20,
    })
    expect(titled.items.map((item) => item.sessionId)).toEqual(['self'])
    const page = index.query({
      access,
      kind: 'list',
      query: '',
      title: '',
      workspace: '',
      sessionId: '',
      omitSelf: false,
      limit: 1,
    })
    expect(page.items).toHaveLength(1)
    if (!page.next) throw new Error('expected a next cursor')
    const cursor = page.next
    const next = {
      access,
      kind: 'list' as const,
      query: '',
      title: '',
      workspace: '',
      sessionId: '',
      omitSelf: false,
      limit: 1,
      cursor,
    }
    const side = new DatabaseSync(join(dir, 'tables', 'daemon.db'))
    side.exec('CREATE TABLE unrelated (id INTEGER)')
    side.close()
    expect(index.sync(dir)).toEqual({ synced: true, generation: page.generation })
    expect(index.query(next).items).toHaveLength(1)
    const ledger = new DatabaseSync(join(dir, 'sessions.db'))
    ledger
      .prepare(
        `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
         VALUES ('peer', 2, '2026-01-01T00:00:09Z', 'peer:2', 'user/message', 'user', 'untrusted', NULL, ?)`,
      )
      .run(JSON.stringify({ text: 'appended later' }))
    ledger.close()
    expect(index.sync(dir).generation).toBe(page.generation + 1)
    expect(() => index.query(next)).toThrow(HistoryIndexError)
  })

  it('reads an authorized event and marks an unauthorized parent without its id', () => {
    const { index, access } = openSeed()
    const read = index.readEvent(access, 'self', 3, 1, 0)
    expect(index.referenceExcerpt(access, 'peer').text).toContain('alpha bridge repair extra')
    for (const id of ['other-owner', 'away', 'missing'])
      expect(() => index.referenceExcerpt(access, id)).toThrowError(HISTORY_DENIED())
    expect(read.event.sources).toEqual([2])
    expect(read.before.map((event) => event.seq)).toEqual([2])
    expect(read.event.body).toContain('follow the bridge')
    const trace = index.traceSession(access, 'self')
    expect(trace.ancestors).toEqual([{ kind: 'unavailable' }])
    expect(
      trace.descendants.some((node) => node.kind === 'session' && node.session.sessionId === 'child-ok'),
    ).toBe(true)
    expect(JSON.stringify(trace)).not.toContain('parent-secret')
    expect(JSON.stringify(trace)).not.toContain('child-secret')
    expect(() => index.readEvent(access, 'other-owner', 1, 0, 0)).toThrowError(HISTORY_DENIED())
    expect(() => index.readEvent(access, 'missing', 1, 0, 0)).toThrowError(HISTORY_DENIED())
    expect(() => index.readEvent(access, 'self', 99, 0, 0)).toThrowError(/Event not found/)
  })

  it('uses the sole principal for directory search and refuses several owners', () => {
    const dir = tempDir()
    const ledger = new DatabaseSync(join(dir, 'sessions.db'))
    ledger.exec(`CREATE TABLE events (
      session_key TEXT, seq INTEGER, ts TEXT, id TEXT, type TEXT, origin TEXT, trust TEXT,
      source_event_seqs TEXT, data TEXT
    )`)
    ledger.exec(`CREATE TABLE sessions (session_key TEXT PRIMARY KEY, parent_key TEXT, created_at TEXT)`)
    const event = ledger.prepare(
      `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
       VALUES (?, 1, 't', ?, 'user/message', 'user', 'untrusted', NULL, ?)`,
    )
    event.run('mine', 'mine:1', JSON.stringify({ text: 'alpha bridge repair' }))
    event.run('open', 'open:1', JSON.stringify({ text: 'alpha bridge repair public' }))
    event.run('far', 'far:1', JSON.stringify({ text: 'alpha bridge repair elsewhere' }))
    ledger.close()
    mkdirSync(join(dir, 'tables'))
    const side = new DatabaseSync(join(dir, 'tables', 'daemon.db'))
    side.exec(`CREATE TABLE session_workspaces (session_key TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT)`)
    side.exec(
      `CREATE TABLE session_principal_ownership (session_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL)`,
    )
    const workspace = side.prepare(
      `INSERT INTO session_workspaces (session_key, cwd, title) VALUES (?, ?, ?)`,
    )
    workspace.run('mine', '/work/a', 'Bridge notes')
    workspace.run('open', '/work/a', null)
    workspace.run('far', '/work/b', null)
    side
      .prepare(`INSERT INTO session_principal_ownership (session_id, principal_id) VALUES (?, ?)`)
      .run('mine', 'owner-a')
    side.close()
    const page = searchHistoryDirectory(dir, {
      query: 'alpha bridge',
      title: 'Bridge notes',
      workspace: '/work/a',
    })
    expect(page.items.map((item) => item.sessionId)).toEqual(['mine'])
    const listed = searchHistoryDirectory(dir, { query: '', title: '', workspace: '/work/a' })
    expect(listed.items.map((item) => item.sessionId).sort()).toEqual(['mine', 'open'])
    const second = new DatabaseSync(join(dir, 'tables', 'other.db'))
    second.exec(`CREATE TABLE session_workspaces (session_key TEXT PRIMARY KEY, cwd TEXT NOT NULL)`)
    second.exec(
      `CREATE TABLE session_principal_ownership (session_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL)`,
    )
    second.prepare(`INSERT INTO session_workspaces (session_key, cwd) VALUES (?, ?)`).run('extra', '/work/a')
    second
      .prepare(`INSERT INTO session_principal_ownership (session_id, principal_id) VALUES (?, ?)`)
      .run('extra', 'owner-c')
    second.close()
    expect(() => searchHistoryDirectory(dir, { query: '', title: '', workspace: '' })).toThrow(
      /multiple owners/i,
    )
  })

  it('indexes a commit that landed only in the ledger wal', () => {
    const dir = tempDir()
    const path = join(dir, 'sessions.db')
    const db = new DatabaseSync(path)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA wal_autocheckpoint = 0')
    db.exec(`CREATE TABLE events (
      session_key TEXT, seq INTEGER, ts TEXT, id TEXT, type TEXT, origin TEXT, trust TEXT,
      source_event_seqs TEXT, data TEXT
    )`)
    db.exec(`CREATE TABLE sessions (session_key TEXT PRIMARY KEY, parent_key TEXT, created_at TEXT)`)
    db.prepare(
      `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
       VALUES ('before', 1, 't', 'before:1', 'user/message', 'user', 'untrusted', NULL, ?)`,
    ).run(JSON.stringify({ text: 'alpha bridge before' }))
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    db.close()
    const listed = searchHistoryDirectory(dir, { query: '', title: '', workspace: '' })
    expect(listed.items.map((item) => item.sessionId)).toEqual(['before'])
    const main = statSync(path)
    const next = new DatabaseSync(path)
    try {
      next.exec('PRAGMA journal_mode = WAL')
      next.exec('PRAGMA wal_autocheckpoint = 0')
      next
        .prepare(
          `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
           VALUES ('after', 1, 't2', 'after:1', 'user/message', 'user', 'untrusted', NULL, ?)`,
        )
        .run(JSON.stringify({ text: 'wal only marker' }))
      const after = statSync(path)
      expect(after.size).toBe(main.size)
      expect(after.mtimeMs).toBe(main.mtimeMs)
      expect(existsSync(`${path}-wal`)).toBe(true)
      expect(sourceStamp(dir)).toContain(`${path}-wal:`)
      // A reader writes its read mark to -shm; counting it would make every sync see a change.
      expect(sourceStamp(dir)).not.toContain('-shm')
      const page = searchHistoryDirectory(dir, { query: 'wal only marker', title: '', workspace: '' })
      expect(page.items.map((item) => item.sessionId)).toEqual(['after'])
      const stamp = sourceStamp(dir)
      searchHistoryDirectory(dir, { query: 'wal only marker', title: '', workspace: '' })
      expect(sourceStamp(dir)).toBe(stamp)
    } finally {
      next.close()
    }
  })

  it('opens no ledger while the sources are unchanged, then reads only the appended event', () => {
    const dir = tempDir()
    const path = join(dir, 'sessions.db')
    const db = new DatabaseSync(path)
    db.exec(`CREATE TABLE events (
      session_key TEXT, seq INTEGER, ts TEXT, id TEXT, type TEXT, origin TEXT, trust TEXT,
      source_event_seqs TEXT, data TEXT
    )`)
    db.prepare(
      `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
       VALUES ('one', 1, 't', 'one:1', 'user/message', 'user', 'untrusted', NULL, ?)`,
    ).run(JSON.stringify({ text: 'alpha bridge once' }))
    db.close()
    const index = openHistoryIndex(join(dir, 'history-index.db'))
    indexes.push(index)
    const open = vi.spyOn(ledger, 'openLedger')
    try {
      index.sync(dir)
      expect(open).toHaveBeenCalledTimes(1)
      open.mockClear()
      expect(index.sync(dir).synced).toBe(false)
      expect(open).not.toHaveBeenCalled()
      // A new handle has nothing to compare with: its first sync reads the ledger.
      const other = openHistoryIndex(join(dir, 'history-index.db'))
      indexes.push(other)
      expect(other.sync(dir)).toEqual({ generation: 1, synced: true })
      expect(open).toHaveBeenCalledTimes(1)
    } finally {
      open.mockRestore()
    }

    const again = new DatabaseSync(path)
    again
      .prepare(
        `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
         VALUES ('two', 1, 't2', 'two:1', 'user/message', 'user', 'untrusted', NULL, ?)`,
      )
      .run(JSON.stringify({ text: 'alpha bridge twice' }))
    again.close()
    const read: string[] = []
    const realOpen = ledger.openLedger
    const counted = vi.spyOn(ledger, 'openLedger').mockImplementation((dataDir: string) => {
      const reader = realOpen(dataDir)
      if (!reader) return reader
      return {
        ...reader,
        events: (sessionId, after, limit) => {
          const events = reader.events(sessionId, after, limit)
          read.push(...events.map((event) => `${event.sessionId}:${event.seq}`))
          return events
        },
      }
    })
    try {
      expect(index.sync(dir).synced).toBe(true)
      const page = index.query({
        access: { kind: 'local', principal: '' },
        kind: 'list',
        query: '',
        title: '',
        workspace: '',
        sessionId: '',
        omitSelf: false,
      })
      expect(page.items.map((item) => item.sessionId).sort()).toEqual(['one', 'two'])
      expect(read).toEqual(['two:1'])
    } finally {
      counted.mockRestore()
    }
  })

  it('refuses to open the ledger as the index and an unreadable ledger', () => {
    const dir = tempDir()
    const ledger = new DatabaseSync(join(dir, 'sessions.db'))
    ledger.exec('CREATE TABLE unrelated (id INTEGER)')
    ledger.close()
    expect(() => openHistoryIndex(join(dir, 'sessions.db'))).toThrow(HistoryIndexError)
    const index = openHistoryIndex(join(dir, 'history-index.db'))
    indexes.push(index)
    expect(() => index.sync(dir)).toThrow(/ledger/i)
    const empty = tempDir()
    const fresh = openHistoryIndex(join(empty, 'history-index.db'))
    indexes.push(fresh)
    expect(fresh.sync(empty)).toEqual({ generation: 1, synced: true })
    expect(fresh.principals()).toEqual([])
  })
})

function HISTORY_DENIED(): RegExp {
  return /Not authorized to read that session/
}
