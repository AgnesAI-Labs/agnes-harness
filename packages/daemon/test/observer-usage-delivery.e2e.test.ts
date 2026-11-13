import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause, setImmediate as yieldControl } from 'node:timers/promises'
import type { ConnectionOptions } from 'node:tls'
import { fileURLToPath } from 'node:url'
import type { ResolvedProfile } from '@agnes/host'
import { validateIngestManifest } from '@agnes/observability/observer'
import type { ObserverGrant } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { workspaceBinding } from '../../daemon-foundation/test/workspace-authority.js'
import { DEFAULT_LIMITS } from '../src/supervisor/config.js'
import { createSupervisorObserver } from '../src/supervisor/observer.js'
import { RemoteSession } from '../src/supervisor/remote-session.js'
import { listenUnix } from '../src/supervisor/socket.js'
import { WorkerPool } from '../src/supervisor/worker-pool.js'
import { localSocketPath } from './local-socket-path.js'

const routing = vi.hoisted(() => ({
  port: 0,
  ca: '',
  dials: [] as ConnectionOptions[],
  onSecure: undefined as (() => void) | undefined,
}))
vi.mock('node:dns/promises', () => ({
  Resolver: class {
    async resolve4() {
      return ['93.184.216.34']
    }
    async resolve6() {
      return []
    }
    cancel() {}
  },
}))
vi.mock('node:tls', async (original) => {
  const tls = await original<typeof import('node:tls')>()
  return {
    ...tls,
    connect(options: ConnectionOptions) {
      routing.dials.push(options)
      // Owned test routing only: retain the production numeric pin, original SAN, CA and HTTP work.
      const socket = tls.connect({ ...options, host: '127.0.0.1', port: routing.port, ca: routing.ca })
      socket.once('secureConnect', () => routing.onSecure?.())
      Object.defineProperty(socket, 'remoteAddress', { get: () => '93.184.216.34' })
      return socket
    },
  }
})
type Received = { kind: 'request'; header: string; body: string; authorizationLength: number; lost?: boolean }
async function receiver(directory: string, mode = 'ack') {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(
        new URL('../../observability/test/fixtures/observer-delivery-receiver.ts', import.meta.url),
      ),
      directory,
      mode,
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  )
  let stderr = ''
  child.stderr?.on('data', (data) => {
    stderr += String(data)
  })
  const requests: Received[] = []
  const waiters: (() => void)[] = []
  child.on('message', (value) => {
    if ((value as Received).kind === 'request') {
      requests.push(value as Received)
      for (const wake of waiters.splice(0)) wake()
    }
  })
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }
  const ready = await Promise.race([
    once(child, 'message').then(([value]) => value as { port: number; runtime: string }),
    once(child, 'exit').then(() => {
      throw Error(`receiver exited: ${stderr}`)
    }),
  ])
  routing.port = ready.port
  expect(ready.runtime).toBe(process.version)
  return {
    requests,
    stop,
    async next() {
      if (!requests.length) await new Promise<void>((resolve) => waiters.push(resolve))
      return requests[0]!
    },
  }
}
async function home(root: string, current: () => ObserverGrant | undefined, permitted: () => boolean) {
  const ownerHome = join(root, 'home'),
    dataDir = join(ownerHome, 'data'),
    file = join(root, 'profile.json'),
    profile = {
      name: 'test',
      dataDir,
      cacheDir: join(ownerHome, 'cache'),
      packages: [],
      adapters: { secrets: { kind: 'env' } },
      hash: `sha256-${'0'.repeat(64)}`,
    } as unknown as ResolvedProfile
  await writeFile(file, JSON.stringify(profile))
  let runtime: ReturnType<typeof createSupervisorObserver> | undefined, remote: RemoteSession | undefined
  let stderr = ''
  const pool = new WorkerPool({
    config: {
      home: ownerHome,
      profileName: 'test',
      dataDir,
      socketPath: localSocketPath(join(root, 'c.sock')),
      workersSocketPath: localSocketPath(join(root, 'w.sock')),
      limits: { ...DEFAULT_LIMITS, workerStartupMs: 30_000 },
    },
    profile,
    profileFile: file,
    execPath: process.execPath,
    execArgv: ['--import', 'tsx'],
    workerEntry: fileURLToPath(new URL('./fixtures/observer-delivery-worker.ts', import.meta.url)),
    clock: Date.now,
    spawn: ((...args: Parameters<typeof spawn>) => {
      const child = spawn(args[0], Array.isArray(args[1]) ? args[1] : [], {
        ...args[2],
        stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'ipc'],
      })
      child.stderr?.on('data', (data) => {
        stderr += String(data)
      })
      return child
    }) as typeof spawn,
    onEvent: (_id, event) => remote?.observe(event),
    onRequest: async () => undefined,
    onObserverRequest: (id, frame, signal, origin) => runtime!.request(id, frame.params, signal, origin),
    notices: { emit() {} },
  })
  const listener = await listenUnix(localSocketPath(join(root, 'w.sock')), (socket) => pool.adopt(socket))
  const state = {
    lock: { owner: { generation: 'fixture-daemon' } },
    ownerHome,
    sessionOwnership: { resolve: () => ({ active: true }) },
    workspaceCatalog: { restoreBinding: async () => ({ canonicalRoot: root }) },
    o: {
      config: { dataDir },
      profile,
      profileDir: ownerHome,
      observerContinuityRoot: join(root, 'witness'),
      observerRequestAuthority: {
        current,
        credential: async () => ({ kind: 'local' }),
        policy: async () => ({
          revision: 0,
          telemetryDisabled: false,
          destinations: [{ channel: 'usage', destinationId: 'fixture' }],
        }),
      },
      observerUsageReceiver: {
        destination: {
          id: 'fixture',
          origin: 'https://receiver.example',
          channels: ['usage'],
          secretRef: 'synthetic',
        },
        contractVersion: 'agh-observer-ingest/1',
        generation: 'synthetic-fixture-v1',
        verify: async () => permitted(),
        current: permitted,
        resolveSecret: async () => 's'.repeat(8192),
      },
    },
  }
  runtime = createSupervisorObserver(state as never, pool, async () => remote!)
  try {
    const binding = await workspaceBinding('s', root),
      channel = await pool.acquire('s', { cwd: root, binding, resume: true })
    await channel.hello
    remote = new RemoteSession('s', 'fixture', pool.businessWorker()!.generation, channel, root)
    const signal = new AbortController().signal
    const command = (operation: Parameters<RemoteSession['observerCommand']>[0], input: unknown) =>
      runtime!.withSourceBudget('s', signal, (abort) =>
        remote!.observerCommand(operation, input, { kind: 'local' }, abort),
      )

    return {
      runtime,
      pool,
      remote,
      command,
      async turns(count: number, first = 1) {
        const actor = { id: 'owner', org: 'test', role: 'owner', deptPath: [], attrs: {} }
        const tx = Array.from({ length: count }, (_, index) => first + index).flatMap((turn) => [
          {
            type: 'turn/start',
            data: { turn, trigger: 'prompt' },
            actor,
            origin: 'system',
            trust: 'trusted',
            lane: 'main',
          },
          {
            type: 'cost/ledger',
            data: {
              purpose: 'inference',
              effectId: `synthetic-${turn}`,
              model: 'synthetic',
              creditSource: 'gateway',
              tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
              billing: { usdMicros: 1, source: 'gateway', subscription: false },
            },
            actor,
            origin: 'system',
            trust: 'trusted',
            lane: 'main',
          },
          {
            type: 'turn/end',
            data: { reason: 'completed', lastAssistantSeq: null },
            actor,
            origin: 'system',
            trust: 'trusted',
            lane: 'main',
          },
        ])
        await channel.command('append', { tx })
      },
      async close() {
        await runtime!.dispose()
        await pool.closeAll(2000)
        await pool.waitForExitRecovery()
        await listener.close()
      },
    }
  } catch (error) {
    await runtime.dispose()
    await pool.closeAll(2000)
    await listener.close()
    throw Error(`${String(error)}\n${stderr}`)
  }
}
it('recovers original canonical selection over real TLS after response loss and receiver/Worker restart, with 64 records and an 8 KiB Bearer', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-real-delivery-')))
  routing.ca = readFileSync(
    new URL('../../../tools/test-fixtures/tls/telemetry-receiver-cert.pem', import.meta.url),
    'utf8',
  )
  routing.dials = []
  let grant: ObserverGrant | undefined,
    permitted = false,
    server: Awaited<ReturnType<typeof receiver>> | undefined,
    app: Awaited<ReturnType<typeof home>> | undefined
  try {
    server = await receiver(join(root, 'receiver'), 'drop')
    app = await home(
      root,
      () => grant,
      () => permitted,
    )
    await app.command('installRules', { rulesVersion: 'v1' })
    await app.command('reconcileLocal', {})
    grant = (await app.command('activate', {
      channel: 'usage',
      destinationId: 'fixture',
      expectedPolicyRevision: 0,
    })) as ObserverGrant
    await app.turns(64)
    await app.runtime.reconcile()
    await app.runtime.delivery.drain('s')
    permitted = true
    expect(await app.remote.scan({ type: 'x/observer/prepared', limit: 64 })).toHaveLength(0)
    const draining = app.runtime.delivery.drain('s')
    const first = await Promise.race([
      server.next(),
      draining.then(() => {
        throw Error(`delivery stopped: ${app!.runtime.delivery.status('s')}`)
      }),
    ])
    app.runtime.delivery.fence('s')
    await draining
    expect(first.lost).toBe(true)
    expect(first.authorizationLength).toBe(8192 + 'Bearer '.length)
    expect(validateIngestManifest(Buffer.from(first.header, 'base64url'))).toMatchObject({
      channel: 'usage',
      records: expect.any(Array),
    })
    expect(
      (validateIngestManifest(Buffer.from(first.header, 'base64url')) as { records: unknown[] }).records,
    ).toHaveLength(64)
    expect(await app.remote.scan({ type: 'x/observer/receipt', limit: 64 })).toHaveLength(0)
    await app.close()
    app = undefined
    await server.stop()
    server = await receiver(join(root, 'receiver'))
    permitted = false
    app = await home(
      root,
      () => grant,
      () => permitted,
    )
    await app.turns(1, 65)
    await app.runtime.reconcile()
    await app.runtime.delivery.drain('s')
    permitted = true
    await app.runtime.delivery.drain('s')
    expect(server.requests).toHaveLength(2)
    expect(server.requests[0]!.header).toBe(first.header)
    expect(server.requests[0]!.body).toBe(first.body)
    expect(await app.remote.scan({ type: 'x/observer/receipt', limit: 64 })).toHaveLength(2)
    expect(app.runtime.delivery.status('s')).toBe('idle')
    expect(
      routing.dials.every(
        (dial) =>
          dial.host === '93.184.216.34' &&
          dial.servername === 'receiver.example' &&
          dial.rejectUnauthorized === true,
      ),
    ).toBe(true)
    await app.runtime.delivery.drain('s')
    expect(server.requests).toHaveLength(2)
  } finally {
    await app?.close()
    await server?.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)

it('keeps partial successors original, refuses late TLS revocation, and accepts only after receipt witness recovery', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-receipt-fence-')))
  routing.ca = readFileSync(
    new URL('../../../tools/test-fixtures/tls/telemetry-receiver-cert.pem', import.meta.url),
    'utf8',
  )
  let grant: ObserverGrant | undefined,
    permitted = false,
    server: Awaited<ReturnType<typeof receiver>> | undefined,
    app: Awaited<ReturnType<typeof home>> | undefined
  const signal = new AbortController().signal
  try {
    server = await receiver(join(root, 'receiver'), 'partial')
    app = await home(
      root,
      () => grant,
      () => permitted,
    )
    await app.command('installRules', { rulesVersion: 'v1' })
    await app.command('reconcileLocal', {})
    grant = (await app.command('activate', {
      channel: 'usage',
      destinationId: 'fixture',
      expectedPolicyRevision: 0,
    })) as ObserverGrant
    await app.turns(2)
    await app.runtime.reconcile()
    await app.runtime.delivery.drain('s')
    permitted = true
    await app.runtime.delivery.drain('s')
    expect(server.requests).toHaveLength(2)
    const manifests = server.requests.map((request) =>
      validateIngestManifest(Buffer.from(request.header, 'base64url')),
    )
    expect(manifests[0]?.firstPreparedAt).toBe(manifests[1]?.firstPreparedAt)
    expect(manifests[0]?.channel === 'usage' && manifests[0].records).toHaveLength(2)
    expect(manifests[1]?.channel === 'usage' && manifests[1].records).toHaveLength(1)
    const original = (await app.remote.scan({ type: 'x/observer/prepared', order: 'asc', limit: 1 }))[0]!.data
    await expect(app.command('prepare', original)).rejects.toBeDefined()
    const originalReceipt = (await app.remote.scan({ type: 'x/observer/receipt', order: 'asc', limit: 1 }))[0]
      ?.data
    await expect(app.command('acknowledge', originalReceipt)).rejects.toBeDefined()
    permitted = false
    await app.turns(1, 3)
    await app.runtime.reconcile()
    await app.runtime.delivery.drain('s')
    permitted = true
    routing.onSecure = () => {
      permitted = false
    }
    await app.runtime.delivery.drain('s')
    expect(server.requests).toHaveLength(2)
    expect(app.runtime.delivery.status('s')).toBe('observerRequestFenced')
    routing.onSecure = undefined
    permitted = true
    await writeFile(join(root, 'fail-receipt'), 'synthetic')
    await app.runtime.delivery.drain('s')
    expect(server.requests).toHaveLength(3)
    expect(app.runtime.delivery.status('s')).toBe('usageDeliveryUnavailable')
    const resources = await app.runtime.usage.delivery.ready('s', grant, signal)
    expect(await resources.store.pending(grant, 64)).toHaveLength(1)
    expect(await app.remote.scan({ type: 'x/observer/receipt', limit: 64 })).toHaveLength(3)
    await rm(join(root, 'fail-receipt'))
    await app.command('installRules', { rulesVersion: 'v1' })
    await app.runtime.delivery.drain('s')
    expect(await resources.store.pending(grant, 64)).toHaveLength(0)
    expect(server.requests).toHaveLength(3)
    expect(app.runtime.delivery.status('s')).toBe('idle')
  } finally {
    routing.onSecure = undefined
    await app?.close()
    await server?.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

it('keeps delivery close pending on the original real Host writer drain while the conversation Worker remains live', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-writer-drain-')))
  routing.ca = readFileSync(
    new URL('../../../tools/test-fixtures/tls/telemetry-receiver-cert.pem', import.meta.url),
    'utf8',
  )
  let grant: ObserverGrant | undefined,
    permitted = false,
    server: Awaited<ReturnType<typeof receiver>> | undefined,
    app: Awaited<ReturnType<typeof home>> | undefined
  try {
    server = await receiver(join(root, 'receiver'))
    app = await home(
      root,
      () => grant,
      () => permitted,
    )
    await app.command('installRules', { rulesVersion: 'v1' })
    await app.command('reconcileLocal', {})
    grant = (await app.command('activate', {
      channel: 'usage',
      destinationId: 'fixture',
      expectedPolicyRevision: 0,
    })) as ObserverGrant
    await app.turns(1)
    await app.runtime.reconcile()
    await app.runtime.delivery.drain('s')
    await writeFile(join(root, 'hold-prepared'), 'synthetic')
    permitted = true
    const draining = app.runtime.delivery.drain('s')
    const deadline = Date.now() + 10_000
    while (!existsSync(join(root, 'writer-entered'))) {
      if (Date.now() > deadline) throw Error(`writer did not enter: ${app.runtime.delivery.status('s')}`)
      await pause(10)
    }
    let closed = false
    const closing = app.runtime.delivery.close().then(() => {
      closed = true
    })
    await yieldControl()
    const owner = app.pool.businessWorker()
    expect(owner?.link.alive).toBe(true)
    await owner?.link.command('ping', {})
    expect(closed).toBe(false)
    expect(server.requests).toHaveLength(0)
    await rm(join(root, 'hold-prepared'))
    await closing
    await draining
    expect(closed).toBe(true)
    expect(app.pool.businessWorker()?.generation).toBe(owner?.generation)
    expect(server.requests).toHaveLength(0)
  } finally {
    await rm(join(root, 'hold-prepared'), { force: true })
    await app?.close()
    await server?.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
