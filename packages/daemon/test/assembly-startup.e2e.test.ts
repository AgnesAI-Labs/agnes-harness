import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createResourceControlStore, resourceControlDirectory } from '@agnes/daemon-admin/resources/index'
import { DEFAULT_COMPUTER_USE, initializeHome, type ResolvedProfile } from '@agnes/host'
import type { PackageManager } from '@agnes/package-manager'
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

it.each(['adopt', 'expired confirmation', 'revoked target'] as const)(
  'publishes local Web discovery with %s during the real source Worker’s first remote MCP catalog load',
  async (mode) => {
    const f = fixture()
    const profile = 'local-dev'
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
    const mcp = createServer(async (req, res) => {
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
      await store.seedLegacyPreset(profile, [
        {
          serverId: 'slow',
          displayName: 'Slow',
          transport: { kind: 'http', url: `http://127.0.0.1:${address.port}/mcp` },
          secretBinding: { kind: 'none' },
        },
      ])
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
      if (mode === 'expired confirmation') {
        expect(methods.filter((method) => method === 'resourceMcpApply')).toHaveLength(1)
        expect(await status()).toMatchObject({ connectionState: 'ready' })
      } else {
        expect(methods).not.toContain('resourceMcpApply')
        if (mode === 'adopt') {
          expect(await status()).toMatchObject({ connectionState: 'connecting' })
          release()
          await vi.waitFor(async () => expect(await status()).toMatchObject({ connectionState: 'ready' }))
        } else {
          expect(await store.mcp.workerManaged(profile)).toMatchObject([{ desired: 'disabled' }])
          expect(await status()).not.toMatchObject({ connectionState: 'ready' })
        }
      }
      expect(listed).toBe(1)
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
