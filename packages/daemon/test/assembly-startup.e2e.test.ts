import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createResourceControlStore,
  RESOURCE_ALL_PERMISSIONS,
  resourceControlDirectory,
} from '@agnes/daemon-admin/resources/index'
import { createMcpOAuthStore, DEFAULT_COMPUTER_USE, initializeHome, type ResolvedProfile } from '@agnes/host'
import type { PackageManager } from '@agnes/package-manager'
import type { McpServerDefinitionInput } from '@agnes/protocol'
import * as resourceAdapters from '@agnes/resource-control-daemon'
import { afterEach, expect, it, vi } from 'vitest'
import { sqliteTables } from '../../daemon-foundation/test/sqlite-tables.js'
import * as clients from '../src/supervisor/assembly-client-listener.js'
import * as modules from '../src/supervisor/assembly-client-modules.js'
import * as runtime from '../src/supervisor/assembly-runtime.js'
import * as stores from '../src/supervisor/assembly-stores.js'
import * as listener from '../src/supervisor/assembly-worker-listener.js'
import * as workers from '../src/supervisor/assembly-workers.js'
import { DEFAULT_LIMITS } from '../src/supervisor/config.js'
import { readDaemonDiscovery } from '../src/supervisor/discovery.js'
import * as lifecycle from '../src/supervisor/lifecycle.js'
import { acquireOwnerLock } from '../src/supervisor/owner-lock.js'
import { canonicalPath, resolveDaemonScope } from '../src/supervisor/scope.js'
import { listenUnix } from '../src/supervisor/socket.js'
import { daemonSocketPaths } from '../src/supervisor/socket-paths.js'
import { runAgnesd, startSupervisor } from '../src/supervisor/supervisor.js'
import { WorkerLink } from '../src/supervisor/worker-link.js'
import { WorkerPool } from '../src/supervisor/worker-pool.js'
import { configureSourceWorkerProfile, SOURCE_WORKER_STARTUP_MS } from './source-transpile-cache.js'

const directories = new Set<string>()
const tableStores = new Set<ReturnType<typeof sqliteTables>>()
afterEach(async () => {
  vi.restoreAllMocks()
  for (const tables of tableStores) await tables.close()
  tableStores.clear()
  for (const dir of directories) rmSync(dir, { recursive: true, force: true })
  directories.clear()
})
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'agh-assembly-'))
  directories.add(home)
  const paths = daemonSocketPaths({ dataDir: home, ipc: process.platform === 'win32' ? 'pipe' : 'unix' })
  if (process.platform !== 'win32') directories.add(dirname(paths.socketPath))
  const profile = {
    name: 'local-dev',
    dataDir: home,
    hash: 'assembly-fixture',
    seams: { principals: { provider: 'local' } },
    approvals: { mode: 'manual' },
    adapters: { secrets: { kind: 'env' } },
    packages: [],
    computerUse: DEFAULT_COMPUTER_USE,
    presets: { default: 'standard', allowed: ['standard'] },
  } as unknown as ResolvedProfile
  const processIdentity = async (pid: number) =>
    pid === process.pid
      ? { state: 'alive' as const, startId: 'assembly-fixture' }
      : { state: 'dead' as const }
  const jobTables = sqliteTables()
  tableStores.add(jobTables)
  const options = {
    jobTables,
    config: {
      dataDir: home,
      profileName: profile.name,
      ...paths,
      limits: { ...DEFAULT_LIMITS, workerStartupMs: 20_000 },
    },
    profile,
    profileDir: join(home, 'profiles', profile.name),
    profileFile: join(home, 'profile.json'),
    processIdentity,
    workerExecArgv: ['--import', 'tsx'],
    workerEntry: fileURLToPath(new URL('./fake-worker-entry.ts', import.meta.url)),
  }
  const released = async () => {
    const lock = await acquireOwnerLock(home, { socketPath: paths.socketPath, processIdentity })
    try {
      for (const path of [paths.socketPath, paths.workersSocketPath]) {
        const server = await listenUnix(path, () => undefined)
        await server.close()
      }
    } finally {
      await lock.release()
    }
  }
  return { home, options, released }
}

it.each([
  'owner',
  'stores',
  'pool',
  'worker-listen',
  'runtime',
  'modules',
  'boot-end',
  'client-listen',
] as const)(
  'releases sockets, workers, intervals and lock after abort at %s',
  async (phase) => {
    const f = fixture()
    const fault = new Error(`abort ${phase}`)
    let pool: WorkerPool | undefined
    const openWorkers = workers.openWorkers
    vi.spyOn(workers, 'openWorkers').mockImplementation(async (...args) => {
      const ready = await openWorkers(...args)
      pool = ready.pool
      if (phase === 'pool') throw fault
      return ready
    })
    const openStores = stores.openStores
    const listenWorkers = listener.listenWorkers
    const initializeRuntime = runtime.initializeRuntime
    const rebuildClientModules = modules.rebuildClientModules
    const listenClients = clients.listenClients
    const after =
      <A extends unknown[], R>(original: (...args: A) => Promise<R>) =>
      async (...args: A) => {
        await original(...args)
        throw fault
      }
    if (phase === 'owner') vi.spyOn(stores, 'openStores').mockRejectedValue(fault)
    if (phase === 'stores') vi.spyOn(stores, 'openStores').mockImplementation(after(openStores))
    if (phase === 'worker-listen')
      vi.spyOn(listener, 'listenWorkers').mockImplementation(after(listenWorkers))
    if (phase === 'runtime')
      vi.spyOn(runtime, 'initializeRuntime').mockImplementation(after(initializeRuntime))
    if (phase === 'modules')
      vi.spyOn(modules, 'rebuildClientModules').mockImplementation(after(rebuildClientModules))
    if (phase === 'client-listen') vi.spyOn(clients, 'listenClients').mockImplementation(after(listenClients))
    const active = new Set<ReturnType<typeof setInterval>>()
    const interval = globalThis.setInterval
    const clear = globalThis.clearInterval
    vi.spyOn(globalThis, 'setInterval').mockImplementation((...args) => {
      const handle = interval(...args)
      active.add(handle)
      return handle
    })
    vi.spyOn(globalThis, 'clearInterval').mockImplementation((handle) => {
      active.delete(handle as ReturnType<typeof setInterval>)
      clear(handle)
    })
    const bootVerification =
      phase === 'boot-end'
        ? {
            end: async () => {
              throw fault
            },
            outside: <T>(run: () => T) => run(),
          }
        : undefined
    await expect(
      startSupervisor({
        ...f.options,
        ...(bootVerification ? { bootVerification: bootVerification as never } : {}),
      }),
    ).rejects.toBe(fault)
    expect(active.size).toBe(0)
    expect(pool?.hasActivity() ?? false).toBe(false)
    await f.released()
  },
  30_000,
)

it('cleans a worker acquired during a partially failed runtime initialization', async () => {
  const f = fixture()
  let pool: WorkerPool | undefined
  const original = workers.openWorkers
  vi.spyOn(workers, 'openWorkers').mockImplementation(async (...args) => {
    const ready = await original(...args)
    pool = ready.pool
    return ready
  })
  const fault = new Error('partial runtime initialize')
  const manager = {
    inventory: async () => {
      await pool?.acquireSharedWorker()
      throw fault
    },
  } as unknown as PackageManager
  await expect(
    startSupervisor({
      ...f.options,
      packageRuntime: {
        manager,
        profileDirectory: async () => f.options.profileDir,
        operations: {} as never,
        stateDirectory: join(f.home, 'activation'),
      },
    }),
  ).rejects.toBe(fault)
  expect(pool?.hasActivity()).toBe(false)
  await f.released()
}, 30_000)

it('closes the same owners once on normal close and after discovery failure', async () => {
  const f = fixture()
  const sup = await startSupervisor(f.options)
  await Promise.all([sup.close(), sup.close()])
  await f.released()
  const fault = new Error('discovery failed')
  const discoveryHome = await canonicalPath(join(f.home, 'discovery-home'))
  await expect(
    runAgnesd(
      { home: discoveryHome, dataDir: join(f.home, 'separate-data'), workspace: f.home },
      {
        startProduction: async (options) => {
          expect(options.packageRuntime?.clientModulesDirectory).toBe(
            join(discoveryHome, 'daemon', 'client-modules'),
          )
          return await startSupervisor(f.options)
        },
        publishDiscovery: async () => {
          throw fault
        },
      },
    ),
  ).rejects.toBe(fault)
  await f.released()
}, 30_000)

it.each(['refused', 'storage-read', 'partial-workers', 'listener', 'signal'] as const)(
  'owns desktop MCP recovery through %s during production startup',
  async (failure) => {
    const f = fixture()
    const fault = new Error('synthetic desktop recovery failure')
    const events: string[] = []
    const recovery = new AbortController()
    let stopped = false
    let pool: WorkerPool | undefined
    const install = resourceAdapters.installResourceServiceAdapters
    vi.spyOn(resourceAdapters, 'installResourceServiceAdapters').mockImplementation((options) => {
      const adapters = install(options)
      if (failure === 'storage-read')
        vi.spyOn(options.store.skills, 'recoverProfile').mockRejectedValue(fault)
      return {
        ...adapters,
        startMcpBootRecovery: async (launch) => {
          events.push('recover')
          if (failure === 'signal') {
            const rejected = expect(launch(recovery.signal)).rejects.toThrow('shut down during startup')
            await vi.waitFor(() => expect(pool?.hasLiveHostProcess('@shared')).toBe(true))
            process.emit('SIGTERM')
            await rejected
          }
          if (failure === 'storage-read') return adapters.startMcpBootRecovery(launch)
          if (failure !== 'listener') throw fault
        },
        stopMcpBootRecovery: () => {
          recovery.abort()
          adapters.stopMcpBootRecovery()
          stopped = true
          events.push('stop')
        },
        drainMcpBootRecovery: async () => {
          await adapters.drainMcpBootRecovery()
          expect(stopped).toBe(true)
          events.push('drain')
        },
      }
    })
    const workersOpen = workers.openWorkers
    vi.spyOn(workers, 'openWorkers').mockImplementation(async (...args) => {
      const ready = await workersOpen(...args)
      pool = ready.pool
      if (failure === 'partial-workers') throw fault
      return ready
    })
    const listen = vi.spyOn(clients, 'listenClients').mockRejectedValue(fault)
    const origin = 'http://127.0.0.1:4181'
    const args = { home: f.home, dataDir: f.home, workspace: f.home }
    const starting = runAgnesd(args, {
      workerEntry:
        failure === 'signal'
          ? fileURLToPath(new URL('./fixtures/hanging-worker.mjs', import.meta.url))
          : f.options.workerEntry,
      workerExecArgv: f.options.workerExecArgv,
      localWeb: { addr: '127.0.0.1:0', origin },
      desktopMcpBoot: true,
    })
    await expect(starting).rejects.toBe(fault)
    expect(events).toEqual(failure === 'partial-workers' ? ['stop', 'drain'] : ['recover', 'stop', 'drain'])
    expect(listen).toHaveBeenCalledTimes(failure === 'listener' ? 1 : 0)
    expect(pool?.hasActivity()).toBe(false)
    await f.released()
  },
  30_000,
)

it.each([
  'adopt',
  'expired confirmation',
  'revoked target',
  'OAuth control',
  'OAuth signed out',
  'failed update',
  'local stdio',
] as const)(
  'publishes local Web discovery with %s during the real source Worker’s first remote MCP catalog load',
  async (mode) => {
    const f = fixture()
    const profile = 'local-dev'
    const oauth = mode === 'OAuth control' || mode === 'OAuth signed out'
    const authority = {
      audience: 'admin' as const,
      principalId: 'owner',
      clientId: 'test',
      permissions: RESOURCE_ALL_PERMISSIONS,
    }
    initializeHome(f.home, profile)
    configureSourceWorkerProfile(f.home)
    const store = createResourceControlStore({
      directory: resourceControlDirectory(f.home),
      scope: { allowedProfiles: [profile] },
    })
    let release = () => {}
    const catalog = new Promise<void>((resolve) => {
      release = resolve
    })
    let listed = 0
    let oauthRequests = 0
    const mcp = createServer(async (req, res) => {
      if (oauth) {
        oauthRequests++
        if (req.headers.authorization !== 'Bearer fixture-token') return res.writeHead(401).end()
      }
      if (req.method !== 'POST') return res.writeHead(405).end()
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString())
      if (id === undefined) return res.writeHead(202).end()
      const result =
        method === 'initialize'
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'fixture', version: '1' },
            }
          : { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] }
      if (method === 'tools/list') {
        listed++
        await catalog
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
    let close: (() => Promise<void>) | undefined
    vi.spyOn(lifecycle, 'installSignals').mockImplementation((shutdown) => {
      close = shutdown
      return () => undefined
    })
    const command = WorkerLink.prototype.command
    const launches = vi.spyOn(WorkerPool.prototype, 'acquireFreshSharedWorker')
    const install = resourceAdapters.installResourceServiceAdapters
    let currentStore = store
    vi.spyOn(resourceAdapters, 'installResourceServiceAdapters').mockImplementation((input) => {
      currentStore = input.store
      return install(input)
    })
    let clockOffset = 0
    const now = performance.now.bind(performance)
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + clockOffset)
    const commands = vi.spyOn(WorkerLink.prototype, 'command').mockImplementation(async function (
      this: WorkerLink,
      method,
      ...params
    ) {
      if (mode === 'expired confirmation' && method === 'resourceMcpApply') release()
      const result = await command.call(this, method, ...params)
      if (method === 'resourceMcpConfirmBoot') {
        if (mode === 'expired confirmation') clockOffset = 10_000
        if (mode === 'revoked target') {
          await currentStore.mcp.call(
            '_agnes/v1/mcp.servers.disable',
            { profile, serverId: 'slow', commandId: 'disable-during-boot' },
            {
              audience: 'admin',
              principalId: 'owner',
              clientId: 'test',
              permissions: ['mcp.activate'],
            },
          )
          await currentStore.writeWorkerSnapshot(profile)
        }
      }
      return result
    })
    const origin = 'http://127.0.0.1:4181'
    const args = { home: f.home, dataDir: f.home, workspace: f.home }
    const status = () => store.mcp.observedStatus(profile, 'slow')
    mcp.listen(0, '127.0.0.1')
    try {
      await once(mcp, 'listening')
      const address = mcp.address()
      if (!address || typeof address === 'string') throw new Error('missing MCP fixture address')
      const endpoint = `http://127.0.0.1:${address.port}/mcp`
      const definition: McpServerDefinitionInput = {
        serverId: 'slow',
        displayName: 'Slow',
        transport: { kind: 'http', url: endpoint },
        secretBinding: { kind: oauth ? 'oauth' : 'none' },
      }
      await store.seedLegacyPreset(profile, [
        ...(mode === 'local stdio'
          ? [
              {
                serverId: 'local-bin',
                displayName: 'Local',
                transport: { kind: 'stdio' as const, executable: 'fixture-mcp-not-installed', args: [] },
                secretBinding: { kind: 'none' as const },
              },
            ]
          : []),
        definition,
      ])
      const managed = (await store.mcp.workerManaged(profile)).find(
        ({ definition }) => definition.serverId === 'slow',
      )
      if (!managed) throw new Error('missing seeded MCP server')
      const server = { profile, serverId: 'slow' }
      const receipt = (operationId: string) =>
        currentStore.mcp.call('_agnes/v1/resources.operation.get', { profile, operationId }, authority)
      const tools = () => currentStore.mcp.call('_agnes/v1/mcp.servers.tools.list', server, authority)
      const authStatus = () => currentStore.mcp.call('_agnes/v1/mcp.servers.oauth.status', server, authority)
      if (mode === 'OAuth signed out') {
        // Persist the successful sign-out a preceding daemon would have recorded. The restart,
        // installation confirmation and subsequent reconnect use the real Worker.
        store.mcp.setAdapter({
          signOut: async ({ serverId }) => ({
            status: {
              serverId,
              connectionState: 'unavailable',
              observedRevision: null,
              catalogRevision: null,
              toolCount: 0,
              observedAt: new Date().toISOString(),
              lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT', message: 'Sign in required' },
            },
          }),
          reconcile: async () => {
            throw new Error('unexpected fixture reconcile')
          },
          reconnect: async () => {
            throw new Error('unexpected fixture reconnect')
          },
          test: async () => {
            throw new Error('unexpected fixture test')
          },
          tools: async () => {
            throw new Error('unexpected fixture tools')
          },
        })
        const logout = (await store.mcp.call(
          '_agnes/v1/mcp.servers.oauth.signOut',
          {
            ...server,
            commandId: 'sign-out',
          },
          authority,
        )) as { operationId: string }
        await store.mcp.driveOperation(profile, logout.operationId)
        expect(await receipt(logout.operationId)).toMatchObject({ state: 'succeeded' })
      }
      try {
        await runAgnesd(args, {
          workerEntry: fileURLToPath(new URL('../src/worker/main.ts', import.meta.url)),
          workerExecArgv: f.options.workerExecArgv,
          localWeb: { addr: '127.0.0.1:0', origin },
          desktopMcpBoot: true,
        })
      } catch (error) {
        if (error instanceof Error) throw error
        throw new Error(`source daemon startup rejected: ${JSON.stringify(error)}`, { cause: error })
      }
      const scope = await resolveDaemonScope(args)
      const discovery = await readDaemonDiscovery(scope)
      expect(discovery?.web?.origin).toBe(origin)
      expect(discovery).not.toHaveProperty('desktopMcpBoot')
      const methods = commands.mock.calls.map(([method]) => method)
      const launched = await launches.mock.results[0]?.value
      const hello = await launched?.hello
      expect(
        methods.filter((method) => method === 'resourceMcpConfirmBoot'),
        JSON.stringify({
          methods,
          launched: !!launched,
          registered: !!hello?.mcpBootRegistration,
          catalogRequests: listed,
          status: (await status())?.connectionState,
        }),
      ).toHaveLength(1)
      if (oauth) {
        expect(oauthRequests).toBe(0)
        expect(await status()).toMatchObject({
          connectionState: 'unavailable',
          lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT' },
        })
        expect(await authStatus()).toMatchObject({
          authorizationStatus: mode === 'OAuth signed out' ? 'pending' : 'needs-reconnect',
        })
        await expect(tools()).rejects.toMatchObject({ data: { code: 'MCP_CATALOG_UNAVAILABLE' } })
        if (mode === 'OAuth signed out') {
          release()
          const credentials = createMcpOAuthStore({ root: f.home })
          await credentials.update(server.serverId, async () => ({
            value: undefined,
            next: {
              epoch: 1,
              client: { clientId: 'fixture', redirectUri: 'http://localhost:1/callback' },
              server: {
                endpoint,
                authorizationServer: new URL('/', endpoint).href,
                tokenEndpoint: new URL('/token', endpoint).href,
                resource: endpoint,
              },
              tokens: { accessToken: 'fixture-token', expiresAt: Date.now() + 3_600_000, scope: [] },
              requiredScope: [],
            },
          }))
          await currentStore.call(
            '_agnes/v1/mcp.servers.oauth.status.set',
            { ...server, status: 'authorized' },
            authority,
          )
          const operation = (await currentStore.call(
            '_agnes/v1/mcp.servers.reconnect',
            {
              ...server,
              commandId: 'after-sign-in',
              expectedRevision: managed.revision,
              clientId: 'test',
            },
            authority,
          )) as { operationId: string }
          await vi.waitFor(
            async () => expect(await receipt(operation.operationId)).toMatchObject({ state: 'succeeded' }),
            { timeout: 30_000 },
          )
          expect(await authStatus()).toMatchObject({ authorizationStatus: 'authorized' })
          expect(await tools()).toMatchObject({ items: [expect.objectContaining({ name: 'ping' })] })
          // The signed-out connection keeps retrying by itself. It can read the catalog with the new
          // sign-in just before the reconnect replaces it, so one earlier read is as valid as none.
          expect([1, 2]).toContain(listed)
        }
        return
      }
      if (mode === 'expired confirmation') {
        expect(methods.filter((method) => method === 'resourceMcpApply')).toHaveLength(1)
        expect(await status()).toMatchObject({ connectionState: 'ready' })
      } else {
        expect(methods).not.toContain('resourceMcpApply')
        if (mode !== 'revoked target') {
          expect(await status()).toMatchObject({ connectionState: 'connecting' })
          release()
          await vi.waitFor(async () => expect(await status()).toMatchObject({ connectionState: 'ready' }), {
            timeout: 30_000,
          })
        } else {
          expect(await store.mcp.workerManaged(profile)).toMatchObject([{ desired: 'disabled' }])
          expect(await status()).not.toMatchObject({ connectionState: 'ready' })
        }
      }
      if (mode === 'failed update') {
        const before = await tools()
        const operation = (await currentStore.call(
          '_agnes/v1/mcp.servers.update',
          {
            ...server,
            commandId: 'require-oauth',
            expectedRevision: managed.revision,
            clientId: 'test',
            definition: { ...definition, secretBinding: { kind: 'oauth' } },
          },
          authority,
        )) as { operationId: string }
        await vi.waitFor(
          async () =>
            expect(await receipt(operation.operationId)).toMatchObject({
              state: 'failed',
              lastSafeError: { code: 'MCP_OAUTH_NEEDS_RECONNECT' },
            }),
          { timeout: 30_000 },
        )
        expect(await status()).toMatchObject({ connectionState: 'ready', observedRevision: managed.revision })
        await expect(tools()).resolves.toEqual(before)
      } else expect(listed).toBe(1)
    } finally {
      clock.mockRestore()
      release()
      await close?.()
      mcp.closeAllConnections()
      await new Promise<void>((resolve) => mcp.close(() => resolve()))
    }
    await f.released()
  },
  SOURCE_WORKER_STARTUP_MS + 20_000,
)
