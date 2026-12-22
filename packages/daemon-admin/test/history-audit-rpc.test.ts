import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { assert, expect, it } from 'vitest'
import { createAppServerAdmin } from '../src/app-server.js'
import { localPackageAdminAuthority } from '../src/packages/index.js'

it('binds a separate audit grant to the authenticated connection and checks it at delivery', async () => {
  const rpc = createRequire(new URL('../../daemon-rpc/package.json', import.meta.url))
  const { registerAppServerAdmin } = await import(rpc.resolve('@agnes/daemon-rpc/local/methods/admin'))
  const home = mkdtempSync(join(tmpdir(), 'agh-audit-rpc-')),
    dataDir = join(home, 'data')
  mkdirSync(dataDir)
  const workspace = join(home, 'workspace')
  let granted = true,
    withdrawAtDelivery = false,
    auditOpen = false
  let closeReader: (() => void) | undefined
  const service = createAppServerAdmin({
    home,
    dataDir,
    profileDir: home,
    resolveProfile: async () => {
      throw Error('unused')
    },
    workspaces: async () => ({ items: [{ path: workspace, available: true }] }),
    ownHistoryReader: (close) => {
      closeReader = close
    },
    historyAuditView: async (caller) => {
      if (caller.conn.principalId === 'local') return undefined
      if (caller.conn.principalId !== 'auditor' || !granted) throw Error('no audit grant')
      auditOpen = true
      return {
        close() {
          auditOpen = false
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
        current: () => granted && !caller.signal.aborted,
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
    const handle = await service.bindHistoryAudit({
      conn: local.conn,
      clock: Date.now,
      signal: new AbortController().signal,
    })
    expect((await service.history(params, handle)).items).toEqual([])
    await expect(service.history(params, handle)).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    expect(await call(auditor)).toMatchObject({ result: { items: [{ sessionId: 's' }] } })
    expect(auditOpen).toBe(false)
    expect(await call(local)).toMatchObject({ result: { items: [] } })
    expect(await call(ordinary)).toHaveProperty('error.data.code', 'CAPABILITY_DENIED')
    expect(await call(ordinary, { principal: 'auditor' })).toHaveProperty('error')
    withdrawAtDelivery = true
    expect(await call(auditor)).toHaveProperty('error.data.code', 'CAPABILITY_DENIED')
    expect(auditOpen).toBe(false)
    closeReader?.()
    expect(await call(local)).toHaveProperty('error.data.reason', 'INDEX')
  } finally {
    closeReader?.()
    await Promise.all(endpoints.map((ep) => ep.close()))
    rmSync(home, { recursive: true, force: true })
  }
})
