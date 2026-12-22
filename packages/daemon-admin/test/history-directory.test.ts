import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { HistoryIndex, searchHistoryDirectory } from '@agnes/history-index'
import { assert, expect, it, vi } from 'vitest'
import { createAppServerAdmin } from '../src/app-server.js'

it('pages the directory inside the available workspace domain, including sessions below the old hit cap', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agh-admin-history-'))
  const dataDir = join(home, 'data')
  const workspace = join(home, 'allowed'),
    hidden = join(home, 'withdrawn')
  mkdirSync(join(dataDir, 'tables'), { recursive: true })
  let closeReader: (() => void) | undefined
  try {
    using db = new DatabaseSync(join(dataDir, 'sessions.db'))
    db.exec('CREATE TABLE events(session_key,seq,ts,id,type,origin,trust,source_event_seqs,data)')
    db.exec('CREATE TABLE sessions(session_key PRIMARY KEY,parent_key,created_at)')
    using side = new DatabaseSync(join(dataDir, 'tables/daemon.db'))
    side.exec('CREATE TABLE session_workspaces(session_key,cwd,title)')
    const put = db.prepare("INSERT INTO events VALUES(?,?,'t',?,'user/message','user','untrusted',NULL,?)")
    db.exec('BEGIN')
    side.exec('BEGIN')
    for (const [id, path, n] of [
      ['hidden', hidden, 420],
      ['many', workspace, 420],
      ['last', workspace, 1],
    ] as const) {
      side.prepare('INSERT INTO session_workspaces VALUES(?,?,?)').run(id, path, id)
      db.prepare("INSERT INTO sessions VALUES(?,NULL,'t')").run(id)
      db.prepare("INSERT INTO events VALUES(?,1,'t',?,'session/start','system','trusted',NULL,?)").run(
        id,
        id + ':start',
        JSON.stringify({ key: id }),
      )
      for (let seq = 2; seq <= n + 1; seq++)
        put.run(id, seq, id + seq, JSON.stringify({ text: 'needle ' + id }))
    }
    db.exec('COMMIT')
    side.exec('COMMIT')
    let available = workspace
    const options = {
      home,
      dataDir,
      profileDir: join(home, 'profiles'),
      resolveProfile: async () => {
        throw new Error('unused')
      },
      workspaces: async () => ({
        items: [hidden, workspace].map((path) => ({ path, available: path === available })),
      }),
    }
    const admin = createAppServerAdmin(options)
    const historyPaths = vi.fn(async (): Promise<readonly string[]> => [available])
    const paged = createAppServerAdmin({
      ...options,
      historyPaths,
      ownHistoryReader: (close) => {
        closeReader = close
      },
    })
    const workspaces = vi.fn(options.workspaces)
    const withdrawn = createAppServerAdmin({
      ...options,
      workspaces,
      historyAuditView: async () => {
        throw new Error('withdrawn audit authority')
      },
    })
    const search = { query: 'needle', title: '', workspace: '' }
    await expect(withdrawn.history(search)).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    expect(workspaces).not.toHaveBeenCalled()
    historyPaths.mockResolvedValueOnce([])
    expect((await paged.history(search)).items).toEqual([])
    const unavailable = new Error('directory unavailable')
    historyPaths.mockRejectedValueOnce(unavailable)
    await expect(paged.history(search)).rejects.toBe(unavailable)
    for (const query of ['needle', '']) {
      const q = { query, title: '', workspace: '', limit: 1 }
      const first = await admin.history(q)
      expect(await paged.history(q)).toEqual(first)
      expect(first.items).toHaveLength(1)
      assert(first.next)
      const more = { ...q, cursor: first.next }
      const next = await admin.history(more)
      expect(await paged.history(more)).toEqual(next)
      expect(next.next).toBeUndefined()
      expect([...first.items, ...next.items].map((x) => x.sessionId).sort()).toEqual(['last', 'many'])
      expect(JSON.stringify([first, next])).not.toContain(hidden)
      available = hidden
      await expect(paged.history(more)).rejects.toMatchObject({
        data: { code: 'INVALID_PARAMS', reason: 'STALE_CURSOR' },
      })
      expect((await paged.history(q)).items.map((item) => item.sessionId)).toEqual(['hidden'])
      available = workspace
      expect(searchHistoryDirectory(dataDir, q, { workspaces: [] }).items).toEqual([])
      const both = searchHistoryDirectory(dataDir, q, { workspaces: [hidden, workspace] })
      assert(both.next)
      expect(
        searchHistoryDirectory(
          dataDir,
          { ...q, cursor: both.next },
          { workspaces: [workspace, hidden, workspace] },
        ).items,
      ).toHaveLength(1)
      expect(() => searchHistoryDirectory(dataDir, more, { workspaces: [hidden] })).toThrow()
    }
    const q = { query: '', title: '', workspace: '', limit: 1 }
    closeReader?.()
    await expect(paged.history(q)).rejects.toMatchObject({
      data: { code: 'INVALID_PARAMS', reason: 'INDEX' },
    })
    const before = searchHistoryDirectory(dataDir, q)
    const cursor = before.next
    assert(cursor)
    rmSync(HistoryIndex.v2Path(dataDir))
    expect(() => searchHistoryDirectory(dataDir, { ...q, cursor })).toThrow(
      expect.objectContaining({ code: 'STALE_CURSOR' }),
    )
    side.exec('CREATE TABLE session_principal_ownership(session_id PRIMARY KEY,principal_id)')
    side.exec("INSERT INTO session_principal_ownership SELECT session_key,'owner-a' FROM session_workspaces")
    using writer = new DatabaseSync(HistoryIndex.v2Path(dataDir))
    const principals = HistoryIndex.prototype.principals
    const inject = vi.spyOn(HistoryIndex.prototype, 'principals').mockImplementationOnce(function (
      this: HistoryIndex,
    ) {
      const result = principals.call(this)
      writer.exec("UPDATE sessions SET principal='owner-b' WHERE session_id='last'")
      side.exec("UPDATE session_principal_ownership SET principal_id='owner-b' WHERE session_id='last'")
      return result
    })
    try {
      expect(searchHistoryDirectory(dataDir, { ...q, limit: 50 }).items).toHaveLength(3)
      await expect(admin.history(q)).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
      await expect(admin.history(q)).rejects.not.toMatchObject({ data: { reason: 'MULTIPLE_OWNERS' } })
    } finally {
      inject.mockRestore()
    }
    expect(existsSync(HistoryIndex.v2Path(dataDir))).toBe(true)
    expect(existsSync(join(dataDir, 'history-index.db'))).toBe(false)
  } finally {
    closeReader?.()
    rmSync(home, { recursive: true, force: true })
  }
}, 15_000)
