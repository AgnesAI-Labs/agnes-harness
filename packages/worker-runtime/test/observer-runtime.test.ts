import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import type { Host } from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import * as sqlite from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { expect, it, vi } from 'vitest'
import { encodeFrame, JsonlDecoder } from '../src/framing.js'
import { runWorker } from '../src/main.js'

it('installs the real executable backend lane, reads cold facts without a run, and cancels pending source work over IPC', async () => {
  const root = await mkdtemp(join(tmpdir(), 'observer-runtime-'))
  let host: Host | undefined,
    calls = 0,
    hold = false,
    entered!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  let factorySignal: AbortSignal | undefined, enterFactory!: () => void, releaseFactory!: () => void
  const factoryEntered = new Promise<void>((resolve) => {
    enterFactory = resolve
  })
  const originalStorage = sqlite.createSqliteStorage
  const storage = vi.spyOn(sqlite, 'createSqliteStorage').mockImplementation((options) => {
    const store = originalStorage(options)
    const snapshot = store.observer.snapshot!.bind(store.observer)
    store.observer.snapshot = async (id, cut, signal) => {
      if (hold) {
        factorySignal = signal
        enterFactory()
        await new Promise<void>((resolve, reject) => {
          releaseFactory = resolve
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          signal.throwIfAborted()
        })
      }
      return snapshot(id, cut, signal)
    }
    return store
  })
  const file = join(root, 'profile.json')
  await writeFile(
    file,
    JSON.stringify({
      name: 'local-dev',
      dataDir: root,
      cacheDir: root,
      packages: [],
      adapters: { secrets: { kind: 'env' } },
      hash: `sha256-${'0'.repeat(64)}`,
    }),
  )
  const pending = new Map<string, (value: { result?: unknown; error?: unknown }) => void>(),
    decoder = new JsonlDecoder()
  const link = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      for (const value of decoder.feed(chunk as Buffer)) {
        const frame = value as {
          kind: string
          requestId: string
          sessionKey?: string
          params?: { operation: string }
          result?: unknown
          error?: unknown
        }
        if (frame.kind === 'reply') {
          pending.get(frame.requestId)?.(frame)
          pending.delete(frame.requestId)
        }
        if (frame.kind === 'request') {
          const result = frame.params?.operation === 'workspace' ? root : {}
          queueMicrotask(() =>
            link.push(
              encodeFrame({
                kind: 'reply',
                requestId: frame.requestId,
                sessionKey: frame.sessionKey,
                result,
              }),
            ),
          )
        }
      }
      done()
    },
  })
  let ordinal = 0
  const command = (method: string, params: object) =>
    new Promise<{ result?: unknown; error?: unknown }>((resolve) => {
      const requestId = String(++ordinal)
      pending.set(requestId, resolve)
      link.push(encodeFrame({ kind: 'command', requestId, method, params }))
    })
  try {
    await runWorker(
      {
        AGNES_WORKER_TOKEN: 'synthetic',
        AGNES_SUPERVISOR_SOCKET: '/synthetic/socket',
        AGNES_WORKER_KEY: '@shared',
        AGNES_WORKER_GENERATION: '1',
        AGNES_PROFILE_FILE: file,
        AGH_HOME: root,
      },
      { connect: async () => link, gate: null },
      {
        buildHost: async (_profile, _prompter, resources) => {
          expect(resources.observer).toBeDefined()
          const built = await createTestHost({
            dataDir: join(root, 'data'),
            workspaceRoot: root,
            disableSessionTitle: true,
            observer: { ...resources.observer!, privateRoot: join(root, 'outside-witness') },
          })
          host = built.host
          const session = await host.createSession({ key: 's', cwd: root, skipBackgroundWriters: true })
          const originalRun = session.run.bind(session)
          session.run = (...args) => {
            calls++
            return originalRun(...args)
          }
          const source = host.observerBackend!
          host.observerBackend = async (id, operation, input, signal) => {
            if (hold && operation === 'privacy') {
              entered()
              await new Promise<void>((_resolve, reject) =>
                signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
              )
            }
            return source(id, operation, input, signal)
          }
          return host
        },
      },
    )
    const list = await command('observer.backend', { runId: 'list', operation: 'list', input: { limit: 64 } })
    expect(list.error).toBeUndefined()
    expect(list.result).toMatchObject({ items: [{ sessionId: 's' }] })
    const privacy = await command('observer.backend', {
      runId: 'privacy',
      id: 's',
      operation: 'privacy',
      input: {},
    })
    expect(privacy.error).toBeUndefined()
    expect(privacy.result).toMatchObject({
      memory: true,
      privateRoots: expect.arrayContaining([join(root, 'outside-witness')]),
    })
    hold = true
    const reading = command('observer.backend', { runId: 'held', id: 's', operation: 'privacy', input: {} })
    await started
    const fence = {
      version: 1,
      ownerGeneration: 'synthetic-owner',
      workerGeneration: 1,
      nonce: 'a'.repeat(64),
      sequence: 1,
      policyNamespaceId: null,
      policyRevision: null,
      channels: ['usage'],
    }
    const ack = await command('observer.policy', fence)
    expect(ack.error).toBeUndefined()
    expect(ack.result).toMatchObject({
      nonce: fence.nonce,
      sequence: 1,
      workerGeneration: 1,
      ownerGeneration: fence.ownerGeneration,
      hostIncarnation: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect((await command('observer.policy', fence)).error).toBeDefined()
    expect(
      (await command('observer.policy', { ...fence, sequence: 2, workerGeneration: 2 })).error,
    ).toBeDefined()
    // The retired trajectory slot is not a fence channel any more (design 16.10).
    for (const channels of [['unknown'], ['trajectory'], ['otlp', 'usage', 'trajectory']])
      expect((await command('observer.policy', { ...fence, sequence: 2, channels })).error).toBeDefined()
    const named = {
      ...fence,
      sequence: 2,
      nonce: 'c'.repeat(64),
      policyNamespaceId: 'd'.repeat(64),
      policyRevision: 1,
    }
    expect((await command('observer.policy', named)).error).toBeDefined()
    expect(
      (await command('observer.policy', { ...fence, sequence: 2, channels: ['otlp', 'usage'] })).error,
    ).toBeUndefined()
    expect((await command('observer.policy', { ...named, sequence: 3 })).error).toBeUndefined()
    expect(
      (await command('observer.policy', { ...named, sequence: 4, policyRevision: 0 })).error,
    ).toBeDefined()
    expect((await command('observer.cancel', { runId: 'held' })).error).toBeUndefined()
    expect((await reading).error).toBeDefined()
    const opening = command('observer.backend', {
      runId: 'opening',
      id: 's',
      operation: 'snapshot.open',
      input: { toSeq: 1 },
    })
    await factoryEntered
    expect((await command('observer.cancel', { runId: 'opening' })).error).toBeUndefined()
    expect(factorySignal?.aborted).toBe(true)
    expect((await opening).error).toBeDefined()
    hold = false
    // The same live Host and normalized source lane remain usable after canceled creation.
    const opened = await command('observer.backend', {
      runId: 'reopen',
      id: 's',
      operation: 'snapshot.open',
      input: { toSeq: 1 },
    })
    expect(opened.error).toBeUndefined()
    const leaseId = (opened.result as { leaseId: string }).leaseId
    expect(
      (
        await command('observer.backend', {
          runId: 'close',
          id: 's',
          operation: 'snapshot.close',
          input: { leaseId },
        })
      ).error,
    ).toBeUndefined()
    expect(calls).toBe(0)
  } finally {
    hold = false
    releaseFactory?.()
    storage.mockRestore()
    link.removeAllListeners()
    link.destroy()
    await host?.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('tells the Host that a runtime generation naming the built-in provider uses the canonical session store', async () => {
  const { workerObserverOptions } = await import('../src/observer-runtime.js')
  const options = workerObserverOptions({} as never, () => {
    throw Error('no host needed')
  })
  // The session Worker's generation profile names the default provider explicitly.
  expect(options.canonicalPersistence?.({ provider: 'sqlite' })).toBe(true)
  expect(options.canonicalPersistence?.({ provider: 'community.store' })).toBe(false)
})

it.each([
  [
    'not this parent',
    { parentSessionId: 'other', childIncarnation: 'a'.repeat(64) },
    { childIncarnation: 'a'.repeat(64) },
  ],
  ['closed or unknown', undefined, { childIncarnation: 'a'.repeat(64) }],
  [
    'old incarnation',
    { parentSessionId: 'parent', childIncarnation: 'b'.repeat(64) },
    { childIncarnation: 'a'.repeat(64) },
  ],
  [
    'extra key',
    { parentSessionId: 'parent', childIncarnation: 'a'.repeat(64) },
    { childIncarnation: 'a'.repeat(64), x: 1 },
  ],
  [
    'the parent itself',
    { parentSessionId: 'parent', childIncarnation: 'a'.repeat(64) },
    { childIncarnation: 'a'.repeat(64), sessionId: 'parent' },
  ],
] as const)(
  'A5 runs a child-targeted command only on that live child of this parent (%s)',
  async (_name, live, target) => {
    const { observerCommand } = await import('../src/observer-commands.js')
    const executed: string[] = [],
      looked: string[] = []
    const host = {
      observerBackend: async (id: string, operation: string) => {
        looked.push(`${id}:${operation}`)
        if (!live) throw Error('observerSourceUnsupported')
        return { version: 1, childSessionId: id, creationId: 'c', kind: 'spawn', boundarySeq: 3, ...live }
      },
      observerCommand: {
        execute: (id: string) => {
          executed.push(id)
          return { result: Promise.resolve('done'), drained: Promise.resolve() }
        },
      },
    } as unknown as Host
    const session = { key: 'parent', ac: new AbortController() } as never
    const params = (value: unknown) => ({
      operation: 'installRules',
      input: { rulesVersion: 'v1' },
      credential: { kind: 'local' },
      runId: `observer:${Math.random()}`,
      target: value,
    })
    await expect(
      observerCommand(host, session, params({ sessionId: 'parent/c', ...target }), new Map()),
    ).rejects.toThrow('observerAuthorityDenied')
    expect(executed).toEqual([])
    // The exact live child of this parent runs on the child, never on the parent.
    const exact = { parentSessionId: 'parent', childIncarnation: 'a'.repeat(64) }
    const ok = {
      ...host,
      observerBackend: async (id: string) => ({ version: 1, childSessionId: id, ...exact }),
    }
    await expect(
      observerCommand(
        ok as unknown as Host,
        session,
        params({ sessionId: 'parent/c', childIncarnation: 'a'.repeat(64) }),
        new Map(),
      ),
    ).resolves.toBe('done')
    expect(executed).toEqual(['parent/c'])
  },
)
