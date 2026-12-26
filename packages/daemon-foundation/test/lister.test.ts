import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSqliteStorage,
  type TableHandle as HostTableHandle,
} from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  MemorySessionWorkspaces,
  SessionWorkspaceIndex,
  StorageLister,
  TicketIndex,
} from '../src/storage/lister.js'
import { SessionPrincipalOwnershipIndex } from '../src/storage/session-ownership.js'
import { SessionPreferencesStore } from '../src/storage/session-preferences.js'
import { ensure, type TableHandle } from '../src/storage/table.js'
import { recordingTable, sqliteTables } from './sqlite-tables.js'

const EVENTS_DDL = `CREATE TABLE IF NOT EXISTS events (
  session_key TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL, id TEXT NOT NULL,
  type TEXT NOT NULL, lane TEXT NOT NULL DEFAULT 'main', actor TEXT NOT NULL, origin TEXT NOT NULL,
  trust TEXT NOT NULL, register TEXT, ignorable INTEGER, surface_op TEXT, source_event_seqs TEXT,
  data TEXT NOT NULL, PRIMARY KEY (session_key, seq)
)`
const CLAIMS_DDL =
  'CREATE TABLE IF NOT EXISTS writer_claims (session_key TEXT PRIMARY KEY, run_id TEXT, until INTEGER, generation INTEGER)'

function setUp() {
  const tables = sqliteTables()
  const events = tables.table('events')
  ensure(events, EVENTS_DDL)
  const claims = tables.table('writer_claims')
  ensure(claims, CLAIMS_DDL)
  const ins = (key: string, seq: number, type: string, data: unknown) =>
    events.exec(
      'INSERT INTO events (session_key, seq, ts, id, type, lane, actor, origin, trust, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [key, seq, 1000 + seq, `id${seq}`, type, 'main', '{}', 'system', 'trusted', JSON.stringify(data)],
    )
  return { tables, events, claims, ins }
}

describe('StorageLister', () => {
  it('lists sessions from the events table with preset, generation and a keyset cursor', async () => {
    const { tables, claims, ins } = setUp()
    ins('agnes:t:a:cli:dm:1', 1, 'session/start', {
      key: 'agnes:t:a:cli:dm:1',
      preset: 'standard',
      resolvedProfileHash: null,
      agnesVersion: '0',
    })
    ins('agnes:t:a:cli:dm:1', 2, 'user/message', { content: [] })
    ins('agnes:t:a:cli:dm:2', 1, 'session/start', {
      key: 'agnes:t:a:cli:dm:2',
      preset: 'claw',
      resolvedProfileHash: null,
      agnesVersion: '0',
    })
    claims.exec('INSERT INTO writer_claims VALUES (?, ?, ?, ?)', ['agnes:t:a:cli:dm:1', 'r', 1, 5])

    const l = new StorageLister(tables.table('events'), tables.table('writer_claims'))
    const page1 = await l.list({ limit: 1 })
    expect(page1.items).toEqual([
      {
        sessionId: 'agnes:t:a:cli:dm:1',
        createdAt: new Date(1001).toISOString(),
        lastSeq: 2,
        generation: 5,
        preset: 'standard',
      },
    ])
    expect(page1.cursor).toBe('agnes:t:a:cli:dm:1')

    const page2 = await l.list({ limit: 1, cursor: page1.cursor as string })
    expect(page2.items[0]).toMatchObject({ sessionId: 'agnes:t:a:cli:dm:2', generation: 0, preset: 'claw' })
    // No writer_claims row for dm:2 - generation must default to 0, not throw or come back undefined.
    expect(page2.cursor).toBeUndefined()

    await tables.close()
  })

  it('filters by q as a session_key substring match', async () => {
    const { tables, ins } = setUp()
    ins('agnes:t:a:cli:dm:1', 1, 'session/start', { preset: null })
    ins('agnes:t:a:slack:ch:2', 1, 'session/start', { preset: null })
    const l = new StorageLister(tables.table('events'), tables.table('writer_claims'))
    const r = await l.list({ q: 'slack' })
    expect(r.items.map((i) => i.sessionId)).toEqual(['agnes:t:a:slack:ch:2'])
    await tables.close()
  })

  it('applies a server owner scope before keyset pagination', async () => {
    const { tables, ins } = setUp()
    for (const key of ['foreign-1', 'owner-1', 'owner-2'])
      ins(key, 1, 'session/start', { preset: 'standard' })
    const lister = new StorageLister(tables.table('events'), tables.table('writer_claims'))
    const first = await lister.list({ sessionIds: ['owner-1', 'owner-2'], limit: 1 })
    expect(first.items.map((item) => item.sessionId)).toEqual(['owner-1'])
    expect(first.cursor).toBe('owner-1')
    const second = await lister.list({
      sessionIds: ['owner-1', 'owner-2'],
      limit: 1,
      ...(first.cursor ? { cursor: first.cursor } : {}),
    })
    expect(second.items.map((item) => item.sessionId)).toEqual(['owner-2'])
    expect(JSON.stringify([first, second])).not.toContain('foreign-1')
    await tables.close()
  })

  it('returns recorded cwd and applies cwd before pagination', async () => {
    const { tables, ins } = setUp()
    const workspaces = new SessionWorkspaceIndex(tables.table('session_workspaces'))
    for (const [key, cwd] of [
      ['session-1', '/repo/a'],
      ['session-2', '/repo/b'],
      ['session-3', '/repo/a'],
    ] as const) {
      ins(key, 1, 'session/start', { preset: 'standard' })
      workspaces.put(key, cwd)
    }
    const lister = new StorageLister(tables.table('events'), tables.table('writer_claims'), workspaces)

    const first = await lister.list({ cwd: '/repo/a', limit: 1 })
    expect(first.items).toMatchObject([{ sessionId: 'session-1', cwd: '/repo/a' }])
    expect(first.cursor).toBe('session-1')
    const second = await lister.list({
      cwd: '/repo/a',
      limit: 1,
      ...(first.cursor ? { cursor: first.cursor } : {}),
    })
    expect(second.items).toMatchObject([{ sessionId: 'session-3', cwd: '/repo/a' }])
    expect(second.cursor).toBeUndefined()
    await tables.close()
  })

  it('answers preset: null when a session has no session/start row', async () => {
    const { tables, ins } = setUp()
    ins('agnes:t:a:cli:dm:1', 1, 'user/message', { content: [] })
    ins('@profile/default', 1, 'decision/state', { native: true })
    const l = new StorageLister(tables.table('events'), tables.table('writer_claims'))
    const r = await l.list({})
    expect(r.items).toEqual([
      {
        sessionId: 'agnes:t:a:cli:dm:1',
        createdAt: new Date(1001).toISOString(),
        lastSeq: 1,
        generation: 0,
        preset: null,
      },
    ])
    await tables.close()
  })
})

describe('TicketIndex', () => {
  it('put/get round-trips a ticket, session key and restart-safe workspace', async () => {
    const tables = sqliteTables()
    const idx = new TicketIndex(tables.table('approval_tickets'))
    idx.put('tk', 'agnes:t:a:cli:dm:1', 5000, '/workspace/one')
    expect(idx.get('tk')).toBe('agnes:t:a:cli:dm:1')
    expect(idx.cwd('tk')).toBe('/workspace/one')
    expect(idx.get('unknown')).toBeUndefined()
    expect(idx.cwd('unknown')).toBeUndefined()
    await tables.close()
  })

  it('creates approval_tickets without a schema marker table', async () => {
    const tables = sqliteTables()
    const { table, sql } = recordingTable(tables.table('approval_tickets'))
    new TicketIndex(table)
    expect(sql.filter((s) => /ALTER TABLE|approval_ticket_schema/.test(s))).toEqual([])
    expect(
      tables.table('x').get("SELECT name FROM sqlite_master WHERE name = 'approval_ticket_schema'"),
    ).toBeUndefined()
    await tables.close()
  })

  it('persists through Host owner tables across reopen', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agnes-ticket-owner-'))
    const open = () =>
      createSqliteStorage({ file: join(root, 'sessions.db'), tablesDir: join(root, 'tables') })
    let storage = open()
    try {
      const owner = storage.tables('@agnes/daemon').table('approval_tickets')
      const adapt = (): TableHandle => ({
        exec(sql, params = []) {
          if (params.length) owner.run(sql, params)
          else owner.exec(sql)
        },
        get: <T>(sql: string, params = []) => owner.get<T>(sql, params),
        all: <T>(sql: string, params = []) => owner.all<T>(sql, params),
        transaction: <T>(fn: () => T) => owner.transaction(fn),
      })
      const idx = new TicketIndex(adapt())
      idx.put('legacy', 'session-old', 9000)
      expect(idx.get('legacy')).toBe('session-old')
      idx.put('fresh', 'session-new', 10_000, '/workspace/new')
      expect(idx.cwd('fresh')).toBe('/workspace/new')
      await storage.close()

      storage = open()
      const reopened = storage.tables('@agnes/daemon').table('approval_tickets')
      const reopenedIndex = new TicketIndex({
        exec(sql, params = []) {
          if (params.length) reopened.run(sql, params)
          else reopened.exec(sql)
        },
        get: <T>(sql: string, params = []) => reopened.get<T>(sql, params),
        all: <T>(sql: string, params = []) => reopened.all<T>(sql, params),
        transaction: <T>(fn: () => T) => reopened.transaction(fn),
      })
      expect(reopenedIndex.get('legacy')).toBe('session-old')
      expect(reopenedIndex.cwd('fresh')).toBe('/workspace/new')
    } finally {
      await storage.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  // Reverse-verification of gc's core guarantee: it removes exactly the tickets whose deadline has
  // passed `now`, strictly - a ticket expiring at exactly `now` (the boundary case) still holds for
  // this instant and must survive. `future` proves the "not removed at all" half is not a fluke of
  // the boundary case; `boundary` is the one that actually distinguishes `<` from `<=`.
  it('gc(now) removes only tickets whose expires_at is strictly before now, and reports the count', async () => {
    const tables = sqliteTables()
    const idx = new TicketIndex(tables.table('approval_tickets'))
    idx.put('expired', 'session-a', 1000)
    idx.put('boundary', 'session-b', 2000)
    idx.put('future', 'session-c', 5000)

    const removed = idx.gc(2000)

    expect(removed).toBe(1)
    expect(idx.get('expired')).toBeUndefined()
    expect(idx.get('boundary')).toBe('session-b')
    expect(idx.get('future')).toBe('session-c')

    // A second gc at a later `now` catches the boundary ticket once it has actually passed, proving
    // the row was left in the table (not silently dropped) rather than merely unreported.
    expect(idx.gc(2001)).toBe(1)
    expect(idx.get('boundary')).toBeUndefined()
    expect(idx.get('future')).toBe('session-c')

    await tables.close()
  })
})

describe('SessionWorkspaceIndex', () => {
  it('persists cwd across reopen and refuses remapping the same session key', async () => {
    const tables = sqliteTables()
    const table = tables.table('session_workspaces')
    const first = new SessionWorkspaceIndex(table)
    first.put('session-one', '/workspace/one')

    const reopened = new SessionWorkspaceIndex(table)
    expect(reopened.get('session-one')).toBe('/workspace/one')
    expect(() => reopened.put('session-one', '/workspace/two')).toThrow(/already bound/)
    expect(reopened.get('session-one')).toBe('/workspace/one')
    await tables.close()
  })

  it('projects observed session metadata into the durable workspace index', async () => {
    const tables = sqliteTables()
    const index = new SessionWorkspaceIndex(tables.table('session_workspaces'))
    index.put('session-one', '/workspace/one')
    index.observe(
      'session-one',
      {
        seq: 1,
        ts: '2026-09-12T00:00:00.000Z',
        id: '01J6ZM2Q3R4S5T6V7W8X9Y0ZAB',
        type: 'session/start',
        data: {
          preset: 'standard',
          resolvedProfileHash: 'sha256-profile',
          loop: { id: 'example.dag', version: '1.0.0' },
        },
        actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        origin: 'system',
        trust: 'trusted',
      } as never,
      1,
    )
    index.observe(
      'session-one',
      {
        seq: 2,
        ts: '2026-09-12T00:00:01.000Z',
        id: '01J6ZM2Q3R4S5T6V7W8X9Y0ZAC',
        type: 'x/core/preset-switch',
        data: { from: 'standard', to: 'claw' },
        actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        origin: 'system',
        trust: 'trusted',
      } as never,
      1,
    )
    expect(index.keys()).toEqual(['session-one'])
    expect(index.metadata('session-one')).toEqual({
      createdAt: '2026-09-12T00:00:00.000Z',
      lastSeq: 2,
      generation: 1,
      preset: 'claw',
      profileHash: 'sha256-profile',
      loop: { id: 'example.dag', version: '1.0.0' },
    })
    expect(
      new SessionWorkspaceIndex(tables.table('session_workspaces')).metadata('session-one')?.loop,
    ).toEqual({ id: 'example.dag', version: '1.0.0' })
    await tables.close()
  })

  it('refreshes only rows after the persisted sequence and folds worker status', async () => {
    const tables = sqliteTables()
    const index = new SessionWorkspaceIndex(tables.table('session_workspaces'))
    index.put('session-one', '/workspace/one')
    index.observe(
      'session-one',
      {
        seq: 1,
        ts: '2026-09-12T00:00:00.000Z',
        id: '01J6ZM2Q3R4S5T6V7W8X9Y0ZAB',
        type: 'session/start',
        data: { preset: 'standard' },
        actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        origin: 'system',
        trust: 'trusted',
      } as never,
      1,
    )
    const scans: Array<{ fromSeq: number; toSeq: number; limit?: number }> = []
    const source = {
      status: async () => ({ lastSeq: 2, preset: 'claw' }),
      scan: async (q: { fromSeq: number; toSeq: number; limit?: number }) => {
        scans.push(q)
        return [
          {
            seq: 2,
            ts: '2026-09-12T00:00:01.000Z',
            id: '01J6ZM2Q3R4S5T6V7W8X9Y0ZAC',
            type: 'x/core/preset-switch',
            data: { from: 'standard', to: 'claw' },
            actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
            origin: 'system',
            trust: 'trusted',
          },
        ]
      },
    }
    await index.refresh('session-one', source, 1)
    expect(scans).toEqual([{ fromSeq: 2, toSeq: 2, limit: 500 }])
    expect(index.metadata('session-one')).toMatchObject({ lastSeq: 2, preset: 'claw', generation: 1 })

    await index.refresh('session-one', source, 1)
    expect(scans).toHaveLength(1)
    await tables.close()
  })

  it('survives closing and reopening Host owner storage', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agnes-workspace-owner-'))
    const open = () =>
      createSqliteStorage({ file: join(root, 'sessions.db'), tablesDir: join(root, 'tables') })
    let storage = open()
    try {
      const asTable = (owner: HostTableHandle): TableHandle => ({
        exec(sql, params = []) {
          if (params.length) owner.run(sql, params)
          else owner.exec(sql)
        },
        get: <T>(sql: string, params = []) => owner.get<T>(sql, params),
        all: <T>(sql: string, params = []) => owner.all<T>(sql, params),
        transaction: <T>(fn: () => T) => owner.transaction(fn),
      })
      const daemon = storage.tables('@agnes/daemon')
      const first = new SessionWorkspaceIndex(asTable(daemon.table('session_workspaces')))
      const owners = new SessionPrincipalOwnershipIndex(asTable(daemon.table('session_principal_ownership')))
      const preferences = new SessionPreferencesStore(asTable(daemon.table('session_preferences')))
      first.put('session-durable', '/workspace/durable')
      owners.bindNew('session-durable', 'owner')
      owners.activateNew('session-durable', 'owner')
      preferences.archive('session-durable', true)
      await storage.close()

      storage = open()
      const reopenedDaemon = storage.tables('@agnes/daemon')
      const reopened = new SessionWorkspaceIndex(asTable(reopenedDaemon.table('session_workspaces')))
      const reopenedOwners = new SessionPrincipalOwnershipIndex(
        asTable(reopenedDaemon.table('session_principal_ownership')),
      )
      expect(reopened.get('session-durable')).toBe('/workspace/durable')
      expect(
        reopened.activityPage({
          principalId: 'owner',
          archivedOnly: true,
          scope: undefined,
          q: undefined,
          cwd: undefined,
          after: undefined,
          limit: 2,
          live: [],
        }),
      ).toEqual([{ key: 'session-durable', at: '' }])
      const largeSubset = ['session-durable', ...Array.from({ length: 502 }, (_, i) => `missing-${i}`)]
      expect(reopenedOwners.activeArchivedSessionIds('owner', largeSubset)).toEqual(['session-durable'])
    } finally {
      await storage.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  const ledgerEvent = (seq: number, type: string, ts: string) =>
    ({
      seq,
      ts,
      id: `01J6ZM2Q3R4S5T6V7W8X9Y0Z${String(seq).padStart(2, '0')}`,
      type,
      data: type === 'session/start' ? { preset: 'standard' } : {},
      actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
      origin: 'system',
      trust: 'trusted',
    }) as never

  it('records the latest user message time and ignores open, title and replayed events', async () => {
    const tables = sqliteTables()
    const sql = new SessionWorkspaceIndex(tables.table('session_workspaces'))
    const memory = new MemorySessionWorkspaces()
    for (const index of [sql, memory]) {
      index.put('session-one', '/workspace/one')
      index.observe('session-one', ledgerEvent(1, 'session/start', '2026-09-12T00:00:00.000Z'), 1)
      expect(index.metadata('session-one')?.lastActiveAt).toBeUndefined()
      index.observe('session-one', ledgerEvent(2, 'user/message', '2026-09-12T00:01:00.000Z'), 1)
      // Opening a session appends a kernel event and the first turn appends a title; neither is chatting.
      index.observe('session-one', ledgerEvent(3, 'x/agnes/code-mode/kernel', '2026-09-12T00:02:00.000Z'), 1)
      index.observe('session-one', ledgerEvent(4, 'x/host/session-title', '2026-09-12T00:03:00.000Z'), 1)
      expect(index.metadata('session-one')?.lastActiveAt).toBe('2026-09-12T00:01:00.000Z')
      index.observe('session-one', ledgerEvent(2, 'user/message', '2026-09-12T09:00:00.000Z'), 1)
      expect(index.metadata('session-one')?.lastActiveAt).toBe('2026-09-12T00:01:00.000Z')
    }
    const query = {
      scope: undefined,
      q: undefined,
      cwd: undefined,
      after: undefined,
      limit: 2,
      live: ['live'],
    }
    expect(sql.activityPage(query)).toEqual([
      { key: 'session-one', at: '2026-09-12T00:01:00.000Z' },
      { key: 'live', at: '' },
    ])
    expect(() => sql.activityPage({ ...query, principalId: 'owner' })).toThrow()
    new SessionPrincipalOwnershipIndex(tables.table('session_principal_ownership'))
    expect(() => sql.activityPage({ ...query, principalId: 'owner', archivedOnly: true })).toThrow()
    const ordered = [
      { key: 'time-high', at: 't\ue000' },
      { key: 'time-pair', at: 't\u{10000}suffix' },
      { key: 'time-low', at: 't\ud7ff' },
      { key: 'time-\u{1f600}', at: 't' },
      { key: 'time-\ue000', at: 't' },
    ]
    for (const { key, at } of ordered) {
      sql.put(key, '/repo/\u{10000}')
      sql.observe(key, ledgerEvent(1, 'session/start', at))
    }
    for (let i = 0; i <= ordered.length; i++) {
      expect(sql.activityPage({ ...query, cwd: '/repo/\u{10000}', after: ordered[i - 1] })).toEqual(
        ordered.slice(i, i + query.limit),
      )
    }
    await tables.close()
  })

  it('pages only active principal keys across sparse and dense ownership, including live workers', async () => {
    const tables = sqliteTables()
    const table = tables.table('session_workspaces')
    const index = new SessionWorkspaceIndex(table)
    const owners = new SessionPrincipalOwnershipIndex(tables.table('session_principal_ownership'))
    const principalId = "owner's id"
    const tied = '2026-09-12T00:01:00.000Z'
    const older = '2026-09-11T00:01:00.000Z'
    for (const [key, at, owner] of [
      ['0%_foreign', tied, 'other'],
      ['a%_one', tied, principalId],
      ['b%_pending', tied, principalId],
      ['c%_two', tied, principalId],
      ['d%_foreign', older, 'other'],
      ['e%_old', older, principalId],
      ['f%_elsewhere', older, principalId],
      ['g-mismatch', older, principalId],
      ['live', '', principalId],
      ['live-foreign', '', 'other'],
      ['live-pending', '', principalId],
    ] as const) {
      owners.bindNew(key, owner)
      if (!key.endsWith('pending')) owners.activateNew(key, owner)
      if (at) {
        index.put(key, key === 'f%_elsewhere' ? '/other' : '/repo')
        index.observe(key, ledgerEvent(1, 'session/start', at))
      }
    }
    const query = {
      principalId,
      scope: undefined,
      q: '%_',
      cwd: '/repo',
      after: undefined,
      limit: 1,
      live: [],
    }
    const first = { key: 'a%_one', at: tied }
    const second = { key: 'c%_two', at: tied }
    const last = { key: 'e%_old', at: older }
    const scope = new Set(['0%_foreign', 'b%_pending', 'c%_two', 'live-foreign', 'live'])
    const largeScope = new Set([...scope, ...Array.from({ length: 502 }, (_, i) => `missing-${i}`)])
    const live = ['live-foreign', 'live-pending', 'live-missing', 'live', 'live', '0%_foreign', 'a%_one']
    const workers = { ...query, q: undefined, cwd: undefined, live, limit: 10 }
    const get = vi.spyOn(index, 'get')
    expect(index.activityPage({ ...workers, principalId: 'unknown' })).toEqual([])
    expect(index.activityPage({ ...workers, principalId: '' })).toEqual([])
    for (const dense of [false, true]) {
      if (dense) {
        table.exec(
          `CREATE INDEX sidebar_owner ON session_principal_ownership (principal_id, reservation_state, session_id)`,
        )
        table.exec(
          `WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 502)
          INSERT INTO session_principal_ownership (session_id, principal_id, reservation_kind, reservation_state)
          SELECT 'extra-' || i, ?, 'new', 'active' FROM ids`,
          [principalId],
        )
      }
      expect(index.activityPage(query)).toEqual([first])
      expect(index.activityPage({ ...query, after: first, limit: 2 })).toEqual([second, last])
      expect(index.activityPage({ ...query, after: second })).toEqual([last])
      expect(index.activityPage({ ...query, after: last, limit: 10 })).toEqual([])
      for (const keys of [scope, largeScope]) {
        expect(index.activityPage({ ...query, scope: keys })).toEqual([second])
        expect(index.activityPage({ ...workers, scope: keys })).toEqual([second, { key: 'live', at: '' }])
      }
      expect(index.activityPage({ ...workers, after: last, q: 'live' })).toEqual([{ key: 'live', at: '' }])
      expect(index.activityPage({ ...workers, after: last, cwd: '/repo' })).toEqual([
        { key: 'g-mismatch', at: older },
      ])
    }
    owners.withdraw(first.key, principalId)
    owners.withdraw('live', principalId)
    expect(index.activityPage({ ...workers, q: 'live' })).toEqual([])
    expect(index.activityPage(query)).toEqual([second])
    expect(get).not.toHaveBeenCalledWith('live-foreign')
    expect(get).not.toHaveBeenCalledWith('live-pending')
    expect(get).not.toHaveBeenCalledWith('live-missing')
    const foreign = 'key\u{10000}'
    const paired = 'key\u{1f600}'
    const privateUse = 'key\ue000'
    const pending = 'key\u{10001}pending'
    const elsewhere = 'key\u{10002}'
    for (const key of [foreign, paired, privateUse, pending, elsewhere]) {
      const owner = key === foreign ? 'other' : principalId
      owners.bindNew(key, owner)
      if (key !== pending) owners.activateNew(key, owner)
      index.put(key, key === elsewhere ? '/other' : '/repo')
      index.observe(key, ledgerEvent(1, 'session/start', tied))
    }
    expect(index.activityPage(query)).toEqual([second])
    const unicode = { ...query, q: 'key' }
    const pairRow = { key: paired, at: tied }
    const privateRow = { key: privateUse, at: tied }
    expect(index.activityPage({ ...unicode, principalId: 'other' })).toEqual([{ key: foreign, at: tied }])
    expect(index.activityPage(unicode)).toEqual([pairRow])
    expect(index.activityPage({ ...unicode, after: pairRow })).toEqual([privateRow])
    expect(index.activityPage({ ...unicode, after: privateRow })).toEqual([])
    expect(index.activityPage({ ...unicode, q: '\u{1f600}' })).toEqual([pairRow])
    for (const keys of [new Set<string>(), largeScope]) {
      for (const key of [foreign, pending, elsewhere, privateUse]) keys.add(key)
      expect(index.activityPage({ ...unicode, scope: keys })).toEqual([privateRow])
      keys.add(paired)
      expect(index.activityPage({ ...unicode, scope: keys, limit: 3 })).toEqual([pairRow, privateRow])
    }
    for (const invalid of ['\0', '\ud800', '\udfff', '\u{10000}\ud800']) {
      expect(index.activityPage({ ...query, live: [`live${invalid}`] })).toBeUndefined()
      expect(index.activityPage({ ...query, after: { key: invalid, at: tied } })).toBeUndefined()
    }
    for (const value of ['bad\0', new Uint8Array([255])]) {
      table.exec('UPDATE session_workspaces SET last_active_at = ? WHERE session_key = ?', [value, foreign])
      expect(index.activityPage(query)).toBeUndefined()
    }
    table.exec('UPDATE session_workspaces SET last_active_at = NULL WHERE session_key = ?', [foreign])
    table.exec(
      `WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 502)
       INSERT INTO session_workspaces(session_key, cwd) SELECT char(65536) || i, '/repo' FROM ids`,
    )
    expect(index.activityPage(query)).toBeUndefined()
    expect(index.activityPage({ ...unicode, scope: largeScope })).toBeUndefined()
    const exact = { ...unicode, scope: new Set([privateUse]) }
    expect(index.activityPage(exact)).toEqual([privateRow])
    const scoped = { ...unicode, scope: new Set([foreign, pending, elsewhere, privateUse, paired]) }
    expect(index.activityPage(scoped)).toEqual([pairRow])
    expect(index.activityPage({ ...scoped, after: pairRow })).toEqual([privateRow])
    expect(index.activityPage({ ...scoped, after: privateRow })).toEqual([])
    for (const invalid of ['\0', '\ud800', '\udfff']) {
      expect(index.activityPage({ ...exact, scope: new Set([privateUse, invalid]) })).toBeUndefined()
    }
    table.exec('UPDATE session_workspaces SET cwd = ? WHERE session_key = ?', ['bad\0', foreign])
    expect(index.activityPage(exact)).toBeUndefined()
    await tables.close()
  })

  it('pages archived activity and rechecks a page after ownership and preferences change', async () => {
    const tables = sqliteTables()
    const table = tables.table('session_workspaces')
    const index = new SessionWorkspaceIndex(table)
    const owners = new SessionPrincipalOwnershipIndex(tables.table('session_principal_ownership'))
    const preferences = new SessionPreferencesStore(tables.table('session_preferences'))
    const principalId = 'owner'
    const at = '2026-09-12T00:00:00.000Z'
    const emoji = 'key%_\u{1f600}'
    const bmp = 'key%_\ue000'
    const live = ['live', 'live', 'live-foreign', 'live-pending', 'live-unarchived', 'key-unarchived']
    for (const key of ['foreign', 'pending', 'key-unarchived', 'key-restored', emoji, bmp, ...live]) {
      const principal = key.includes('foreign') ? 'other' : principalId
      owners.bindNew(key, principal)
      if (!key.includes('pending')) owners.activateNew(key, principal)
      if (!key.startsWith('live')) {
        index.put(key, '/repo')
        index.observe(key, ledgerEvent(1, 'session/start', at))
      }
      if (!key.endsWith('unarchived')) preferences.archive(key, key !== 'key-restored')
    }
    table.exec('UPDATE session_preferences SET archived = 2 WHERE session_key = ?', ['key-restored'])
    const base = { scope: undefined, q: undefined, cwd: undefined, after: undefined, limit: 2, live }
    const query = { ...base, principalId, archivedOnly: true as const, live: [...live, emoji, bmp] }
    const first = { key: emoji, at }
    const second = { key: bmp, at }
    const unbound = { key: 'live', at: '' }
    try {
      expect(index.activityPage(query)).toEqual([first, second])
      expect(index.activityPage({ ...query, after: second })).toEqual([unbound])
      expect(index.activityPage({ ...query, after: second })).toEqual([unbound])
      expect(index.activityPage({ ...query, after: unbound })).toEqual([])
      expect(index.activityPage({ ...query, principalId: 'unknown' })).toEqual([])
      expect(index.activityPage({ ...query, cwd: '/repo', q: '%_', after: first })).toEqual([second])
      expect(index.activityPage({ ...query, cwd: '/other' })).toEqual([])
      expect(index.activityPage({ ...query, scope: new Set(['pending', 'foreign', bmp, 'live']) })).toEqual([
        second,
        unbound,
      ])
      expect(() => index.activityPage({ ...base, archivedOnly: true })).toThrow()

      const archived = new Set([emoji, bmp, 'live'])
      expect(new Set(owners.activeArchivedSessionIds(principalId))).toEqual(archived)
      const candidates = [emoji, bmp, 'pending', 'foreign', 'live', 'live', 'key-unarchived', 'key-restored']
      expect(new Set(owners.activeArchivedSessionIds(principalId, candidates))).toEqual(archived)
      owners.withdraw(emoji, principalId)
      preferences.archive(bmp, false)
      expect(owners.activeArchivedSessionIds(principalId, candidates)).toEqual(['live'])
      // The previous cursor continues strictly after its location even if its row was restored.
      expect(index.activityPage({ ...query, after: second })).toEqual([unbound])
      expect(index.activityPage(query)).toEqual([unbound])
      owners.activateNew(emoji, principalId)
      preferences.archive(bmp, true)
      expect(index.activityPage(query)).toEqual([first, second])
      expect(index.activityPage({ ...query, after: { key: 'bad\0cursor', at } })).toBeUndefined()

      table.exec(
        `WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 502)
        INSERT INTO session_principal_ownership (session_id, principal_id, reservation_kind, reservation_state)
        SELECT 'dense-' || i, ?, 'new', 'active' FROM ids`,
        [principalId],
      )
      expect(index.activityPage(query)).toEqual([first, second])
      expect(index.activityPage({ ...query, after: first })).toEqual([second, unbound])
      expect(index.activityPage({ ...query, after: second })).toEqual([unbound])
      table.exec(
        `WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 502)
        INSERT INTO session_workspaces (session_key, cwd) SELECT char(65536) || i, '/repo' FROM ids`,
      )
      expect(index.activityPage(query)).toBeUndefined()
      expect(index.activityPage({ ...query, scope: new Set(candidates) })).toEqual([first, second])
      expect(new Set(owners.activeArchivedSessionIds(principalId))).toEqual(archived)
    } finally {
      await tables.close()
    }
  })

  it('opens a fresh table with every listing column and no ALTER or column probe', async () => {
    const tables = sqliteTables()
    const { table, sql } = recordingTable(tables.table('session_workspaces'))
    new SessionWorkspaceIndex(table)
    expect(sql.filter((s) => /ALTER TABLE|FROM session_workspaces LIMIT 1/.test(s))).toEqual([])
    expect(
      tables
        .table('x')
        .all<{ name: string }>("SELECT name FROM pragma_table_info('session_workspaces')")
        .map((c) => c.name),
    ).toEqual([
      'session_key',
      'cwd',
      'created_at',
      'last_seq',
      'generation',
      'preset',
      'profile_hash',
      'title',
      'last_active_at',
      'loop_pin',
      'message_at',
      'message_seq',
      'sidebar_sort_at',
      'sidebar_failed',
      'sidebar_group',
      'sidebar_target_seq',
    ])
    await tables.close()
  })

  it('restores the recorded loop without losing rows', async () => {
    const tables = sqliteTables()
    const table = tables.table('session_workspaces')
    const index = new SessionWorkspaceIndex(table)
    table.exec(
      "INSERT INTO session_workspaces (session_key, cwd, created_at, last_seq, title) VALUES ('old', '/w', '2026-09-01T00:00:00.000Z', 7, 'kept')",
    )
    expect(index.metadata('old')).toMatchObject({ createdAt: '2026-09-01T00:00:00.000Z', title: 'kept' })
    expect(index.metadata('old')?.lastActiveAt).toBeUndefined()
    index.observe('old', ledgerEvent(8, 'user/message', '2026-09-21T00:00:00.000Z'), 1)
    expect(new SessionWorkspaceIndex(table).metadata('old')?.lastActiveAt).toBe('2026-09-21T00:00:00.000Z')
    await index.refresh('old', {
      status: async () => ({ lastSeq: 8, preset: null }),
      scan: async () => [
        {
          ...(ledgerEvent(1, 'session/start', '2026-09-01T00:00:00.000Z') as Record<string, unknown>),
          data: { loop: { id: 'example.dag', version: '1.0.0' } },
        },
      ],
    })
    expect(new SessionWorkspaceIndex(table).metadata('old')).toMatchObject({
      title: 'kept',
      lastSeq: 8,
      loop: { id: 'example.dag', version: '1.0.0' },
    })
    await tables.close()
  })
})
