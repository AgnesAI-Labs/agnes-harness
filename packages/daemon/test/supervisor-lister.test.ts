import { ok } from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionPrincipalOwnershipIndex } from '@agnes/daemon-foundation/storage/session-ownership'
import {
  SessionPreferencesStore,
  withSessionPreferences,
} from '@agnes/daemon-foundation/storage/session-preferences'
import { withSessionPromptTitles } from '@agnes/daemon-foundation/storage/sidebar-sessions'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import type { EventEnvelope } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { MemorySessionWorkspaces, SessionWorkspaceIndex } from '../src/storage/lister.js'
import { sessionPageCandidates, supervisorArchivedList } from '../src/supervisor/registry-facade.js'
import { supervisorLister } from '../src/supervisor/supervisor.js'

// No live workers: every row comes from the durable workspace projection.
const idle = {
  keys: () => [],
  get: () => undefined,
  status: async () => ({ lastSeq: 0, preset: null }),
} as never

const event = (seq: number, type: string, ts: string, text = '你好') =>
  ({
    seq,
    ts,
    id: `id-${seq}`,
    type,
    lane: 'main',
    data:
      type === 'session/start'
        ? { preset: 'standard', loop: { id: 'example.dag', version: '1.0.0' } }
        : { content: [{ type: 'text', text }] },
    actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    origin: 'system',
    trust: 'trusted',
  }) as never

function seeded(): MemorySessionWorkspaces {
  const workspaces = new MemorySessionWorkspaces()
  const add = (key: string, created: string, chatted?: string) => {
    workspaces.put(key, '/w')
    workspaces.observe(key, event(1, 'session/start', created))
    if (chatted) workspaces.observe(key, event(2, 'user/message', chatted))
  }
  add('c-old-chatted-now', '2026-09-01T00:00:00.000Z', '2026-09-21T10:00:00.000Z')
  add('a-new-silent', '2026-09-21T09:00:00.000Z')
  add('b-tie', '2026-09-20T00:00:00.000Z')
  add('a-tie', '2026-09-20T00:00:00.000Z')
  add('z-chatted-long-ago', '2026-09-02T00:00:00.000Z', '2026-09-03T00:00:00.000Z')
  workspaces.observe('z-chatted-long-ago', event(3, 'assistant/message', '2026-09-22T00:00:00.000Z'))
  // Bound but not yet projected: no creation time to rank by.
  workspaces.put('no-projection', '/w')
  return workspaces
}

const expected = [
  'c-old-chatted-now',
  'a-new-silent',
  'a-tie',
  'b-tie',
  'z-chatted-long-ago',
  'no-projection',
]

describe('supervisorLister', () => {
  it('restores cloud titles, preserves manual names and matches legacy pagination after reopening SQLite', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cloud-title-'))
    let storage = createSqliteStorage({ file: join(root, 'sessions.db') })
    const table = () => {
      const t = storage.tables('@agnes/daemon').table('session_workspaces')
      return {
        exec: (sql: string, params: unknown[] = []) => {
          if (params.length) t.run(sql, params)
          else t.exec(sql)
        },
        get: <T>(sql: string, params: unknown[] = []) => t.get<T>(sql, params),
        all: <T>(sql: string, params: unknown[] = []) => t.all<T>(sql, params),
        transaction: <T>(fn: () => T) => t.transaction(fn),
      }
    }
    try {
      let t = table()
      const index = new SessionWorkspaceIndex(t)
      t.exec(
        'CREATE TABLE history (session_key TEXT, seq INTEGER, event TEXT, PRIMARY KEY (session_key, seq))',
      )
      for (const key of ['demo', 'failed', 'renamed', 'foreign']) {
        index.put(key, '/repo')
        const history: EventEnvelope[] = [
          event(1, 'session/start', '2026-11-20T00:00:00Z'),
          event(2, 'user/message', '2026-11-20T00:00:00Z', key === 'demo' ? 'ooo' : '你好'),
        ]
        for (const row of history) {
          index.observe(key, row)
          t.exec('INSERT INTO history VALUES (?, ?, ?)', [key, row.seq, JSON.stringify(row)])
        }
      }
      new SessionPreferencesStore(t).rename('renamed', '手动标题')
      await storage.close()
      storage = createSqliteStorage({ file: join(root, 'sessions.db') })
      t = table()
      let unavailable = true
      const scan = vi.fn(async (key: string, query: { fromSeq?: number; toSeq?: number; limit: number }) => {
        if (key === 'failed' && unavailable) throw new Error('temporarily unavailable')
        return t
          .all<{ event: string }>(
            'SELECT event FROM history WHERE session_key = ? AND seq >= ? AND seq <= ? ORDER BY seq LIMIT ?',
            [key, query.fromSeq ?? 1, query.toSeq ?? Number.MAX_SAFE_INTEGER, query.limit],
          )
          .map((row) => JSON.parse(row.event) as EventEnvelope)
      })
      // The flat cloud frame uses supervisorLister through session.list, not grouped sidebar.list.
      const lister = withSessionPromptTitles(
        withSessionPreferences(
          supervisorLister(idle, new SessionWorkspaceIndex(t)),
          new SessionPreferencesStore(t),
        ),
        scan,
      )
      const ordinary = await lister.list({ sessionIds: ['demo', 'failed', 'renamed'] })
      expect(ordinary.items.map((row) => row.sessionId)).toEqual(['demo', 'failed', 'renamed'])
      expect(ordinary.items[0]?.title).toBeUndefined()
      expect.soft(ordinary.items[0]?.lastMessageAt).toBe('2026-11-20T00:00:00.000Z')
      expect(scan).not.toHaveBeenCalled()
      const first = await lister.list({
        includePromptTitles: true,
        sessionIds: ['demo', 'failed', 'renamed'],
        limit: 1,
      })
      expect(first.items.map((row) => [row.sessionId, row.title])).toEqual([['demo', 'ooo']])
      expect(scan.mock.calls.map(([key]) => key)).toEqual(['demo'])
      ok(first.cursor, 'Expected another page of cloud sessions')
      const next = {
        includePromptTitles: true,
        sessionIds: ['demo', 'failed', 'renamed'],
        limit: 2,
        cursor: first.cursor,
      }
      const partial = await lister.list(next)
      expect(partial.items).toHaveLength(2)
      expect(partial.items[0]?.title).toBeUndefined()
      unavailable = false
      const second = await lister.list(next)
      expect(second.items.map((row) => [row.sessionId, row.title])).toEqual([
        ['failed', '你好'],
        ['renamed', '手动标题'],
      ])
      expect(scan.mock.calls.map(([key]) => key)).not.toContain('foreign')
      expect(scan.mock.calls.map(([key]) => key)).not.toContain('renamed')
      const reads = scan.mock.calls.length
      await lister.list({ includePromptTitles: true, sessionIds: ['demo', 'failed', 'renamed'] })
      expect(scan.mock.calls.length).toBe(reads)

      const durable = new SessionWorkspaceIndex(t)
      const tied = '2026-11-20T00:00:00Z'
      const paired = 'key\u{1f600}'
      const privateUse = 'key\ue000'
      for (const key of ['a%_other', 'b%_One', 'e%_Two', 'z-empty', paired, privateUse]) {
        durable.put(key, key === 'a%_other' ? '/repo/sub' : '/repo')
        if (key !== 'z-empty') durable.observe(key, event(1, 'session/start', tied))
      }
      durable.observe('demo', event(3, 'user/message', '2026-11-21T00:00:00Z'))
      durable.observe('demo', event(4, 'assistant/message', '2026-11-22T00:00:00Z'))
      t.exec("UPDATE session_workspaces SET last_active_at = '' WHERE session_key = 'b%_One'")
      t.exec(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<600)
        INSERT INTO session_workspaces(session_key, cwd, created_at) SELECT 'blocked-' || i, '/repo', ? FROM n`,
        [tied],
      )
      const liveOnly = 'z-\u{1f600}'
      const liveKeys = ['failed', 'foreign', 'a-live', 'a-live', 'zz-live', 'demo', 'z-empty', liveOnly]
      const status = vi.fn(async (key: string) => {
        if (key === 'failed') throw new Error('worker exited')
        return { lastSeq: 8, preset: 'live', permission: 'full-access' }
      })
      const live = {
        keys: () => liveKeys,
        get: (key: string) =>
          liveKeys.includes(key) ? { generation: 2, session: { lastSeq: 7 } } : undefined,
        status,
      } as never
      const listing = supervisorLister(live, durable)
      const reference = supervisorLister(live, {
        keys: () => durable.keys(),
        get: (key) => durable.get(key),
        metadata: (key) => durable.metadata(key),
      })
      const sessionIds = [
        'demo',
        'a%_other',
        'b%_One',
        'e%_Two',
        'failed',
        paired,
        privateUse,
        'a-live',
        'z-empty',
        liveOnly,
        'zz-live',
      ]
      const ownership = new SessionPrincipalOwnershipIndex(t)
      for (const key of [...sessionIds, 'foreign', 'renamed']) {
        const principal = key === 'foreign' ? 'other' : 'owner'
        ownership.bindNew(key, principal)
        if (key !== 'renamed') ownership.activateNew(key, principal)
      }
      const candidates = sessionPageCandidates(live, durable)
      expect(candidates('unknown', {})).toEqual([])
      expect(candidates('other', {})).toEqual(['foreign'])
      expect(candidates('owner', { q: '\u{1f600}' })).toEqual([paired, liveOnly])
      expect(candidates('owner', { q: '\u{1f600}', cwd: '/repo' })).toEqual([paired])
      expect(candidates('owner', { q: '%_', cwd: '/repo', limit: 1 })).toEqual(['b%_One', 'e%_Two'])
      expect(candidates('owner', { q: 'live', cwd: '/repo' })).toEqual([])
      expect(candidates('owner', { cursor: 'bad' })).toBeUndefined()
      expect(candidates('owner', { q: 'demo\0' })).toBeUndefined()
      const archivePreferences = new SessionPreferencesStore(t)
      for (const key of [paired, privateUse, liveOnly, 'zz-live', 'foreign', 'renamed', 'missing'])
        archivePreferences.archive(key, true)
      ownership.bindNew('missing', 'owner')
      ownership.activateNew('missing', 'owner')
      const archive = supervisorArchivedList(live, durable, ownership)
      const archiveQuery = { q: undefined, cwd: undefined, after: undefined, limit: 3 }
      const firstArchived = [
        { key: paired, at: tied },
        { key: privateUse, at: tied },
        { key: liveOnly, at: '' },
      ]
      // An unsafe live key forces the compatibility path even though that key is outside the owner scope.
      for (const fallback of [false, true]) {
        if (fallback) liveKeys.push('outside\ud800')
        expect(archive.candidates('owner', archiveQuery)).toEqual(firstArchived)
        expect(archive.candidates('owner', { ...archiveQuery, after: firstArchived[1] })).toEqual([
          { key: liveOnly, at: '' },
          { key: 'zz-live', at: '' },
        ])
        expect(archive.candidates('owner', { ...archiveQuery, cwd: '/repo' })).toEqual(
          firstArchived.slice(0, 2),
        )
        expect(archive.candidates('other', archiveQuery)).toMatchObject([{ key: 'foreign' }])
        if (fallback) liveKeys.pop()
      }
      const query = { sessionIds, limit: 2 }
      const seen: string[] = []
      let cursor: string | undefined
      do {
        const request = { limit: 2, ...(cursor ? { cursor } : {}) }
        const expectedPage = await reference.list({ ...request, sessionIds })
        expect(await listing.list({ ...request, sessionIds })).toEqual(expectedPage)
        const keys = candidates('owner', request)
        ok(keys, 'Expected indexed session candidates')
        expect(keys).toEqual(sessionIds.slice(seen.length, seen.length + 3))
        status.mockClear()
        const page = await listing.list({ ...request, sessionIds: ownership.activePageIds('owner', keys) })
        expect(page).toEqual(expectedPage)
        const ids = page.items.map((row) => row.sessionId)
        expect(new Set(status.mock.calls.map(([key]) => key))).toEqual(
          new Set(ids.filter((key) => liveKeys.includes(key))),
        )
        seen.push(...ids)
        expect(seen.length).toBeLessThanOrEqual(sessionIds.length)
        cursor = page.cursor
      } while (cursor)
      expect(seen).toEqual(sessionIds)
      expect(await listing.list({ sessionIds: [] })).toEqual({ items: [] })
      expect(await listing.list({ sessionIds: ['missing', 'missing'] })).toEqual({ items: [] })
      const sparse = {
        sessionIds: [...sessionIds, ...Array.from({ length: 150 }, (_, i) => `absent-${i}`)],
        limit: 2,
      }
      for (const cursor of [
        undefined,
        JSON.stringify([tied, 'a%_other']),
        JSON.stringify([tied, 'failed']),
        JSON.stringify(['', 'a-live']),
      ]) {
        const request = { ...sparse, ...(cursor ? { cursor } : {}) }
        expect(await listing.list(request)).toEqual(await reference.list(request))
      }
      expect(
        (await listing.list({ ...query, q: '%_', cwd: '/repo' })).items.map((row) => row.sessionId),
      ).toEqual(['b%_One', 'e%_Two'])
      expect(await listing.list({ ...query, q: 'one' })).toEqual({ items: [] })
      expect((await listing.list({ sessionIds: ['demo', 'failed'] })).items).toMatchObject([
        {
          sessionId: 'demo',
          lastSeq: 8,
          preset: 'live',
          permission: 'full-access',
          lastMessageAt: '2026-11-22T00:00:00.000Z',
        },
        { sessionId: 'failed', lastSeq: 2, preset: 'standard', lastMessageAt: '2026-11-20T00:00:00.000Z' },
      ])
      for (const filter of [
        { cursor: JSON.stringify([tied, 'b%_One\0']) },
        { cursor: JSON.stringify([`${tied}\ud800`, '']) },
        { q: 'demo\0' },
        { cwd: '/repo\0' },
        { cwd: '/repo', q: 'live' },
      ]) {
        const request = { ...query, ...filter }
        expect(await listing.list(request)).toEqual(await reference.list(request))
      }
      liveKeys.push('live\ud800')
      expect(await listing.list({ q: '\ud800' })).toEqual(await reference.list({ q: '\ud800' }))
      liveKeys.pop()
      for (const key of ['\ue000', '\u{10000}']) durable.put(key, '/repo')
      for (const boundary of [
        [tied, 'blocked-99'],
        [tied, paired],
        ['', 'zz-live'],
        ['', '\u{10000}'],
      ]) {
        const unicode = { limit: 1, cursor: JSON.stringify(boundary) }
        expect(await listing.list(unicode)).toEqual(await reference.list(unicode))
      }
    } finally {
      await storage.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reports the permission a live worker runs under and leaves projected rows without one', async () => {
    const live = {
      keys: () => ['a-new-silent'],
      get: (key: string) => (key === 'a-new-silent' ? { generation: 2, session: { lastSeq: 1 } } : undefined),
      status: async () => ({ lastSeq: 1, preset: 'standard', permission: 'full-access' }),
    } as never
    const page = await supervisorLister(live, seeded()).list({ limit: 50 })
    expect(page.items.find((row) => row.sessionId === 'a-new-silent')).toMatchObject({
      preset: 'standard',
      permission: 'full-access',
    })
    expect(page.items.find((row) => row.sessionId === 'b-tie')).not.toHaveProperty('permission')
  })

  it('orders by the latest user message, then creation time, ties and unprojected rows last', async () => {
    const page = await supervisorLister(idle, seeded()).list({ limit: 50 })
    expect(page.items.map((row) => row.sessionId)).toEqual(expected)
    expect(page.cursor).toBeUndefined()
    expect(page.items[0]?.loop).toEqual({ id: 'example.dag', version: '1.0.0' })
    expect(page.items.at(-1)?.loop).toBeUndefined()
  })

  it('pages through the recency order without repeating or skipping a row', async () => {
    const lister = supervisorLister(idle, seeded())
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const page = await lister.list({ limit: 2, ...(cursor ? { cursor } : {}) })
      seen.push(...page.items.map((row) => row.sessionId))
      cursor = page.cursor
    } while (cursor)
    expect(seen).toEqual(expected)
  })

  it('rejects a cursor it did not issue, including the old bare-key form', async () => {
    const lister = supervisorLister(idle, seeded())
    for (const cursor of ['a-tie', '[1,2]', '["only-one"]'])
      await expect(lister.list({ cursor })).rejects.toMatchObject({
        code: -32602,
        data: { code: 'INVALID_PARAMS' },
      })
  })

  it('applies the owner scope before ordering', async () => {
    const page = await supervisorLister(idle, seeded()).list({
      sessionIds: ['z-chatted-long-ago', 'a-new-silent'],
    })
    expect(page.items.map((row) => row.sessionId)).toEqual(['a-new-silent', 'z-chatted-long-ago'])
    expect(page.items[0]).not.toHaveProperty('lastMessageAt')
    expect(page.items[1]?.lastMessageAt).toBe('2026-09-22T00:00:00.000Z')

    const workspaces = seeded()
    const scope = ['a-tie', 'b-tie']
    const custom = {
      keys: () => workspaces.keys(),
      metadata: (key: string) => {
        expect(scope).toContain(key)
        return workspaces.metadata(key)
      },
      activityPage: () => [
        { key: 'foreign', at: 'newest' },
        { key: 'a-tie', at: '' },
      ],
    }
    const safe = await supervisorLister(idle, custom).list({ sessionIds: scope, limit: 1 })
    expect(safe.items.map((row) => row.sessionId)).toEqual(['a-tie'])
    expect(safe.cursor).toBe(JSON.stringify(['2026-09-20T00:00:00.000Z', 'a-tie']))
    const valid = await supervisorLister(idle, {
      ...custom,
      activityPage: () => scope.map((key) => ({ key, at: '2026-09-20T00:00:00.000Z' })),
      metadata: (key) => {
        expect(key).toBe('a-tie')
        return workspaces.metadata(key)
      },
    }).list({ sessionIds: scope, limit: 1 })
    expect(valid).toEqual(safe)
  })
})
