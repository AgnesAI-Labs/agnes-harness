import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { assert, expect, it, vi } from 'vitest'
import { createAppServerAdmin } from '../src/app-server.js'
import { localPackageAdminAuthority } from '../src/packages/index.js'

it('binds a separate audit grant to the authenticated connection and checks it at delivery', async () => {
  const rpc = createRequire(new URL('../../daemon-rpc/package.json', import.meta.url))
  const { registerAppServerAdmin } = await import(rpc.resolve('@agnes/daemon-rpc/local/methods/admin'))
  const home = mkdtempSync(join(tmpdir(), 'agh-audit-rpc-')),
    dataDir = join(home, 'data')
  mkdirSync(dataDir)
  const workspace = join(home, 'workspace')
  const historyPaths = vi
    .fn<(signal?: AbortSignal) => Promise<readonly string[]>>()
    .mockResolvedValue([workspace])
  let granted = true,
    withdrawAtDelivery = false,
    openViews = 0
  const current = vi.fn(() => granted)
  let closeReader: (() => void) | undefined
  const service = createAppServerAdmin({
    home,
    dataDir,
    profileDir: home,
    resolveProfile: async () => {
      throw Error('unused')
    },
    workspaces: async () => {
      throw Error('unexpected workspace listing')
    },
    historyPaths,
    ownHistoryReader: (close) => {
      closeReader = close
    },
    historyAuditView: async (caller) => {
      if (caller.conn.principalId === 'local') return undefined
      if (caller.conn.principalId !== 'auditor' || !granted) throw Error('no audit grant')
      openViews++
      return {
        close() {
          openViews--
        },
        session: 's',
        incarnation: 'start',
        lane: 'main',
        cut: 2,
        digest: 'd',
        workspace,
        authEpoch: 'e',
        principal: caller.conn.principalId,
        purpose: 'audit',
        authorize: () => granted,
        async projectAuthorized(project) {
          const base = { ts: 't', origin: 'system', trust: 'trusted' }
          return new Map([
            [1, project({ ...base, type: 'session/start', data: { key: 's' } })],
            [2, project({ ...base, type: 'user/message', data: { text: 'auditneedle' } })],
          ])
        },
        authorizeEvent: () => granted,
        current: () => current() && !caller.signal.aborted,
        verifyDelivery: async () => {
          if (withdrawAtDelivery) granted = false
          return granted
        },
      }
    },
  })
  const endpoints = ['auditor', 'ordinary', 'local'].map((principalId) => {
    const ep = new LocalEndpoint({ clock: Date.now, principalId })
    ep.conn.initialized = true
    ep.conn.authKind = 'local'
    ep.conn.credentialKind = 'local'
    registerAppServerAdmin(ep, service, localPackageAdminAuthority(['packages.read']))
    return ep
  })
  try {
    using db = new DatabaseSync(join(dataDir, 'sessions.db'))
    db.exec(`CREATE TABLE sessions(session_key,parent_key,boundary_seq,format_version,created_at);
      CREATE TABLE events(session_key,seq,id,lane,integrity_digest,ts,type,origin,trust,source_event_seqs,data);
      INSERT INTO sessions VALUES('s',NULL,NULL,2,'t')`)
    const add = db.prepare("INSERT INTO events VALUES('s',?,?,?,'d','t',?,'system','trusted',NULL,?)")
    add.run(1, 'start', Buffer.from('main'), 'session/start', '{"key":"s"}')
    add.run(2, 'message', Buffer.from('main'), 'user/message', '{"text":"auditneedle"}')
    let id = 0
    const params = { query: 'auditneedle', title: '', workspace: '' }
    const [auditor, ordinary, local] = endpoints
    assert(auditor && ordinary && local)
    const call = (endpoint: LocalEndpoint, extra = {}) =>
      endpoint.handle({
        jsonrpc: '2.0',
        id: ++id,
        method: '_agnes/v1/admin.history.search',
        params: { ...params, ...extra },
      })
    const bind = (endpoint: LocalEndpoint, signal = new AbortController().signal) =>
      service.bindHistoryAudit({ conn: endpoint.conn, clock: Date.now, signal })
    const denied = { data: { code: 'CAPABILITY_DENIED' } }
    const controller = new AbortController()
    const handle = await bind(local, controller.signal)
    expect((await service.history(params, handle)).items).toEqual([])
    expect(historyPaths).toHaveBeenCalledWith(controller.signal)
    historyPaths.mockClear()
    current
      .mockImplementationOnce(() => {
        throw Error('audit lookup failed')
      })
      .mockReturnValueOnce(false)
    await expect.soft(bind(auditor)).rejects.toMatchObject(denied)
    expect(openViews).toBe(0)
    await expect(bind(auditor)).rejects.toMatchObject(denied)
    expect(openViews).toBe(0)
    expect(historyPaths).not.toHaveBeenCalled()
    const revoked = await bind(auditor)
    expect(openViews).toBe(1)
    granted = false
    await expect(service.history(params, revoked)).rejects.toMatchObject(denied)
    expect(openViews).toBe(0)
    granted = true
    const cancelled = await bind(local, controller.signal)
    controller.abort()
    for (const invalid of [undefined, {}, handle, revoked, cancelled])
      await expect(service.history(params, invalid)).rejects.toMatchObject(denied)
    expect(await call(ordinary)).toHaveProperty('error.data.code', 'CAPABILITY_DENIED')
    expect(await call(ordinary, { principal: 'auditor' })).toHaveProperty('error')
    expect(historyPaths).not.toHaveBeenCalled()

    const unavailable = new Error('directory unavailable')
    historyPaths.mockRejectedValueOnce(unavailable)
    const failed = await bind(auditor)
    await expect(service.history(params, failed)).rejects.toBe(unavailable)
    expect(openViews).toBe(0)
    await expect(service.history(params, failed)).rejects.toMatchObject(denied)
    historyPaths.mockResolvedValueOnce([])
    expect(await call(auditor)).toMatchObject({ result: { items: [] } })
    expect(openViews).toBe(0)
    expect(await call(auditor)).toMatchObject({ result: { items: [{ sessionId: 's' }] } })
    expect(openViews).toBe(0)
    expect(await call(local)).toMatchObject({ result: { items: [] } })

    const requestId = 'audit.search-1'
    const search = (endpoint: LocalEndpoint) =>
      endpoint.handle({
        jsonrpc: '2.0',
        id: ++id,
        method: '_agnes/v1/admin.history.searchCancelable',
        params: { requestId, input: params },
      })
    expect(await search(ordinary)).toHaveProperty('error.data.code', 'CAPABILITY_DENIED')
    historyPaths.mockImplementationOnce(async (signal) => {
      await auditor.handle({
        jsonrpc: '2.0',
        id: ++id,
        method: '_agnes/v1/admin.history.cancel',
        params: { requestId },
      })
      signal?.throwIfAborted()
      return [workspace]
    })
    expect(await search(auditor)).toHaveProperty('error.data.code', 'CAPABILITY_DENIED')
    expect(historyPaths).toHaveBeenLastCalledWith(expect.objectContaining({ aborted: true }))
    expect(openViews).toBe(0)
    historyPaths.mockRejectedValueOnce(unavailable)
    expect(await search(auditor)).toHaveProperty('error.data.code', 'SEMANTIC_REJECTED')
    expect(openViews).toBe(0)
    expect(await search(auditor)).toMatchObject({ result: { items: [{ sessionId: 's' }] } })
    expect(openViews).toBe(0)
    withdrawAtDelivery = true
    expect(await call(auditor)).toHaveProperty('error.data.code', 'CAPABILITY_DENIED')
    expect(openViews).toBe(0)

    granted = true
    withdrawAtDelivery = false
    historyPaths.mockImplementationOnce(async (signal) => {
      await auditor.close()
      signal?.throwIfAborted()
      return [workspace]
    })
    expect(await call(auditor)).toHaveProperty('error.data.code', 'CAPABILITY_DENIED')
    expect(historyPaths).toHaveBeenLastCalledWith(expect.objectContaining({ aborted: true }))
    expect(openViews).toBe(0)
    closeReader?.()
    expect(await call(local)).toHaveProperty('error.data.reason', 'INDEX')
    historyPaths.mockImplementationOnce(async () => {
      await local.close()
      return [workspace]
    })
    expect(await call(local)).toHaveProperty('error.data.code', 'CAPABILITY_DENIED')
  } finally {
    closeReader?.()
    await Promise.all(endpoints.map((ep) => ep.close()))
    rmSync(home, { recursive: true, force: true })
  }
})
