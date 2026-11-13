import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import type { Host } from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import type { ObserverGrant } from '@agnes/protocol'
import { encodeFrame, JsonlDecoder, runWorker } from '@agnes/worker-runtime'
import { expect, it, vi } from 'vitest'
import { createSupervisorObserver } from '../src/supervisor/observer.js'

const wire = vi.hoisted(() => ({ options: undefined as any, receive: undefined as any }))
vi.mock('@agnes/system-node/telemetry-network', () => ({
  createTelemetryNetwork: (options: any) => {
    wire.options = options
    return {
      post: async (input: any) => {
        if (!options.beforeSend(input)) return { kind: 'failure', code: 'E_TELEMETRY_ADMISSION' }
        return wire.receive(input)
      },
      close: async () => {},
    }
  },
}))

it('runs actual home/store/Worker/Host preparation and receipt ownership over private IPC with canonical bytes', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-delivery-owner-')))
  const home = join(root, 'home'),
    dataDir = join(home, 'data'),
    witness = join(root, 'witness')
  const file = join(root, 'profile.json')
  await writeFile(
    file,
    JSON.stringify({
      name: 'local-dev',
      dataDir,
      cacheDir: join(home, 'cache'),
      packages: [],
      adapters: { secrets: { kind: 'env' } },
      hash: `sha256-${'0'.repeat(64)}`,
    }),
  )
  let host: Host | undefined,
    runtime: ReturnType<typeof createSupervisorObserver> | undefined,
    current: ObserverGrant | undefined
  const signal = new AbortController().signal
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: unknown): void }>()
  const decoder = new JsonlDecoder()
  let next = 0
  const transport = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      for (const value of decoder.feed(chunk as Buffer)) {
        const frame = value as any
        if (frame.kind === 'reply') {
          const request = pending.get(frame.requestId)
          if (frame.error) request?.reject(Error(frame.error.message ?? 'worker refused'))
          else request?.resolve(frame.result)
          pending.delete(frame.requestId)
        }
        if (frame.kind === 'request') {
          const response =
            frame.params?.operation === 'workspace'
              ? Promise.resolve(root)
              : frame.params?.operation === 'notify' && !runtime
                ? Promise.resolve({})
                : runtime!.request(frame.sessionKey, frame.params, signal, owner as never)
          void response.then(
            (result) =>
              transport.push(
                encodeFrame({
                  kind: 'reply',
                  requestId: frame.requestId,
                  sessionKey: frame.sessionKey,
                  result,
                }),
              ),
            (error) =>
              transport.push(
                encodeFrame({
                  kind: 'reply',
                  requestId: frame.requestId,
                  sessionKey: frame.sessionKey,
                  error: { code: 'CAPABILITY_DENIED', message: String(error) },
                }),
              ),
          )
        }
      }
      done()
    },
  })
  const link = {
    alive: true,
    command(method: string, params: object) {
      return new Promise<unknown>((resolve, reject) => {
        const requestId = String(++next)
        pending.set(requestId, { resolve, reject })
        transport.push(encodeFrame({ kind: 'command', requestId, method, params }))
      })
    },
  }
  const owner = { workerKey: '@shared', generation: 1, link }
  const pool = {
    acquireSharedWorker: async () => link,
    businessWorker: () => owner,
    waitForGenerationExit: () => new Promise<boolean>(() => {}),
  }
  const received: { manifest: any; body: Uint8Array }[] = []
  wire.receive = async (input: any) => {
    const manifest = JSON.parse(Buffer.from(input.manifest).toString('utf8'))
    received.push({ manifest, body: new Uint8Array(input.body) })
    return {
      kind: 'response',
      status: 200,
      ack: Buffer.from(
        JSON.stringify({
          version: manifest.version,
          channel: 'usage',
          destinationId: manifest.destinationId,
          streamId: manifest.streamId,
          epoch: manifest.epoch,
          batchId: manifest.batchId,
          durable: true,
          accepted: manifest.records,
        }),
      ),
    }
  }
  try {
    await runWorker(
      {
        AGNES_WORKER_TOKEN: 'synthetic',
        AGNES_SUPERVISOR_SOCKET: '/synthetic/socket',
        AGNES_WORKER_KEY: '@shared',
        AGNES_WORKER_GENERATION: '1',
        AGNES_PROFILE_FILE: file,
        AGH_HOME: home,
      },
      { connect: async () => transport, gate: null },
      {
        buildHost: async (_profile, _prompter, resources) => {
          host = (
            await createTestHost({
              dataDir,
              workspaceRoot: root,
              disableSessionTitle: true,
              observer: { ...resources.observer!, privateRoot: witness },
            })
          ).host
          await host.createSession({ key: 's', cwd: root })
          return host
        },
      },
    )
    const state = {
      lock: { owner: { generation: 'daemon' } },
      ownerHome: home,
      sessionOwnership: { resolve: () => ({ active: true }) },
      workspaceCatalog: { restoreBinding: async () => ({ canonicalRoot: root }) },
      o: {
        config: { dataDir },
        profile: { name: 'test' },
        profileDir: home,
        observerContinuityRoot: witness,
        observerRequestAuthority: {
          current: () => current,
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
          verify: async () => true,
          current: () => true,
          resolveSecret: async () => 'synthetic',
        },
      },
    }
    runtime = createSupervisorObserver(
      state as never,
      pool as never,
      async () =>
        ({
          observerCommand: (operation: any, input: unknown, credential: unknown, abort: AbortSignal) =>
            host!.observerCommand!('s', operation, input, { credential, signal: abort }),
        }) as never,
    )
    const command = (operation: any, input: unknown) =>
      runtime!.withSourceBudget('s', signal, (abort) =>
        host!.observerCommand!('s', operation, input, { credential: { kind: 'local' }, signal: abort }),
      )
    await command('installRules', { rulesVersion: 'v1' })
    await command('reconcileLocal', {})
    current = (await command('activate', {
      channel: 'usage',
      destinationId: 'fixture',
      expectedPolicyRevision: 0,
    })) as ObserverGrant
    const session = host!.kernel.get('s')!
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'synthetic usage' }],
      actor: session.d.actor,
      kind: 'prompt',
    })
    await session.run({ until: 'turn-end', signal })
    const originalStore = runtime.usage.delivery.store
    let latePublication = false
    runtime.usage.delivery.store = (...args) => {
      const store = originalStore(...args)
      return {
        ...store,
        async pending(...query) {
          const pending = await store.pending(...query)
          if (!pending.length && !latePublication) {
            latePublication = true
            await session.enqueue('next-turn', {
              content: [{ type: 'text', text: 'late synthetic usage' }],
              actor: session.d.actor,
              kind: 'prompt',
            })
            await session.run({ until: 'turn-end', signal })
            await runtime!.reconcile()
          }
          return pending
        },
      }
    }
    await runtime.reconcile()
    await runtime.delivery.drain('s', signal)
    const page = await runtime.usage.page({ sessionId: 's' })
    expect(received).toHaveLength(2)
    expect(received.map((request) => Buffer.from(request.body).toString('utf8')).join('')).toBe(
      page.records.join(''),
    )
    expect(await session.scan({ type: 'x/observer/prepared', limit: 64 })).toHaveLength(2)
    expect(await session.scan({ type: 'x/observer/receipt', limit: 64 })).toHaveLength(2)
    await runtime.delivery.drain('s', signal)
    expect(received).toHaveLength(2)
  } finally {
    await runtime?.dispose()
    transport.removeAllListeners()
    transport.destroy()
    await host?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
