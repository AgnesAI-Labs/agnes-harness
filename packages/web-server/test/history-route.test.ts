import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { HistoryIndexError, searchHistoryDirectory } from '@agnes/history-index'
import { rpcError } from '@agnes/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultHistoryDataDir, handleHistorySearch } from '../src/history-route.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function seed(workspace = '/work/a'): string {
  const dir = mkdtempSync(join(tmpdir(), 'agh-history-route-'))
  dirs.push(dir)
  const ledger = new DatabaseSync(join(dir, 'sessions.db'))
  ledger.exec(`CREATE TABLE events (
    session_key TEXT, seq INTEGER, ts TEXT, id TEXT, type TEXT, origin TEXT, trust TEXT,
    source_event_seqs TEXT, data TEXT
  )`)
  ledger.exec(`CREATE TABLE sessions (session_key TEXT PRIMARY KEY, parent_key TEXT, created_at TEXT)`)
  ledger.exec("INSERT INTO sessions VALUES ('mine', NULL, 't')")
  ledger
    .prepare(
      "INSERT INTO events VALUES ('mine',1,'t','mine:start','session/start','system','trusted',NULL,?)",
    )
    .run(JSON.stringify({ key: 'mine' }))
  ledger
    .prepare(
      `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
       VALUES ('mine', 2, 't', 'mine:2', 'user/message', 'user', 'untrusted', NULL, ?)`,
    )
    .run(JSON.stringify({ text: 'alpha bridge repair' }))
  ledger.close()
  mkdirSync(join(dir, 'tables'))
  const side = new DatabaseSync(join(dir, 'tables', 'daemon.db'))
  side.exec(`CREATE TABLE session_workspaces (session_key TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT)`)
  side.exec(
    `CREATE TABLE session_principal_ownership (session_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL)`,
  )
  side
    .prepare(`INSERT INTO session_workspaces (session_key, cwd, title) VALUES (?, ?, ?)`)
    .run('mine', workspace, 'Bridge notes')
  side.exec(`CREATE TABLE session_preferences (session_key TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE session_title_instances (session_key TEXT PRIMARY KEY, incarnation TEXT, title TEXT);
    INSERT INTO session_preferences VALUES ('mine', 'Bridge notes');
    INSERT INTO session_title_instances VALUES ('mine', 'mine:start', 'Bridge notes')`)
  side
    .prepare(`INSERT INTO session_principal_ownership (session_id, principal_id) VALUES (?, ?)`)
    .run('mine', 'owner-a')
  side.close()
  return dir
}

const origin = 'http://127.0.0.1:4177'

function call(dir: string, search: string, extra: { method?: string; origin?: string; site?: string } = {}) {
  return handleHistorySearch({
    method: extra.method ?? 'GET',
    search,
    origin: extra.origin === undefined ? origin : extra.origin,
    site: extra.site ?? 'same-origin',
    expectedOrigin: origin,
    searchHistory: async (params) => {
      try {
        const page = searchHistoryDirectory(dir, params)
        return { items: page.items, truncated: page.truncated, ...(page.next ? { next: page.next } : {}) }
      } catch (error) {
        throw {
          rpc:
            error instanceof HistoryIndexError &&
            (error.code === 'DENIED' || error.code === 'MULTIPLE_OWNERS')
              ? rpcError('CAPABILITY_DENIED')
              : rpcError('INVALID_PARAMS', {
                  reason: error instanceof HistoryIndexError ? error.code : 'UNAVAILABLE',
                }),
        }
      }
    },
  })
}

describe('history search route', () => {
  it.each([
    ['/work/Alpha App', 'A'],
    ['C:\\Users\\tester\\Alpha_App', 'users\\tester'],
    ['/work/100%_real', '%_'],
  ])('filters workspace paths by literal contained text (%s)', async (workspace, fragment) => {
    const dir = seed(workspace)
    for (const q of ['', 'alpha']) {
      const params = new URLSearchParams({ q, workspace: fragment })
      const result = await call(dir, `?${params}`)
      expect(result.status).toBe(200)
      expect(result.body).toMatchObject({ items: [{ sessionId: 'mine', workspace }] })
    }
    const absent = await call(dir, `?${new URLSearchParams({ workspace: '%missing_' })}`)
    expect(absent.status).toBe(200)
    expect(absent.body).toMatchObject({ items: [] })
  })
  it('searches the ledger for the sole owner and pages the list', async () => {
    const dir = seed()
    const found = await call(dir, '?q=alpha+bridge&title=Bridge&workspace=/work/a')
    expect(found.status).toBe(200)
    expect(found.body).toMatchObject({ items: [{ sessionId: 'mine', title: 'Bridge notes' }] })
    const page = await call(dir, '?workspace=/work/a')
    expect(page.status).toBe(200)
    const body = page.body as { items: unknown[]; next?: string }
    expect(body.items.length).toBeGreaterThan(0)
  })

  it('rejects a cross-site request, a non-GET, and a second owner', async () => {
    const dir = seed()
    for (const [site, status] of [
      [[], 200],
      [['same-origin', 'cross-site'], 200],
      [['none', 'cross-site'], 200],
      [['cross-site', 'same-origin'], 403],
    ] as const) {
      const { signal } = new AbortController()
      const calls: unknown[] = []
      const result = await handleHistorySearch({
        method: 'GET',
        search: '?q=alpha&requestId=browser',
        origin: undefined,
        site: [...site],
        expectedOrigin: origin,
        signal,
        searchHistory: async (params, received) => {
          calls.push([params, received])
          return { items: [], truncated: false }
        },
      })
      expect(result.status).toBe(status)
      expect(calls).toEqual(
        status === 200
          ? [[{ query: 'alpha', title: '', workspace: '', workspaceMatch: 'contains' }, signal]]
          : [],
      )
    }
    expect((await call(dir, '?q=alpha', { site: 'cross-site' })).status).toBe(403)
    expect((await call(dir, '?q=alpha', { method: 'POST' })).status).toBe(405)
    const side = new DatabaseSync(join(dir, 'tables', 'other.db'))
    side.exec(`CREATE TABLE session_workspaces (session_key TEXT PRIMARY KEY, cwd TEXT NOT NULL)`)
    side.exec(
      `CREATE TABLE session_principal_ownership (session_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL)`,
    )
    side.prepare(`INSERT INTO session_workspaces (session_key, cwd) VALUES ('extra', '/work/a')`).run()
    side
      .prepare(
        `INSERT INTO session_principal_ownership (session_id, principal_id) VALUES ('extra', 'owner-c')`,
      )
      .run()
    side.close()
    const denied = await call(dir, '')
    expect(denied.status).toBe(403)
    expect(denied.body).toMatchObject({
      error: {
        code: -32006,
        data: {
          code: 'CAPABILITY_DENIED',
          messageKey: 'appServer.errors.forbidden',
          diagnosticId: expect.any(String),
        },
      },
    })
    expect(JSON.stringify(denied.body)).not.toContain('MULTIPLE_OWNERS')
  })
})

it.each([undefined, '/synthetic/current'])('refuses retired history home with AGH_HOME=%s', (AGH_HOME) => {
  expect(() => defaultHistoryDataDir({ AGH_HOME, AGNES_HOME: '/synthetic/old' })).toThrow(
    /AGNES_HOME.*clean home/,
  )
})
