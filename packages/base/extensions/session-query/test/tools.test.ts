import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ToolContext, ToolResult } from '@agnes/extension-api'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { HistoryIndex } from '@agnes/history-index'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSessionQueryExtension,
  sessionEventReadTool,
  sessionEventSearchTool,
  sessionRecallTool,
  sessionRefReadTool,
  sessionSearchTool,
  sessionTraceTool,
} from '../src/index.js'
import { closeSessionQuery, mountSessionQuery } from '../src/runtime.js'

const dirs: string[] = []
afterEach(() => {
  closeSessionQuery()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agh-session-query-'))
  dirs.push(dir)
  return dir
}

function seed(dir: string): void {
  const ledger = new DatabaseSync(join(dir, 'sessions.db'))
  ledger.exec(`CREATE TABLE events (
    session_key TEXT, seq INTEGER, ts TEXT, id TEXT, type TEXT, origin TEXT, trust TEXT,
    source_event_seqs TEXT, data TEXT
  )`)
  ledger.exec(`CREATE TABLE sessions (session_key TEXT PRIMARY KEY, parent_key TEXT, created_at TEXT)`)
  const event = ledger.prepare(
    `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
     VALUES (?, ?, 't', ?, 'user/message', 'user', 'untrusted', ?, ?)`,
  )
  const session = ledger.prepare(
    `INSERT INTO sessions (session_key, parent_key, created_at) VALUES (?, ?, 't')`,
  )
  session.run('self', 'parent-secret')
  session.run('peer', null)
  session.run('other-owner', null)
  session.run('away', null)
  session.run('readerless', null)
  session.run('parent-secret', null)
  ledger.exec(
    `INSERT INTO events SELECT session_key,1,'t',session_key || ':start','session/start','system','trusted',NULL,json_object('key',session_key) FROM sessions`,
  )
  event.run('self', 2, 'self:2', null, JSON.stringify({ text: 'alpha bridge repair' }))
  event.run('peer', 2, 'peer:1', null, JSON.stringify({ text: 'alpha bridge repair extra' }))
  event.run('other-owner', 2, 'other:1', null, JSON.stringify({ text: 'alpha bridge repair secret' }))
  event.run('away', 2, 'away:1', null, JSON.stringify({ text: 'alpha bridge repair elsewhere' }))
  event.run('readerless', 2, 'open:1', null, JSON.stringify({ text: 'alpha bridge repair public' }))
  ledger.close()
  mkdirSync(join(dir, 'tables'))
  const side = new DatabaseSync(join(dir, 'tables', 'daemon.db'))
  side.exec(`CREATE TABLE session_workspaces (session_key TEXT PRIMARY KEY, cwd TEXT NOT NULL)`)
  side.exec(
    `CREATE TABLE session_principal_ownership (session_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL)`,
  )
  const workspace = side.prepare(`INSERT INTO session_workspaces (session_key, cwd) VALUES (?, ?)`)
  const owner = side.prepare(
    `INSERT INTO session_principal_ownership (session_id, principal_id) VALUES (?, ?)`,
  )
  for (const [key, cwd] of [
    ['self', '/work/a'],
    ['peer', '/work/a'],
    ['other-owner', '/work/a'],
    ['away', '/work/b'],
    ['readerless', '/work/a'],
  ] as const) {
    workspace.run(key, cwd)
  }
  owner.run('self', 'owner-a')
  owner.run('peer', 'owner-a')
  owner.run('other-owner', 'owner-b')
  owner.run('away', 'owner-a')
  side.close()
}

function caller(workspaceRoot: string, cwd = workspaceRoot): ToolContext {
  return {
    session: { key: 'self', lane: 'main', workspaceRoot, toolUseId: 't', depth: 0, generationDepth: 0 },
    cwd,
    actor: { id: 'owner-b' },
  } as ToolContext
}

function text(result: ToolResult): string {
  const block = result.content[0]
  return block?.type === 'text' ? block.text : ''
}

describe('session query tools', () => {
  it('searches the caller workspace and includes only compacted history from the caller', async () => {
    const dir = tempDir()
    seed(dir)
    mountSessionQuery(dir)
    const indexing = vi
      .spyOn(HistoryIndex.prototype, 'query')
      .mockReturnValueOnce({
        items: [],
        partial: true,
        generation: 1,
        truncated: false,
      })
      .mockReturnValueOnce({ items: [], generation: 1, truncated: true })
    try {
      const pending = await sessionRecallTool.execute({ query: '植被' }, caller('/work/a'))
      expect(text(pending)).toContain('indexing is still in progress')
      expect(text(pending)).not.toContain('No matching history')
      expect(pending.structured).toBeUndefined()
      const limited = await sessionSearchTool.execute({ query: 'report' }, caller('/work/a'))
      expect(text(limited)).toContain('only partly searched')
      expect(text(limited)).not.toMatch(/No matching history|indexing is still in progress/)
      expect(limited.structured).toBeUndefined()
    } finally {
      indexing.mockRestore()
    }
    const found = await sessionSearchTool.execute({ query: 'alpha bridge' }, caller('/work/a'))
    expect(found.isError).toBeUndefined()
    expect(found.structured).toEqual({ historyMatches: 2 })
    expect(text(found)).toMatch(/compacted.*this lane.*visible messages/i)
    expect(text(found)).toContain('peer')
    expect(text(found)).toContain('readerless')
    expect(text(found)).not.toContain('session self')
    expect(text(found)).not.toContain('other-owner')
    expect(text(found)).not.toContain('away')
    expect(text(found)).not.toContain('secret')
    const nested = await sessionSearchTool.execute(
      { query: 'alpha bridge' },
      caller('/work/a', '/work/a/nested'),
    )
    expect(text(nested)).toBe(text(found))
    const missingRoot = await sessionSearchTool.execute({ query: 'alpha bridge' }, caller('', '/work/a'))
    expect(missingRoot.isError).toBeUndefined()
    expect(missingRoot.structured).toEqual({ historyMatches: 0 })
    expect(text(missingRoot)).toMatch(/compacted.*this lane.*visible messages/i)
    expect(text(missingRoot)).toContain('No matching history.')
    expect(text(missingRoot)).toMatch(/corrections.*sessionId.*seq.*new lead.*gap/i)

    using ledger = new DatabaseSync(join(dir, 'sessions.db'))
    ledger.exec(`
      ALTER TABLE events ADD COLUMN lane TEXT NOT NULL DEFAULT 'main';
      INSERT INTO events VALUES
        ('self',3,'t','self:3','user/message','user','untrusted',NULL,'{"text":"retained blackthorn"}','main'),
        ('self',4,'t','self:4','user/message','user','untrusted',NULL,'{"text":"archived foxglove"}','other'),
        ('self',5,'t','self:5','x/core/compaction-begin','system','trusted',NULL,'{"range":[4,4]}','other'),
        ('self',6,'t','self:6','assistant/message','model','trusted','[4]','{"text":"Summary"}','other'),
        ('self',7,'t','self:7','x/core/compaction-end','system','trusted',NULL,'{}','other'),
        ('self',8,'t','self:8','x/core/compaction-begin','system','trusted',NULL,'{"range":[2,2]}','main'),
        ('self',9,'t','self:9','assistant/message','model','trusted','[2]','{"text":"Summary"}','main'),
        ('self',10,'t','self:10','x/core/compaction-end','system','trusted',NULL,'{}','main');
    `)
    const compacted = text(await sessionSearchTool.execute({ query: 'alpha bridge' }, caller('/work/a')))
    expect(compacted).toMatch(
      /session self\ntitle: [^\n]*\nworkspace: [^\n]*\nmatch: \[alpha bridge\] repair/,
    )
    const anchor = /session self\n[^\n]*\n[^\n]*\nmatch: [^\n]*\nevent: #(\d+) user\/message/.exec(compacted)
    expect(anchor?.[1]).toBe('2')
    expect(compacted).toContain('event: #2 user/message\nrecorded: t')
    const entry = await sessionEventReadTool.execute(
      { sessionId: 'self', seq: Number(anchor?.[1]) },
      caller('/work/a'),
    )
    expect(text(entry)).toContain('alpha bridge repair')
    expect(text(entry)).toContain('recorded: t')
    for (const query of ['blackthorn', 'foxglove', 'secret', 'elsewhere', 'absent']) {
      for (const tool of [sessionSearchTool, sessionRecallTool]) {
        const result = await tool.execute({ query }, caller('/work/a'))
        expect(result).toEqual(missingRoot)
        expect(text(result)).not.toContain(query)
      }
    }
    const within = (query: string) =>
      sessionEventSearchTool.execute({ sessionId: 'self', query }, caller('/work/a'))
    expect(text(await within('blackthorn'))).toContain('session self #3')
    const focused = (seq: number) =>
      sessionEventSearchTool.execute({ sessionId: 'self', query: 'blackthorn', seq }, caller('/work/a'))
    expect(text(await focused(3))).toContain('session self #3')
    expect((await focused(2)).structured).toEqual({ historyMatches: 0 })
    expect(text(found)).not.toContain('Open numbered hits')
    const empty = await within('absent')
    expect(empty.isError).toBeUndefined()
    expect(text(empty)).toMatch(/events in the requested session/i)
    expect(text(empty)).not.toContain('compacted')
  })

  it('uses one denial for a hidden session and a missing session', async () => {
    const dir = tempDir()
    seed(dir)
    mountSessionQuery(dir)
    const hidden = await sessionEventSearchTool.execute(
      { sessionId: 'other-owner', query: 'alpha' },
      caller('/work/a'),
    )
    const missing = await sessionEventSearchTool.execute(
      { sessionId: 'missing', query: 'alpha' },
      caller('/work/a'),
    )
    expect(text(hidden)).toBe('Not authorized to read that session.')
    expect(text(hidden)).toBe(text(missing))
    expect(hidden.isError).toBe(true)
    expect(hidden.structured).toBeUndefined()
    expect(text(hidden)).not.toContain('secret')
    const legacy = await sessionEventReadTool.execute({ sessionId: 'self', seq: 2 }, caller('/work/a'))
    expect(text(legacy)).toMatch(/freshness: unknown\nversion: legacy:/)
    const own = await sessionEventReadTool.execute({ sessionId: 'self', seq: 99 }, caller('/work/a'))
    expect(text(own)).toBe('Event not found.')
    const trace = await sessionTraceTool.execute({ sessionId: 'self' }, caller('/work/a'))
    expect(text(trace)).not.toContain('parent-secret')
    expect(text(trace)).toContain('[unavailable]')
  })

  it('reports an unmounted index and still loads when the ledger is absent', () => {
    const missing = sessionSearchTool.execute({ query: 'alpha' }, caller('/work/a'))
    return expect(missing).resolves.toMatchObject({
      isError: true,
      content: [{ text: 'History search is not mounted.' }],
    })
  })

  it('binds an empty data directory without throwing', () => {
    const dir = tempDir()
    const warnings: string[] = []
    const factory = createSessionQueryExtension({ dataDir: dir })
    const dispose = extensionFactoryOf(factory)({
      registerTool: () => () => undefined,
      registerHook: () => () => undefined,
      ctx: {
        log: {
          debug() {},
          info() {},
          warn(message: string) {
            warnings.push(message)
          },
          error() {},
        },
      },
    } as unknown as ExtensionAPI)
    expect(warnings).toEqual([])
    expect(typeof dispose).toBe('function')
    if (typeof dispose === 'function') dispose()
  })
})

it('uses the invocation capability for first and next and preserves exact failures without searching', async () => {
  expect(sessionRefReadTool.description).toMatch(/r1\..*without the brackets/i)
  expect(sessionRefReadTool.description).toContain('Envelope IDs')
  const base = caller('/work/a')
  const version = 'a'.repeat(64)
  const saved = { ref: 'r1.1.1', mode: 'snapshot', expectedVersion: version } as const
  const ctx = {
    ...base,
    refReader: {
      async first() {
        return { ok: false, code: 'UNVERIFIED', privateDetail: 'hidden' } as const
      },
      async next() {
        return { ok: false, code: 'EXPIRED' } as const
      },
    },
  }
  for (const [args, code] of [
    [{ ref: 'r1.1.1', mode: 'current' }, 'UNVERIFIED'],
    [saved, 'UNVERIFIED'],
    [{ cursor: 'opaque' }, 'EXPIRED'],
    [{ cursor: 'opaque', expectedVersion: version }, 'INVALID_REF'],
    [{ ...saved, expectedVersion: '' }, 'INVALID_REF'],
    [{ ref: 'self#2', mode: 'snapshot' }, 'INVALID_REF'],
    [{ ref: 'a'.repeat(32) + '-n' + 'b'.repeat(16) + '-1', mode: 'snapshot' }, 'INVALID_REF'],
    [{ ref: 'r1.1.1', mode: 'snapshot', cursor: 'mixed' }, 'INVALID_REF'],
    [{ ref: 'r1.1.257', mode: 'snapshot' }, 'INVALID_REF'],
  ] as const) {
    expect.soft(JSON.parse(text(await sessionRefReadTool.execute(args, ctx)))).toEqual({ ok: false, code })
  }
  expect(
    JSON.parse(text(await sessionRefReadTool.execute({ ref: 'r1.1.1', mode: 'snapshot' }, base))),
  ).toEqual({ ok: false, code: 'DENIED' })
  const publicPage = {
    ok: true,
    requested: 'r1.1.1',
    resolvedRef: 'r1.1.1',
    version,
    freshness: 'historical',
    expiresAt: null,
    spanSha: 'hash',
    spanBytes: 1,
    pageBounds: [0, 1],
    text: 'x',
    lastPage: true,
    cursor: null,
  } as const
  const mismatch = { ok: false, code: 'VERSION_MISMATCH' }
  const unverified = { ok: false, code: 'UNVERIFIED' }
  for (const [raw, expected] of [
    [
      { ok: false, code: 'PRIVATE_DRIVER_REASON', detail: 'hidden' },
      { ok: false, code: 'UNAVAILABLE' },
    ],
    [{ ...publicPage, privateDetail: { path: 'hidden' } }, publicPage],
    // The short number and even the passage can coincide in unrelated views.
    [{ ...publicPage, version: 'b'.repeat(64) }, mismatch],
    [{ ...publicPage, requested: 'r1.1.2', resolvedRef: 'r1.1.2' }, mismatch],
    [{ ...publicPage, resolvedRef: 'r1.1.2' }, mismatch],
    [{ ...publicPage, spanSha: '' }, unverified],
    [{ ...publicPage, freshness: 'current' }, unverified],
    [
      { ok: false, code: 'DENIED' },
      { ok: false, code: 'DENIED' },
    ],
  ] as const) {
    const injected = {
      ...ctx,
      refReader: { ...ctx.refReader, first: async () => raw },
    } as unknown as ToolContext
    const answer = await sessionRefReadTool.execute(saved, injected)
    expect(JSON.parse(text(answer))).toEqual(expected)
    expect(answer.isError).toBe(expected.ok ? undefined : true)
    expect(answer.structured).toEqual(expected.ok ? { historyEvidence: true } : undefined)
  }
  const local = { ...ctx, refReader: { ...ctx.refReader, first: async () => publicPage } }
  expect(
    JSON.parse(text(await sessionRefReadTool.execute({ ref: saved.ref, mode: 'snapshot' }, local))),
  ).toEqual(publicPage)
  expect(
    JSON.parse(text(await sessionRefReadTool.execute({ ref: saved.ref, mode: 'current' }, local))),
  ).toEqual(unverified)
  const cancelled = new AbortController()
  const interrupted = {
    ...ctx,
    signal: cancelled.signal,
    refReader: {
      ...ctx.refReader,
      async first() {
        cancelled.abort()
        return publicPage
      },
    },
  }
  await expect(sessionRefReadTool.execute(saved, interrupted)).rejects.toMatchObject({ name: 'AbortError' })
  const dir = tempDir()
  seed(dir)
  mountSessionQuery(dir)
  expect(text(await sessionEventReadTool.execute({ sessionId: 'peer', seq: 1 }, ctx))).toBe(
    'Not authorized to read that session.',
  )
})

it('requires a positive physical caller identity and refuses stale or missing index self rows', async () => {
  const dir = tempDir()
  seed(dir)
  mountSessionQuery(dir)
  const ctx = caller('/work/a')
  const read = () => sessionEventReadTool.execute({ sessionId: 'readerless', seq: 2 }, ctx)
  expect((await read()).isError).toBeUndefined()
  {
    using index = new DatabaseSync(HistoryIndex.v2Path(dir))
    index.exec("UPDATE sessions SET basis=json_remove(basis,'$.format') WHERE session_id='readerless'")
  }
  expect(text(await read())).toBe('Not authorized to read that session.')
  using ledger = new DatabaseSync(join(dir, 'sessions.db'))
  ledger.exec('ALTER TABLE sessions ADD COLUMN format_version INTEGER DEFAULT 1')
  ledger.exec("UPDATE sessions SET format_version=2 WHERE session_key='parent-secret'")
  expect(text(await read())).toBe('Not authorized to read that session.')
  ledger.exec("UPDATE sessions SET format_version=1 WHERE session_key='parent-secret'")
  expect((await read()).isError).toBeUndefined()
  ledger.exec("UPDATE sessions SET format_version=2 WHERE session_key='readerless'")
  using side = new DatabaseSync(join(dir, 'tables', 'daemon.db'))
  side.exec(
    `ALTER TABLE session_workspaces ADD COLUMN title TEXT;
    UPDATE session_workspaces SET title='prior workspace title' WHERE session_key='readerless';
    CREATE TABLE session_preferences(session_key,title);
    INSERT INTO session_preferences VALUES('readerless','withdrawn title');
    CREATE TABLE session_title_instances(session_key,incarnation,title);
    INSERT INTO session_title_instances VALUES('readerless','readerless:start','withdrawn title')`,
  )
  expect(text(await read())).toBe('Not authorized to read that session.')
  ledger.exec(
    "DELETE FROM sessions WHERE session_key='readerless'; DELETE FROM events WHERE session_key='readerless'",
  )
  const empty = await sessionSearchTool.execute({ query: 'unrecorded' }, ctx)
  expect(empty.structured).toEqual({ historyMatches: 0 })
  expect(await sessionSearchTool.execute({ query: 'withdrawn title' }, ctx)).toEqual(empty)
  ledger.exec(`INSERT INTO sessions VALUES('readerless',NULL,'t',1);
    INSERT INTO events VALUES('readerless',1,'t','new-instance','session/start','system','trusted',NULL,'{"key":"readerless"}');
    INSERT INTO events VALUES('readerless',2,'t','new-prompt','user/message','user','untrusted',NULL,'{"text":"replacement prompt"}')`)
  for (const fresh of [false, true]) {
    if (fresh) {
      closeSessionQuery()
      rmSync(HistoryIndex.v2Path(dir))
      mountSessionQuery(dir)
    }
    expect(await sessionSearchTool.execute({ query: 'withdrawn title' }, ctx)).toEqual(empty)
    expect(await sessionSearchTool.execute({ query: 'prior workspace title' }, ctx)).toEqual(empty)
    expect(text(await sessionSearchTool.execute({ query: 'replacement prompt' }, ctx))).toContain(
      'title: replacement prompt',
    )
  }
  const own = () => sessionEventReadTool.execute({ sessionId: 'self', seq: 2 }, ctx)
  expect((await own()).isError).toBeUndefined()
  using index = new DatabaseSync(HistoryIndex.v2Path(dir))
  index.exec("DELETE FROM sessions WHERE session_id='self'")
  expect(text(await own())).toBe('Not authorized to read that session.')
  ledger.exec("UPDATE sessions SET format_version=2 WHERE session_key='self'")
  expect(text(await own())).toBe('Not authorized to read that session.')
  ledger.exec("DELETE FROM sessions WHERE session_key='self'")
  expect(text(await own())).toBe('Not authorized to read that session.')
})
