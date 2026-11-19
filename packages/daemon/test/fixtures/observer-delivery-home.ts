import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ResolvedProfile } from '@agnes/host'
import type { ObserverGrant } from '@agnes/protocol'
import { createPrivateDirectorySync } from '@agnes/system-node'
import { expect } from 'vitest'
import { workspaceBinding } from '../../../daemon-foundation/test/workspace-authority.js'
import { DEFAULT_LIMITS } from '../../src/supervisor/config.js'
import { createSupervisorObserver } from '../../src/supervisor/observer.js'
import { RemoteSession } from '../../src/supervisor/remote-session.js'
import { listenUnix } from '../../src/supervisor/socket.js'
import { WorkerPool } from '../../src/supervisor/worker-pool.js'
import { localSocketPath } from '../local-socket-path.js'

type Received = { kind: 'request'; header: string; body: string; authorizationLength: number; lost?: boolean }
export async function startObserverDeliveryReceiver(directory: string, mode = 'ack') {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(
        new URL('../../../observability/test/fixtures/observer-delivery-receiver.ts', import.meta.url),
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
  expect(ready.runtime).toBe(process.version)
  return {
    requests,
    port: ready.port,
    stop,
    async next() {
      if (!requests.length) await new Promise<void>((resolve) => waiters.push(resolve))
      return requests[0]!
    },
  }
}
export async function home(
  root: string,
  current: () => ObserverGrant | undefined,
  permitted: () => boolean,
  actualPolicy = false,
  route: {
    origin?: string
    generation?: string
    secretRef?: string
    readOnly?: boolean
    otlp?: boolean
  } = {},
) {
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
  // The owner home is admitted private, as the daemon's own is (a protected DACL on Windows). The
  // test host's recursive 0700 mkdir is private only on POSIX, and the OTLP identity seed refuses
  // a home that is not, dropping every page unsent.
  try {
    createPrivateDirectorySync(ownerHome)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  await writeFile(file, JSON.stringify(profile))
  if (route.otlp) await writeFile(join(root, 'enable-otel-fixture'), 'synthetic')
  let runtime: ReturnType<typeof createSupervisorObserver> | undefined, remote: RemoteSession | undefined
  let stderr = ''
  const originals: Array<{
    pid: number | undefined
    settled: boolean
    code: number | null | undefined
    signal: NodeJS.Signals | null | undefined
    exit: Promise<void>
  }> = []
  const cleanup: Record<string, 'pending' | 'complete' | 'failed'> = {}
  const originalStatus = () =>
    originals.map(({ pid, settled, code, signal }) => ({ pid, settled, code, signal }))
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
    workerEntry: fileURLToPath(new URL('./observer-delivery-worker.ts', import.meta.url)),
    clock: Date.now,
    spawn: ((...args: Parameters<typeof spawn>) => {
      const child = spawn(args[0], Array.isArray(args[1]) ? args[1] : [], {
        ...args[2],
        stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'ipc'],
      })
      const original = {
        pid: child.pid,
        settled: false,
        code: undefined as number | null | undefined,
        signal: undefined as NodeJS.Signals | null | undefined,
        exit: Promise.resolve(),
      }
      original.exit = new Promise<void>((resolve) => {
        child.once('exit', (code, signal) => {
          original.settled = true
          original.code = code
          original.signal = signal
          if (route.otlp) console.info('OTLP original exit', { pid: original.pid, code, signal })
          resolve()
        })
      })
      originals.push(original)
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
    lock: { owner: { generation: actualPolicy ? randomUUID() : 'fixture-daemon' } },
    ownerHome,
    sessionOwnership: { resolve: () => ({ active: true, principalId: 'local-owner' }) },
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
          origin: route.origin ?? 'https://receiver.example',
          channels: ['usage'],
          secretRef: route.secretRef ?? 'synthetic',
        },
        contractVersion: 'agh-observer-ingest/1',
        generation: route.generation ?? 'synthetic-fixture-v1',
        verify: async () => permitted(),
        current: permitted,
        resolveSecret: async () => 's'.repeat(8192),
      },
    },
  }
  if (actualPolicy) delete (state.o as { observerRequestAuthority?: unknown }).observerRequestAuthority
  runtime = createSupervisorObserver(
    state as never,
    pool,
    async () => remote!,
    // Like the daemon assembly: only the session the current business Worker already hosts.
    async (_id, owner, signal) => {
      signal.throwIfAborted()
      const current = pool.businessWorker()
      if (current?.link !== owner.link || current.generation !== owner.generation) return undefined
      return remote?.generation === owner.generation ? remote : undefined
    },
  )
  runtime.policy.installConfigurationReadOnly(async () => route.readOnly === true)
  try {
    const binding = await workspaceBinding('s', root)
    let channel = await pool.acquire('s', { cwd: root, binding, resume: true })
    await channel.hello
    remote = new RemoteSession('s', 'fixture', pool.businessWorker()!.generation, channel, root)
    const signal = new AbortController().signal
    const command = (operation: Parameters<RemoteSession['observerCommand']>[0], input: unknown) =>
      runtime!.withSourceBudget('s', signal, (abort) =>
        remote!.observerCommand(operation, input, { kind: 'local' }, abort),
      )

    return {
      runtime,
      ownerGeneration: state.lock.owner.generation,
      pool,
      originalStatus,
      cleanupStatus: () => ({ ...cleanup }),
      get remote() {
        return remote!
      },
      command,
      async restartWorker() {
        runtime!.ownerChanged()
        const original = pool.businessWorker()
        if (!original) throw Error('missing original Worker')
        const exit = pool.waitForGenerationExit('@shared', original.generation)
        pool.retireWorker('synthetic-managed-reset')
        if ((await exit) !== true) throw Error('missing original Worker exit')
        await pool.waitForExitRecovery()
        channel = await pool.acquire('s', { cwd: root, binding, resume: true })
        await channel.hello
        remote = new RemoteSession('s', 'fixture', pool.businessWorker()!.generation, channel, root)
      },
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
        // Capture THIS original set before shutdown. No replacement/generation lookup is proof.
        const exits = originals.map((original) => original.exit)
        let first: unknown
        const step = async (name: string, work: () => Promise<unknown>) => {
          cleanup[name] = 'pending'
          if (route.otlp) console.info('OTLP cleanup begin', { name, originals: originalStatus() })
          try {
            await work()
            cleanup[name] = 'complete'
          } catch (error) {
            cleanup[name] = 'failed'
            first ??= error
          }
          if (route.otlp)
            console.info('OTLP cleanup settled', { name, result: cleanup[name], originals: originalStatus() })
        }
        try {
          await step('runtime', () => runtime!.dispose())
        } finally {
          try {
            await step('pool', () => pool.closeAll(2000))
          } finally {
            try {
              await step('originalExits', () => Promise.all(exits))
            } finally {
              try {
                await step('recovery', () => pool.waitForExitRecovery())
              } finally {
                await step('listener', () => listener.close())
              }
            }
          }
        }
        if (first !== undefined) throw first
      },
    }
  } catch (error) {
    await runtime.dispose()
    await pool.closeAll(2000)
    await listener.close()
    throw Error(`${String(error)}\n${stderr}`)
  }
}
