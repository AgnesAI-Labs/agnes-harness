import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CallContext } from '@agnes/daemon-foundation/local/endpoint'
import { MemorySessionWorkspaces } from '@agnes/daemon-foundation/storage/lister'
import { SessionPrincipalOwnershipIndex } from '@agnes/daemon-foundation/storage/session-ownership'
import {
  MemoryWorkspaceStore,
  type WorkspaceBindingEnvelope,
  WorkspaceBindingIndex,
  WorkspaceCatalog,
} from '@agnes/daemon-foundation/storage/workspaces'
import { createSessionInternal, type LocalContext } from '@agnes/daemon-rpc/local/methods/acp'
import { createSqliteStorage, resolveWorkspaceDirectory } from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import { HostedSessions, SharedSessionChannel } from '@agnes/worker-runtime'
import { expect, it } from 'vitest'
import { activateForkBeforeStart } from '../src/supervisor/registry-facade.js'
import { adaptHostTables } from '../src/supervisor/storage-adapters.js'

const principal = 'local'
const pins = {
  results: 'typed',
  assembly: 'layered',
  refs: 'scoped-v1',
  summary: 'structured-sync',
} as const

/** session/new as the daemon serves it: admission in daemon-rpc, the session opened in a shared worker. */
async function daemonFixture(openFails?: () => Error | undefined) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agh-cp-new-')))
  const storage = createSqliteStorage({ file: join(root, 'sessions.db') })
  const tables = adaptHostTables(storage.tables('@agnes/daemon'))
  const owners = new SessionPrincipalOwnershipIndex(tables.table('session_principal_ownership'))
  const workspaces = new WorkspaceCatalog(
    new MemoryWorkspaceStore(),
    new MemorySessionWorkspaces(),
    resolveWorkspaceDirectory,
    () => Date.now(),
    new WorkspaceBindingIndex(tables.table('workspace_bindings')),
  )
  await workspaces.add(root)
  const { host } = await createTestHost({
    dataDir: root,
    allowed: ['standard', 'structured'],
    presets: { structured: { name: 'structured', extends: 'standard', contextPipeline: pins } },
    profileInputs: { user: { name: 'local-dev', dataDir: root } },
    disableSessionTitle: true,
  })
  const worker = new HostedSessions({
    host,
    workerGeneration: 1,
    workspaceRoot: root,
    send: () => undefined,
    channel: new SharedSessionChannel(() => undefined),
  })
  const opened = new Set<string>()
  let requests = 0
  const cx = {
    auth: { config: { transport: 'unix' } },
    host,
    workspaces,
    sessionOwnership: owners,
    hasSessionLedger: async (id: string) => (await storage.scan(id, { limit: 1 })).length > 0,
    registry: {
      get: (id: string) => (opened.has(id) ? { key: id } : undefined),
      async open(o: { key: string; binding: WorkspaceBindingEnvelope; preset?: string }) {
        const failure = openFails?.()
        if (failure) throw failure
        await worker.open({
          kind: 'session.open',
          requestId: `open-${++requests}`,
          sessionKey: o.key,
          params: { binding: o.binding, ...(o.preset ? { preset: o.preset } : {}) },
        })
        opened.add(o.key)
        return { key: o.key }
      },
    },
  } as unknown as LocalContext
  const call = {
    conn: { principalId: principal },
    signal: new AbortController().signal,
  } as unknown as CallContext
  const create = (sessionKey: string, preset?: string) =>
    createSessionInternal(
      cx,
      {
        cwd: root,
        mcpServers: [],
        _meta: { 'ai.agnes.harness': { sessionKey, ...(preset ? { preset } : {}) } },
      },
      call,
    )
  return {
    owners,
    workspaces,
    worker,
    root,
    create,
    session: (id: string) => host.kernel.get(id),
    async close() {
      await worker.closeAll()
      await host.close()
      await storage.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

it('opens a session/new whose preset pins the structured pipeline and records the pins', async () => {
  const f = await daemonFixture()
  try {
    expect(await f.create('structured-new', 'structured')).toEqual({ sessionId: 'structured-new' })
    expect(f.session('structured-new')?.d.log.contextIdentity?.metadata.contextPipeline).toEqual(pins)
    expect(f.owners.resolve('structured-new')).toEqual({ active: true, principalId: principal })
  } finally {
    await f.close()
  }
})

it('keeps a legacy-pinned session/new on the legacy ledger', async () => {
  const f = await daemonFixture()
  try {
    expect(await f.create('legacy-new', 'standard')).toEqual({ sessionId: 'legacy-new' })
    expect(f.session('legacy-new')?.d.log.contextIdentity).toBeUndefined()
    expect(f.owners.resolve('legacy-new')).toEqual({ active: true, principalId: principal })
  } finally {
    await f.close()
  }
})

it('leaves a structured session/new whose open fails pending, so a retry can finish it', async () => {
  let fail = true
  const f = await daemonFixture(() => (fail ? new Error('open failed') : undefined))
  try {
    await expect(f.create('retried-new', 'structured')).rejects.toThrow('open failed')
    expect(f.owners.resolve('retried-new')).toBeUndefined()
    expect(f.owners.ownsNewReservation('retried-new', principal)).toBe(true)
    fail = false
    expect(await f.create('retried-new', 'structured')).toEqual({ sessionId: 'retried-new' })
    expect(f.session('retried-new')?.d.log.contextIdentity?.metadata.contextPipeline).toEqual(pins)
    expect(f.owners.resolve('retried-new')).toEqual({ active: true, principalId: principal })
  } finally {
    await f.close()
  }
})

it.each([false, true])(
  'starts a structured fork child in the parent worker only once its owner is active (activated=%s)',
  async (activate) => {
    const f = await daemonFixture()
    try {
      await f.create('parent', 'structured')
      const at = f.session('parent')!.lastSeq
      expect(f.owners.inherit('parent', 'child', principal, at)).toBe(true)
      const undo = activate ? activateForkBeforeStart(f.owners, 'parent', 'child', principal, at) : undefined
      const fork = f.worker.dispatch({
        kind: 'command',
        requestId: 'fork-1',
        sessionKey: 'parent',
        method: 'fork',
        params: { at, childKey: 'child', binding: await f.workspaces.authorizeAndBind('child', f.root) },
      })
      if (!activate) {
        await expect(fork).rejects.toThrow('history authority unavailable')
        return
      }
      expect(await fork).toMatchObject({ sessionId: 'child', parent: { key: 'parent', boundarySeq: at } })
      expect(f.session('child')?.d.log.contextIdentity?.metadata.contextPipeline).toEqual(pins)
      // A fork that fails after this point leaves the child reserved and unreachable, as before.
      undo!()
      expect(f.owners.resolve('child')).toBeUndefined()
      expect(f.owners.activateFork('parent', 'child', principal, at)).toBe(true)
    } finally {
      await f.close()
    }
  },
)
