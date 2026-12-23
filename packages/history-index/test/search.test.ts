import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lastRebuild } from '@agnes/lexical-search'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HistoryIndexError } from '../src/errors.js'
import { createHistoryDirectoryReader, searchHistoryDirectory } from '../src/index.js'
import * as ledger from '../src/ledger.js'
import { sourceStamp } from '../src/ledger.js'
import { type HistoryAccess, HistoryIndex, openHistoryIndex } from '../src/store.js'

const dirs: string[] = []
const indexes: { close(): void }[] = []

function directoryReader(dir: string) {
  const reader = createHistoryDirectoryReader(dir)
  indexes.push(reader)
  return reader
}

afterEach(() => {
  for (const index of indexes.splice(0)) index.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agh-history-'))
  dirs.push(dir)
  return dir
}

function startLegacy(db: DatabaseSync, key: string) {
  db.prepare("INSERT INTO sessions (session_key,parent_key,created_at) VALUES(?,NULL,'t')").run(key)
  db.prepare("INSERT INTO events VALUES(?,1,'t',?,'session/start','system','trusted',NULL,?)").run(
    key,
    key + ':start',
    JSON.stringify({ key }),
  )
}

function sha(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function userTitle(db: DatabaseSync, key: string, title: string) {
  db.exec('CREATE TABLE IF NOT EXISTS session_preferences(session_key PRIMARY KEY,title)')
  db.exec('CREATE TABLE IF NOT EXISTS session_title_instances(session_key PRIMARY KEY,incarnation,title)')
  db.prepare('INSERT OR REPLACE INTO session_preferences VALUES(?,?)').run(key, title)
  db.prepare('INSERT OR REPLACE INTO session_title_instances VALUES(?,?,?)').run(key, key + ':start', title)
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
  ledger.exec(
    `INSERT INTO events SELECT session_key,1,'t',session_key || ':start','session/start','system','trusted',NULL,json_object('key',session_key) FROM sessions`,
  )
  say('self', 2, 'alpha bridge repair')
  say('self', 3, 'follow the bridge', [2])
  say('peer', 2, 'alpha bridge repair extra')
  say('other-owner', 2, 'alpha bridge repair secret')
  say('away', 2, 'alpha bridge repair elsewhere')
  say('readerless', 2, 'alpha bridge repair public')
  say('parent-secret', 2, 'hidden parent text')
  say('child-ok', 2, 'visible child')
  say('child-secret', 2, 'hidden child')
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
    workspace.run(key, cwd, key === 'self' ? 'Bridge notes' : null)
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
  userTitle(side, 'self', 'Bridge notes')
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
  it('intersects cached legacy candidates with the physical instances before rendering or ranking', () => {
    const source = ledger.openLedger
    // Model an old producer that indexed the right creation row with the wrong format.
    const stale = vi.spyOn(ledger, 'openLedger').mockImplementationOnce((dir) => {
      const reader = source(dir)!
      const sessions = new Map(reader.sessions)
      const row = sessions.get('peer')!
      sessions.set('peer', { ...row, basis: JSON.stringify({ ...JSON.parse(row.basis), format: 1 }) })
      return { ...reader, sessions }
    })
    try {
      const dir = tempDir()
      seed(dir)
      {
        using db = new DatabaseSync(join(dir, 'sessions.db'))
        db.exec(
          "ALTER TABLE sessions ADD COLUMN format_version INTEGER DEFAULT 1; UPDATE sessions SET format_version=2 WHERE session_key='peer'",
        )
        using side = new DatabaseSync(join(dir, 'tables', 'daemon.db'))
        side.exec("UPDATE session_principal_ownership SET principal_id='owner-a'")
        userTitle(side, 'peer', 'Peer history title')
      }
      const index = HistoryIndex.openV2(dir)
      indexes.push(index)
      index.sync(dir)
      const access = { kind: 'caller', self: 'self', workspace: '/work/a', principal: 'owner-a' } as const
      expect(index.sync(dir).synced).toBe(false)
      expect(() => index.readEvent(access, 'peer', 2, 1, 1)).toThrowError(HISTORY_DENIED())
      expect(() => index.referenceExcerpt(access, 'peer')).toThrowError(HISTORY_DENIED())
      for (const kind of ['list', 'search', 'recall'] as const) {
        const rows = index.query({
          access,
          kind,
          query: kind === 'list' ? '' : 'bridge',
          title: '',
          workspace: '',
          sessionId: '',
          omitSelf: false,
        }).items
        expect(rows.length).toBeGreaterThan(0)
        expect(rows.some((r) => r.sessionId === 'peer')).toBe(false)
      }
      expect(
        searchHistoryDirectory(dir, { query: '', title: 'Peer history title', workspace: '' }).items,
      ).toEqual([])
      expect(
        searchHistoryDirectory(dir, { query: '', title: 'Bridge notes', workspace: '' }).items,
      ).toMatchObject([{ sessionId: 'self' }])
      using writer = new DatabaseSync(join(dir, 'sessions.db'))
      writer.exec('PRAGMA journal_mode=WAL')
      expect(() =>
        index.readSnapshot(() => {
          const page = index.readEvent(access, 'self', 2, 0, 1)
          writer.exec("UPDATE sessions SET format_version=2 WHERE session_key='parent-secret'")
          return page
        }),
      ).toThrowError(HISTORY_DENIED())
    } finally {
      stale.mockRestore()
    }
  })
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
      ['peer', 2],
      ['readerless', 2],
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

  it('ranks an original fact ahead of a search receipt and summary that repeat it', () => {
    const { index, access } = openSeed((dir) => {
      using db = new DatabaseSync(join(dir, 'sessions.db'))
      const insert = db.prepare("INSERT INTO events VALUES('self',?,'t',?,?,?,'trusted',NULL,?)")
      for (const [seq, type, origin, text] of [
        [4, 'user/message', 'user', 'grounding: river birch'],
        [5, 'tool/result', 'tool:session_recall', 'grounding'],
        [6, 'x/core/context-summary', 'system', 'grounding'],
      ] as const)
        insert.run(seq, 'id-' + seq, type, origin, JSON.stringify({ text }))
    })
    for (const kind of ['search', 'recall'] as const) {
      const result = index.query({
        access,
        kind,
        sessionId: 'self',
        query: 'grounding',
        title: '',
        workspace: '',
        omitSelf: false,
      })
      expect(result.items.map((r) => r.seq)[0]).toBe(4)
      expect(result.items).toHaveLength(3)
    }
  })

  it('rebuilds a cached assistant projection without changing the audit event', () => {
    const { dir, index, access } = openSeed((root) => {
      using db = new DatabaseSync(join(root, 'sessions.db'))
      db.exec(`
        INSERT INTO events VALUES ('peer',3,'t','p3','assistant/message','model','trusted',NULL,
          '{"text":"hiddenneedle visibleanswer"}')
      `)
    })
    const path = join(dir, 'history-index.db')
    const target = {
      access,
      kind: 'search' as const,
      sessionId: 'peer',
      query: 'hiddenneedle',
      title: '',
      workspace: '',
      omitSelf: false,
    }
    expect(index.query(target).items).toHaveLength(1)
    index.close()
    const raw = JSON.stringify({
      content: [
        { type: 'thinking', text: 'hiddenneedle', signature: 'silentsig' },
        { type: 'text', text: 'visibleanswer' },
      ],
    })
    // Simulate the cache created by the old extractor, with an unchanged head.
    {
      using db = new DatabaseSync(join(dir, 'sessions.db'))
      db.prepare("UPDATE events SET data=? WHERE session_key='peer' AND seq=3").run(raw)
      using cache = new DatabaseSync(path)
      cache.exec("UPDATE sessions SET basis=json_remove(basis,'$.displayText') WHERE session_id='peer'")
    }
    const check = () => {
      const next = openHistoryIndex(path)
      indexes.push(next)
      return next
    }
    const stale = check()
    expect(() => stale.readEvent(access, 'peer', 3, 0, 0)).toThrowError(new HistoryIndexError('DENIED'))
    stale.sync(dir)
    expect(stale.query(target).items).toHaveLength(0)
    expect(stale.query({ ...target, query: 'visibleanswer' }).items).toHaveLength(1)
    const excerpt = stale.referenceExcerpt(access, 'peer')
    expect(excerpt.text).toContain('visibleanswer')
    expect(excerpt.text).not.toContain('hiddenneedle')
    stale.close()
    const reopened = check()
    reopened.sync(dir)
    expect(reopened.query(target).items).toHaveLength(0)
    const audit = { kind: 'local' as const, principal: 'owner-a', workspaces: ['/work/a'] }
    expect(reopened.readEvent(audit, 'peer', 3, 0, 0).event.body).toBe(raw)
    const listed = reopened.query({ ...target, access: audit, sessionId: '', query: 'visibleanswer' })
    expect(listed.items).toMatchObject([{ sessionId: 'peer', seq: 3 }])
    expect(listed.items[0]?.snippet).not.toContain('hiddenneedle')
    expect(() => reopened.readEvent(access, 'other-owner', 2, 0, 0)).toThrowError(
      new HistoryIndexError('DENIED'),
    )
    reopened.close()
    // Simulate a damaged derived index that must be rebuilt from the intact ledger.
    {
      using cache = new DatabaseSync(path)
      cache.exec('DROP TABLE docs_fts')
    }
    const rebuilt = check()
    rebuilt.sync(dir)
    expect(rebuilt.query(target).items).toHaveLength(0)
    expect(rebuilt.query({ ...target, query: 'visibleanswer' }).items).toHaveLength(1)
    expect(rebuilt.readEvent(audit, 'peer', 3, 0, 0).event.body).toBe(raw)
  })

  it('reads the legacy authorization and event from the same snapshot during v2 replacement', () => {
    const { dir, index, access } = openSeed()
    using writer = new DatabaseSync(join(dir, 'history-index.db'))
    const allowed = index.canRead.bind(index)
    vi.spyOn(index, 'canRead').mockImplementationOnce((id, caller) => {
      const visible = allowed(id, caller)
      writer.exec('BEGIN IMMEDIATE')
      writer.prepare('UPDATE sessions SET basis=? WHERE session_id=?').run('{"format":2}', id)
      writer.prepare('UPDATE docs SET text=? WHERE session_id=?').run('replacement text', id)
      writer.exec('COMMIT')
      return visible
    })
    expect(index.readEvent(access, 'peer', 2, 0, 0).event.text).toBe('alpha bridge repair extra')
    expect(() => index.readEvent(access, 'peer', 2, 0, 0)).toThrowError(new HistoryIndexError('DENIED'))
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
    expect(before.items.map((row) => row.seq)).toEqual([2])

    using source = new DatabaseSync(join(dir, 'sessions.db'))
    source
      .prepare("INSERT INTO events VALUES ('peer',3,'t2','peer:3','user/message','user','untrusted',NULL,?)")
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
    expect(after.items.map((row) => row.seq).sort()).toEqual([2, 3])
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
      put('readerless', 3, 'follow-up appointment confirmed')
      put('peer', 3, `schedule solar upgrade ${'细节。'.repeat(70)}我们使用Kubernetes部署应用`)
      put('peer', 4, 'We deployed the new caching layer; cache entries expire hourly')
      put('readerless', 4, '我们准备deploy应用')
      ledger.close()
    })
    const base = { access, title: '', workspace: '', sessionId: '', omitSelf: true }
    const recalled = (query: string) =>
      index.query({ ...base, kind: 'recall', query }).items.map((item) => [item.sessionId, item.seq])
    // Word forms through the porter table.
    for (const query of ['deploys', 'deploying', 'caches', 'entry'])
      expect(recalled(query)).toContainEqual(['peer', 4])
    // English glued to Han is one unicode61 token; the CJK channel's inflections still reach it.
    for (const query of ['deploying', 'deploys', 'deployed'])
      expect(recalled(query)).toContainEqual(['readerless', 4])
    expect(index.query({ ...base, kind: 'search', query: 'appointments' }).items).toEqual([])
    expect(
      index
        .query({ ...base, kind: 'recall', query: 'appointments' })
        .items.map((item) => [item.sessionId, item.seq]),
    ).toEqual([['readerless', 3]])
    expect(
      index
        .query({ ...base, kind: 'recall', query: "What didn't I confirm about my appointments?" })
        .items.map((item) => [item.sessionId, item.seq]),
    ).toEqual([['readerless', 3]])
    expect(index.query({ ...base, kind: 'search', query: 'upgrading' }).items).toEqual([])
    expect(index.query({ ...base, kind: 'recall', query: 'Kubernetes' }).items).toMatchObject([
      { sessionId: 'peer', seq: 3, snippet: expect.stringContaining('Kubernetes') },
    ])
    expect(
      index
        .query({ ...base, kind: 'recall', query: 'upgrading' })
        .items.map((item) => [item.sessionId, item.seq]),
    ).toEqual([['peer', 3]])
  })
})

describe('history index schema and queries', () => {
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
      put('peer', 3, 'The cache layer expired overnight')
      put('readerless', 3, 'Caching rules for the gateway')
      put('peer', 4, '缓存策略需要调整')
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
      'peer:3': 'The [cache] layer expired overnight',
      'readerless:3': '[Caching] rules for the gateway',
      'peer:4': '缓存策略需要调整',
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
        ['peer', 3, '把他踢出群聊'],
        ['peer', 4, '踢 一下'],
        ['readerless', 3, '审批后再踢'],
        ['away', 3, '踢 批 另一个工作区'],
        ['self', 5, '踢 批 自己'],
      ]),
    )
    // Indexed later, so these come first in the channel's newest-first order: they would fill its limit
    // if it were applied before the visibility filter.
    say(
      dir,
      Array.from(
        { length: 500 },
        (_, n) => ['other-owner', n + 3, `踢 批 别人 ${n}`] as [string, number, string],
      ),
    )
    index.sync(dir)
    const base = { access, kind: 'recall' as const, title: '', workspace: '', sessionId: '', omitSelf: true }
    expect(index.query({ ...base, query: '踢' }).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: 'peer', seq: 3, snippet: expect.stringContaining('踢出') }),
      ]),
    )
    const both = index.query({ ...base, query: '踢 批', limit: 50 }).items
    expect(both.map((item) => [item.sessionId, item.seq]).sort()).toEqual([
      ['peer', 3],
      ['peer', 4],
      ['readerless', 3],
    ])
    expect(
      index.query({ ...base, access: { kind: 'local', principal: 'owner-b' }, query: '踢' }).items,
    ).toHaveLength(20)
  })

  it('creates the v6 schema: indexed tails, parent index, external-content FTS and a porter English table', () => {
    const { dir, index } = openSeed()
    index.close()
    const db = new DatabaseSync(join(dir, 'history-index.db'), { readOnly: true })
    try {
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 6 })
      expect(db.prepare('PRAGMA application_id').get()).toEqual({ application_id: 1095190597 })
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
        'basis',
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
    'drops a legacy v%i index and recreates it at v6 with a schema rebuild record',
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
        expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 6 })
        expect(db.prepare('PRAGMA application_id').get()?.application_id).not.toBe(0x41474858)
        expect(db.prepare(`SELECT name FROM sqlite_master WHERE name = 'readers'`).get()).toBeUndefined()
        expect(lastRebuild(db)).toEqual({ reason: 'schema', from: String(version), at: expect.any(String) })
      } finally {
        db.close()
      }
    },
  )

  it.each([0x41474859, 0x41474845, 0x41474835])(
    'drops a v5 index with application id %i and recreates it at v6 under the id of its path',
    (applicationId) => {
      const dir = tempDir()
      const directory = applicationId === 0x41474835
      const path = directory ? HistoryIndex.v2Path(dir) : join(dir, 'history-index.db')
      mkdirSync(dirname(path), { recursive: true })
      const old = new DatabaseSync(path)
      old.exec(`PRAGMA application_id = ${applicationId}`)
      old.exec('PRAGMA user_version = 5')
      old.exec('CREATE TABLE docs (rowid INTEGER PRIMARY KEY, text TEXT NOT NULL)')
      old.close()
      const index = directory ? HistoryIndex.openV2(dir) : openHistoryIndex(path)
      indexes.push(index)
      index.close()
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 6 })
        expect(db.prepare('PRAGMA application_id').get()).toEqual({
          application_id: directory ? 0x41474835 : 0x41474845,
        })
        expect(
          db.prepare(`SELECT name FROM pragma_table_info('docs') WHERE name = 'lane'`).get(),
        ).toBeDefined()
        expect(lastRebuild(db)).toEqual({ reason: 'schema', from: '5', at: expect.any(String) })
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

  it('refuses an index with the current application id but a newer version, and a foreign file with tables', () => {
    for (const [applicationId, version] of [
      [0x41474845, 7],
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
          "UPDATE events SET data = ? WHERE type = 'user/message' AND seq = 2 AND session_key IN ('peer', 'away', 'other-owner')",
        )
        .run(JSON.stringify({ content: [{ type: 'text', text: '读取示例销售 CSV，计算收入。' }] }))
      ledger.close()
    })
    const side = new DatabaseSync(join(dir, 'tables', 'daemon.db'))
    userTitle(side, 'self', '销售报告（人工标题）')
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
})

describe('history index pagination and ownership', () => {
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
         VALUES ('peer', 3, '2026-01-01T00:00:09Z', 'peer:3', 'user/message', 'user', 'untrusted', NULL, ?)`,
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
       VALUES (?, 2, 't', ?, 'user/message', 'user', 'untrusted', NULL, ?)`,
    )
    const owned = ['mine', 'far', ...Array.from({ length: 37 }, (_, i) => `session-${i}`)]
    for (const key of [...owned, 'open']) startLegacy(ledger, key)
    event.run('mine', 'mine:1', JSON.stringify({ text: 'alpha bridge repair' }))
    event.run('open', 'open:1', JSON.stringify({ text: 'alpha bridge repair public' }))
    event.run('far', 'far:1', JSON.stringify({ text: 'alpha bridge repair elsewhere' }))
    ledger.close()
    mkdirSync(join(dir, 'tables'))
    const path = join(dir, 'tables', 'daemon.db')
    const side = new DatabaseSync(path)
    side.exec('PRAGMA journal_mode=DELETE')
    side.exec(`CREATE TABLE session_workspaces (session_key TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT)`)
    side.exec(
      `CREATE TABLE session_principal_ownership (session_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL)`,
    )
    const workspace = side.prepare(
      `INSERT INTO session_workspaces (session_key, cwd, title) VALUES (?, ?, ?)`,
    )
    workspace.run('mine', '/work/a', 'Bridge notes')
    userTitle(side, 'mine', 'Bridge notes')
    workspace.run('open', '/work/a', null)
    workspace.run('far', '/work/b', null)
    const owner = side.prepare("INSERT INTO session_principal_ownership VALUES (?, 'owner-a')")
    for (const key of owned) owner.run(key)
    side.close()
    const reader = directoryReader(dir)
    const list = { query: '', title: '', workspace: '/work/a' }
    const scope = { workspaces: ['/work/a'] }
    const audit = { ...scope, view: { purpose: 'audit' } }
    expect(() => reader.search(list, audit)).toThrowError(HISTORY_DENIED())
    expect(() => reader.search({ ...list, workspace: 'relative' })).toThrowError(
      new HistoryIndexError('INVALID_REQUEST'),
    )
    const cancel = () => {
      throw new HistoryIndexError('DENIED')
    }
    expect(() => reader.search(list, scope, cancel)).toThrowError(new HistoryIndexError('DENIED'))
    expect(existsSync(HistoryIndex.v2Path(dir))).toBe(false)
    const search = { ...list, query: 'alpha bridge', title: 'Bridge notes' }
    const page = searchHistoryDirectory(dir, search)
    expect(page.items.map((item) => item.sessionId)).toEqual(['mine'])
    expect(reader.search(search, scope)).toEqual(page)
    const query = HistoryIndex.prototype.query
    let completed = false
    const read = vi.spyOn(HistoryIndex.prototype, 'query').mockImplementationOnce(function (
      this: HistoryIndex,
      request,
    ) {
      const result = query.call(this, request)
      completed = true
      return result
    })
    try {
      expect(() =>
        reader.search(search, scope, () => {
          if (completed) cancel()
        }),
      ).toThrowError(new HistoryIndexError('DENIED'))
    } finally {
      read.mockRestore()
    }
    {
      using released = new DatabaseSync(HistoryIndex.v2Path(dir))
      expect(released.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode).toBe('delete')
    }
    expect(reader.search(search, scope)).toEqual(page)
    const listed = searchHistoryDirectory(dir, list)
    expect(listed.items.map((item) => item.sessionId).sort()).toEqual(['mine', 'open'])
    const first = reader.search({ ...list, limit: 1 }, scope)
    if (!first.next) throw new Error('expected a next cursor')
    const next = reader.search({ ...list, limit: 1, cursor: first.next }, scope)
    expect([...first.items, ...next.items]).toEqual(listed.items)
    const changed = { ...list, query: 'public' }
    expect(reader.search(changed, scope).items).toMatchObject([{ sessionId: 'open' }])
    expect(reader.search(changed, { workspaces: [] }).items).toEqual([])

    if (process.platform !== 'win32') {
      const replacement = join(dir, 'replacement.db')
      copyFileSync(path, replacement)
      {
        using db = new DatabaseSync(replacement)
        db.exec("UPDATE session_principal_ownership SET principal_id='owner-b' WHERE session_id='far'")
      }
      for (const file of [path, replacement]) utimesSync(file, 1700000000, 1700000000)
      expect(reader.search(list)).toEqual(listed)
      const stamp = sourceStamp(dir)
      renameSync(replacement, path)
      expect(sourceStamp(dir)).toBe(stamp)
      expect.soft(() => reader.search(list)).toThrowError(expect.objectContaining({ code: 'DENIED' }))
      expect(() => searchHistoryDirectory(dir, list)).toThrowError(
        expect.objectContaining({ code: 'DENIED' }),
      )
      using db = new DatabaseSync(path)
      db.exec("UPDATE session_principal_ownership SET principal_id='owner-a'")
      expect(reader.search(list).items).toEqual(listed.items)
    }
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
    expect(() => reader.search(list, scope)).toThrowError(HISTORY_DENIED())
    for (const invalid of [{ cursor: 'invalid' }, { limit: 0 }]) {
      const request = { ...list, ...invalid }
      expect(() => searchHistoryDirectory(dir, request)).toThrowError(HISTORY_DENIED())
      expect.soft(() => reader.search(request)).toThrowError(HISTORY_DENIED())
    }
    expect(() => searchHistoryDirectory(dir, { query: '', title: '', workspace: '' })).toThrow(
      /Not authorized/i,
    )
    unlinkSync(join(dir, 'tables', 'other.db'))
    expect(reader.search(list).items).toEqual(listed.items)
    reader.close()
    reader.close()
    expect(() => reader.search(list)).toThrowError(new HistoryIndexError('INDEX'))
    using released = new DatabaseSync(HistoryIndex.v2Path(dir))
    expect(released.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode).toBe('delete')
  })
})

describe('history index synchronization', () => {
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
    startLegacy(db, 'before')
    db.prepare(
      `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
       VALUES ('before', 2, 't', 'before:1', 'user/message', 'user', 'untrusted', NULL, ?)`,
    ).run(JSON.stringify({ text: 'alpha bridge before' }))
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    db.close()
    const reader = directoryReader(dir)
    const list = { query: '', title: '', workspace: '' }
    const listed = searchHistoryDirectory(dir, list)
    expect(listed.items.map((item) => item.sessionId)).toEqual(['before'])
    expect(reader.search(list)).toEqual(listed)
    const main = statSync(path)
    const next = new DatabaseSync(path)
    try {
      next.exec('PRAGMA journal_mode = WAL')
      next.exec('PRAGMA wal_autocheckpoint = 0')
      startLegacy(next, 'after')
      next
        .prepare(
          `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
           VALUES ('after', 2, 't2', 'after:1', 'user/message', 'user', 'untrusted', NULL, ?)`,
        )
        .run(JSON.stringify({ text: 'wal only marker' }))
      const after = statSync(path)
      expect(after.size).toBe(main.size)
      expect(after.mtimeMs).toBe(main.mtimeMs)
      expect(existsSync(`${path}-wal`)).toBe(true)
      expect(sourceStamp(dir)).toContain(`${path}-wal:`)
      // A reader writes its read mark to -shm; counting it would make every sync see a change.
      expect(sourceStamp(dir)).not.toContain('-shm')
      const query = { ...list, query: 'wal only marker' }
      const open = ledger.openLedger
      let syncing = false
      const snapshot = vi.spyOn(ledger, 'openLedger').mockImplementationOnce((...args) => {
        const source = open(...args)
        syncing = true
        return source
      })
      try {
        expect(() =>
          reader.search(query, undefined, () => {
            if (syncing) throw new HistoryIndexError('DENIED')
          }),
        ).toThrowError(new HistoryIndexError('DENIED'))
      } finally {
        snapshot.mockRestore()
      }
      {
        using persisted = new DatabaseSync(HistoryIndex.v2Path(dir), { readOnly: true })
        expect(persisted.prepare('SELECT session_id FROM sessions').all()).toEqual([{ session_id: 'before' }])
      }
      const page = reader.search(query)
      expect(page.items.map((item) => item.sessionId)).toEqual(['after'])
      const stamp = sourceStamp(dir)
      expect(reader.search(query)).toEqual(searchHistoryDirectory(dir, query))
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
    db.exec('CREATE TABLE sessions(session_key PRIMARY KEY,parent_key,created_at)')
    startLegacy(db, 'one')
    db.prepare(
      `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
       VALUES ('one', 2, 't', 'one:1', 'user/message', 'user', 'untrusted', NULL, ?)`,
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
    startLegacy(again, 'two')
    again
      .prepare(
        `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
         VALUES ('two', 2, 't2', 'two:1', 'user/message', 'user', 'untrusted', NULL, ?)`,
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
      expect(read).toEqual(['two:1', 'two:2'])
    } finally {
      counted.mockRestore()
    }
    if (process.platform === 'win32') return
    const replacement = join(dir, 'new.db')
    copyFileSync(path, replacement)
    {
      using db = new DatabaseSync(replacement)
      startLegacy(db, 'three')
    }
    for (const file of [path, replacement]) utimesSync(file, 1700000000, 1700000000)
    const reader = directoryReader(dir)
    const list = { query: '', title: '', workspace: '' }
    const first = reader.search({ ...list, limit: 1 })
    if (!first.next) throw new Error('expected a next cursor')
    const file = statSync(path, { bigint: true })
    if (file.dev !== 0n && file.ino !== 0n) {
      // An unchanged second page can read the committed snapshot without taking the index write lock.
      using writer = new DatabaseSync(HistoryIndex.v2Path(dir))
      writer.exec('BEGIN IMMEDIATE')
      const request = { ...list, limit: 1, cursor: first.next }
      const next = reader.search(request)
      expect([...first.items, ...next.items].map((item) => item.sessionId).sort()).toEqual(['one', 'two'])
      const query = vi.spyOn(HistoryIndex.prototype, 'query')
      let cancelled = false
      try {
        reader.search(request, undefined, (phase) => {
          if (phase === 'completed') {
            expect(query).toHaveReturnedWith(next)
            cancelled = true
          } else if (cancelled) throw new HistoryIndexError('DENIED')
        })
        expect(cancelled).toBe(true)
      } finally {
        query.mockRestore()
      }
      expect(reader.search(request)).toEqual(next)
    }
    const stamp = sourceStamp(dir)
    renameSync(replacement, path)
    expect(sourceStamp(dir)).toBe(stamp)
    expect(
      reader
        .search(list)
        .items.map((item) => item.sessionId)
        .sort(),
    ).toEqual(['one', 'three', 'two'])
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
    const reader = directoryReader(empty)
    const list = { query: '', title: '', workspace: '' }
    expect(reader.search(list).items).toEqual([])
    const path = join(empty, 'sessions.db')
    copyFileSync(join(dir, 'sessions.db'), path)
    expect(() => reader.search(list)).toThrowError(new HistoryIndexError('LEDGER'))
    {
      using db = new DatabaseSync(path)
      db.exec('CREATE TABLE events(session_key,seq,ts,id,type,origin,trust,source_event_seqs,data)')
      db.exec('CREATE TABLE sessions(session_key PRIMARY KEY,parent_key,created_at)')
      startLegacy(db, 'recovered')
    }
    expect(reader.search(list).items).toMatchObject([{ sessionId: 'recovered' }])
    if (process.platform === 'win32') return
    const target = HistoryIndex.v2Path(empty)
    renameSync(dirname(target), join(empty, 'retired'))
    mkdirSync(dirname(target))
    symlinkSync(path, target)
    expect(() => reader.search(list)).toThrowError(new HistoryIndexError('INDEX'))
    unlinkSync(target)
    expect(reader.search(list).items).toMatchObject([{ sessionId: 'recovered' }])
  })
})

function HISTORY_DENIED(): RegExp {
  return /Not authorized to read that session/
}

it('keeps visible ranking, snippets and truncation stable when only hidden term frequencies change', () => {
  const { dir, index, access } = openSeed()
  using db = new DatabaseSync(join(dir, 'sessions.db'))
  const say = db.prepare("INSERT INTO events VALUES(?,?,'t',?,'user/message','user','untrusted',NULL,?)")
  say.run('peer', 3, 'p2', JSON.stringify({ text: 'lemon lemon lemon' }))
  say.run('readerless', 3, 'r2', JSON.stringify({ text: 'plum plum plum' }))
  const add = (start: number, term: string) => {
    for (let i = start; i < start + 60; i++) say.run('away', i, 'h' + i, JSON.stringify({ text: term }))
  }
  const ranked = () => {
    index.sync(dir)
    const { items, truncated } = index.query({
      access,
      kind: 'recall',
      query: 'lemon plum',
      title: '',
      workspace: '',
      sessionId: '',
      omitSelf: true,
      limit: 1,
    })
    return { items, truncated }
  }
  add(3, 'lemon')
  const before = ranked()
  expect(before.items).toHaveLength(1)
  expect(before.truncated).toBe(true)
  db.exec("DELETE FROM events WHERE session_key='away' AND seq>=3")
  add(3, 'plum')
  expect(ranked()).toEqual(before)
})
