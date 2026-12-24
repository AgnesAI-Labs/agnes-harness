import { createServer } from 'node:net'
import { Context, type Fiber } from '@agnes/cordis'
import type {
  BoundWakes,
  ChannelConfiguration,
  ChannelProvider,
  ChannelRuntime,
  ProfileManagedDefinition,
  ServiceDef,
} from '@agnes/extension-api'
import type { ProcessIdentity } from '@agnes/host-infrastructure/adapters/process-identity'
import type { RowOrigin } from '@agnes/plugin-runtime/host'
import type { JsonValue, ManagedServiceDescriptor } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { pluginRowSource } from '../src/ext-host/row-extension-host.js'
import { SupersededProfileResourceError } from '../src/profile/activation.js'
import { FAILED_RESTART_BACKOFF_MS, ProfileManagedResources } from '../src/profile/managed.js'
import { ownedStore } from '../src/profile/owned-store.js'
import { installProfileRuntime } from '../src/profile/row-runtime.js'

function storage() {
  const data = new Map<string, unknown>()
  const store = ownedStore(
    {
      get: (key) => structuredClone(data.get(key)),
      set: (key, value) => {
        data.set(key, structuredClone(value))
      },
      delete: (key) => {
        data.delete(key)
      },
      entries: () => [...data].map(([key, value]) => ({ key, value })),
      transaction: (fn) => fn(),
    },
    () => {},
    true,
  )
  return { data, store }
}

it('runs only the published resource, drains replacements, and refuses revival after unknown shutdown', async () => {
  const { data, store } = storage()
  const wakes: BoundWakes = {
    async enqueue() {
      throw new Error('unbound-target')
    },
    async read() {
      throw new Error('unbound-target')
    },
  }
  let current: string | undefined = 'one'
  const one = new ProfileManagedResources(
      'synthetic-singleton',
      () => wakes,
      (_owner, _integrity, revision) => revision === current,
    ),
    two = new ProfileManagedResources('synthetic-singleton', () => wakes)
  const descriptor: ManagedServiceDescriptor = {
    id: 'server',
    scope: 'profile',
    artifact: { kind: 'in-process' },
    healthPath: '/health',
    apiVersion: '1.0.0',
    listeners: [{ name: 'api', host: '127.0.0.1', port: 'auto' }],
    startupTimeoutMs: 1000,
    shutdownTimeoutMs: 1000,
    requires: [],
  }
  let running = 0,
    peak = 0
  let unknown = false,
    failStart = true
  const definition: ProfileManagedDefinition<{ port: number }> = {
    id: 'server',
    configSchema: { type: 'object', properties: {}, additionalProperties: false },
    defaultConfig: {},
    async start(init) {
      const server = createServer()
      let listening = false
      init.onShutdown(async () => {
        if (listening) {
          await new Promise<void>((resolve) => server.close(() => resolve()))
          running--
        }
        return { state: unknown ? 'unknown' : 'settled' }
      })
      if (failStart) throw new Error('synthetic-start-failure')
      const port = init.listeners.api!.port
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', resolve)
      })
      listening = true
      running++
      peak = Math.max(peak, running)
      init.ready()
      return { port }
    },
  }
  const input = {
    owner: 'plugin/synthetic',
    packageId: '@example/server',
    integrity: 'v1',
    revision: 'one',
    descriptor,
    definition,
    store,
    assert() {},
  }
  const first = one.register(input),
    staged = two.register({ ...input, revision: 'two' })
  try {
    await expect(staged.get()).rejects.toThrow()
    expect(running).toBe(0)
    await one.publish()
    await expect(first.get()).rejects.toThrow()
    expect(one.statuses('@example/server')).toMatchObject([{ state: 'failed', code: 'unavailable' }])
    failStart = false
    const retries = await Promise.allSettled([first.retry(), first.retry()])
    expect(retries.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect((await first.get()).port).toBeGreaterThan(0)
    expect(running).toBe(1)
    const originalPort = (await first.get()).port
    const sibling = one.register({
      ...input,
      descriptor: { ...descriptor, id: 'sibling', listeners: [] },
      definition: {
        ...definition,
        id: 'sibling',
        async start(init) {
          init.onShutdown(async () => ({ state: 'settled' }))
          init.ready()
          return { port: 0 }
        },
      },
    })
    await one.publish()
    expect((await first.get()).port).toBe(originalPort)
    sibling.release()
    await one.publish()
    expect((await first.get()).port).toBe(originalPort)
    current = undefined
    await one.publish()
    expect(one.statuses('@example/server')).toEqual([])
    await expect(first.get()).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    current = 'one'
    const publishing = one.publish()
    // Replace while the preceding publication is still installing its starting resource slot.
    await Promise.resolve()
    await two.publish()
    await publishing
    current = 'two'
    await expect(first.get()).rejects.toBeInstanceOf(SupersededProfileResourceError)
    expect((await staged.get()).port).toBeGreaterThan(0)
    expect(peak).toBe(1)
    unknown = true
    staged.release()
    await expect(two.publish()).rejects.toThrow()
    expect(two.statuses('@example/server')).toMatchObject([{ state: 'failed', code: 'shutdown-unconfirmed' }])
    expect(data.get('managed-shutdown:server')).toBe(true)
  } finally {
    await one.close()
    await two.close().catch(() => undefined)
  }
})

it.each([
  ['retry', 'settled', false, undefined],
  ['reconcile', 'settled', true, undefined],
  ['toggle', 'settled', true, undefined],
  ['retoggle', 'settled', false, undefined],
  ['stale-decision', 'settled', false, undefined],
  ['unfinished-startup', 'settled', false, undefined],
  ['retry', 'unknown', false, undefined],
  ['retry', 'rejected', true, undefined],
  ['retry', 'settled', false, 'incarnation'],
  ['retry', 'settled', true, 'incarnation'],
  ['retry', 'settled', true, 'identity'],
] as const)(
  'allows %s only after confirmed late %s cleanup (separate stores: %s, changed fence: %s)',
  async (route, outcome, separate, changed) => {
    vi.useFakeTimers()
    const origin = storage()
    const destination = separate ? storage() : origin
    const owner = 'plugin/late-cleanup',
      packageId = '@example/late-cleanup'
    const managers: ProfileManagedResources[] = []
    let release!: () => void
    const cleanup = new Promise<void>((resolve) => {
      release = resolve
    })
    let finishStartup!: () => void
    const startup = new Promise<void>((resolve) => {
      finishStartup = resolve
    })
    const activate = (revision: string, store: typeof origin.store) => {
      const manager = new ProfileManagedResources(
        'synthetic-late-cleanup',
        () => ({
          async enqueue() {
            throw new Error('unused')
          },
          async read() {
            throw new Error('unused')
          },
        }),
        undefined,
        async (pid) =>
          pid === process.pid && route !== 'stale-decision'
            ? { state: 'alive', startId: 'worker:self' }
            : { state: 'unknown', reason: 'foreign owner' },
      )
      managers.push(manager)
      const handle = manager.register({
        owner,
        packageId,
        revision,
        integrity: revision,
        store,
        assert() {},
        descriptor: {
          id: 'server',
          scope: 'profile',
          artifact: { kind: 'in-process' },
          apiVersion: '1.0.0',
          healthPath: '/health',
          listeners: [],
          requires: [],
          startupTimeoutMs: 5000,
          shutdownTimeoutMs: 5000,
        },
        definition: {
          id: 'server',
          configSchema: { type: 'object', properties: {}, additionalProperties: false },
          defaultConfig: {},
          async start(init) {
            init.onShutdown(async () => {
              if (revision === 'old') {
                await cleanup
                if (outcome === 'rejected') throw new Error('cleanup failed')
                return { state: outcome }
              }
              return { state: 'settled' }
            })
            if (revision === 'old' && route === 'unfinished-startup') await startup
            init.ready()
            return revision
          },
        },
      })
      return { manager, handle }
    }
    try {
      const old = activate('old', origin.store)
      await old.manager.publish()
      if (route === 'unfinished-startup') {
        await vi.advanceTimersByTimeAsync(10001)
        await expect(old.handle.get()).rejects.toThrow()
      } else expect(await old.handle.get()).toBe('old')
      let next = activate('new', destination.store)
      const switching = next.manager.publish()
      await vi.advanceTimersByTimeAsync(5001)
      await switching
      await expect(next.handle.get()).rejects.toThrow()
      expect(next.manager.statuses(packageId)).toMatchObject([
        { state: 'failed', code: 'shutdown-unconfirmed' },
      ])
      await expect(next.handle.retry()).rejects.toThrow()
      const recovery = next.manager.reconciliation(owner, 'server.reconcile')
      if (!recovery) throw new Error('Missing managed reconciliation service')
      const previousDecision = route === 'stale-decision' ? await recovery.prepare() : undefined
      destination.store.set('operation:motion', { state: 'unknown' })
      destination.store.set('managed-shutdown:other', true)
      if (changed === 'incarnation') destination.store.set('managed-incarnation:server', 'another-instance')
      if (changed === 'identity')
        destination.store.set('managed-process:server', { pid: 42, startId: 'foreign' })
      if (route === 'toggle' || route === 'retoggle') {
        next.handle.release()
        await next.manager.publish('disable')
        if (route === 'retoggle') {
          next = activate('pending-reenable', destination.store)
          await next.manager.publish()
          await expect(next.handle.get()).rejects.toThrow()
        }
      }
      release()
      await vi.advanceTimersByTimeAsync(0)
      const confirmed = outcome === 'settled' && changed === undefined && route !== 'unfinished-startup'
      if (confirmed) {
        expect(destination.store.get('managed-shutdown:server')).toBe(false)
        await expect(next.handle.get()).rejects.toThrow()
        if (route === 'retry' || route === 'retoggle') {
          const retries = await Promise.allSettled([next.handle.retry(), next.handle.retry()])
          expect(retries.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
          expect(await next.handle.get()).toBe(route === 'retoggle' ? 'pending-reenable' : 'new')
        } else if (route === 'reconcile' || route === 'stale-decision') {
          if (previousDecision) {
            await expect(
              next.handle.reconcile({
                admission: { prepared: previousDecision, approval: { answer: 'allow' } },
                signal: new AbortController().signal,
              } as never),
            ).rejects.toThrow()
          }
          const prepared = await recovery.prepare()
          expect(prepared.presentation).toMatchObject({
            cleanupConfirmed: true,
            identityState: route === 'stale-decision' ? 'unknown' : 'alive',
          })
          await next.handle.reconcile({
            admission: { prepared },
            signal: new AbortController().signal,
          } as never)
          expect(await next.handle.get()).toBe('new')
          await expect(
            next.handle.reconcile({
              admission: { prepared },
              signal: new AbortController().signal,
            } as never),
          ).rejects.toThrow()
        } else {
          const enabled = activate('enabled', destination.store)
          await enabled.manager.publish()
          expect(await enabled.handle.get()).toBe('enabled')
        }
        // A confirmation for the old instance must not clear its successor's active marker.
        expect(destination.store.get('managed-shutdown:server')).toBe(true)
      } else {
        expect(destination.store.get('managed-shutdown:server')).toBe(true)
        await expect(next.handle.retry()).rejects.toThrow()
      }
      expect(destination.store.get('operation:motion')).toEqual({ state: 'unknown' })
      expect(destination.store.get('managed-shutdown:other')).toBe(true)
    } finally {
      release()
      finishStartup()
      await vi.advanceTimersByTimeAsync(0)
      for (const manager of managers) await manager.close().catch(() => undefined)
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  },
)

// Synthetic OS snapshots exercise recovery without starting daemon/worker processes.
it.each([
  {
    name: 'confirmed clean stop',
    marker: false,
    owner: { pid: 42, startId: 'boot:old' },
    identity: { state: 'alive', startId: 'boot:old' },
    recover: true,
  },
  {
    name: 'dead worker after crash',
    marker: true,
    owner: { pid: 42, startId: 'boot:old' },
    identity: { state: 'dead' },
    recover: true,
  },
  {
    name: 'reused PID',
    marker: true,
    owner: { pid: 42, startId: 'boot:old' },
    identity: { state: 'alive', startId: 'boot:new' },
    recover: true,
  },
  {
    name: 'same live worker',
    marker: true,
    owner: { pid: 42, startId: 'boot:old' },
    identity: { state: 'alive', startId: 'boot:old' },
    recover: false,
  },
  {
    name: 'unverifiable identity',
    marker: true,
    owner: { pid: 42, startId: 'boot:old' },
    identity: { state: 'unknown', reason: 'probe denied' },
    recover: false,
  },
  { name: 'missing old identity', marker: true, owner: null, identity: { state: 'dead' }, recover: false },
  {
    name: 'missing start identity',
    marker: true,
    owner: { pid: 42, startId: null },
    identity: { state: 'dead' },
    recover: false,
  },
  {
    name: 'invalid PID',
    marker: true,
    owner: { pid: -1, startId: 'boot:old' },
    identity: { state: 'dead' },
    recover: false,
  },
  {
    name: 'malformed live identity',
    marker: true,
    owner: { pid: 42, startId: 'boot:old' },
    identity: { state: 'alive', startId: '' },
    recover: false,
  },
  {
    name: 'probe timeout',
    marker: true,
    owner: { pid: 42, startId: 'boot:old' },
    identity: null,
    recover: false,
  },
  {
    name: 'probe failure',
    marker: true,
    owner: { pid: 42, startId: 'boot:old' },
    identity: null,
    recover: false,
  },
] satisfies {
  name: string
  marker: boolean
  owner: JsonValue
  identity: ProcessIdentity | null
  recover: boolean
}[])(
  'reconciles resource liveness for $name without changing operation outcomes',
  async ({ name, marker, owner, identity, recover }) => {
    if (name === 'probe timeout') vi.useFakeTimers()
    const { store } = storage()
    store.set('managed-shutdown:server', marker)
    if (owner) store.set('managed-process:server', owner)
    store.set('operation:motion', { state: 'unknown' })
    const manager = () =>
      new ProfileManagedResources(
        'synthetic-recovery',
        () => ({
          async enqueue() {
            throw new Error('unused')
          },
          async read() {
            throw new Error('unused')
          },
        }),
        undefined,
        async (pid): Promise<ProcessIdentity> => {
          if (pid === process.pid) return { state: 'alive', startId: 'boot:self' }
          if (name === 'probe timeout') return new Promise(() => {})
          if (!identity) throw new Error('probe failed')
          return identity
        },
      )
    let shutdownFinished = false
    let released!: () => void
    const drain = new Promise<void>((resolve) => {
      released = resolve
    })
    const input = {
      owner: 'plugin/synthetic',
      packageId: '@example/server',
      integrity: 'one',
      revision: 'one',
      store,
      assert() {},
      descriptor: {
        id: 'server',
        scope: 'profile' as const,
        artifact: { kind: 'in-process' as const },
        healthPath: '/health',
        apiVersion: '1.0.0',
        listeners: [],
        requires: [],
        startupTimeoutMs: 1000,
        shutdownTimeoutMs: 1000,
      },
      definition: {
        id: 'server',
        configSchema: { type: 'object' as const, properties: {}, additionalProperties: false as const },
        defaultConfig: {},
        async start(init: Parameters<ProfileManagedDefinition<JsonValue>['start']>[0]) {
          init.onShutdown(async () => {
            await drain
            shutdownFinished = true
            return { state: 'settled' }
          })
          init.ready()
          return 'ready'
        },
      },
    }
    const first = manager()
    const handle = first.register(input)
    let second: ProfileManagedResources | undefined
    try {
      await first.publish()
      if (name === 'probe timeout') await vi.advanceTimersByTimeAsync(1001)
      if (recover) {
        expect(await handle.get()).toBe('ready')
        expect(first.statuses(input.packageId)).toMatchObject([{ state: 'ready' }])
        expect(store.get('managed-process:server')).toEqual({ pid: process.pid, startId: 'boot:self' })
        const closing = first.close()
        await Promise.resolve()
        expect(shutdownFinished).toBe(false)
        expect(store.get('managed-shutdown:server')).toBe(true)
        released()
        await closing
        expect(shutdownFinished).toBe(true)
        expect(store.get('managed-shutdown:server')).toBe(false)
        second = manager()
        const restarted = second.register(input)
        await second.publish()
        expect(await restarted.get()).toBe('ready')
        expect(second.statuses(input.packageId)).toMatchObject([{ state: 'ready' }])
      } else {
        await expect(handle.get()).rejects.toThrow()
        expect(first.statuses(input.packageId)).toMatchObject([
          { state: 'failed', code: 'shutdown-unconfirmed' },
        ])
        await expect(handle.retry()).rejects.toThrow()
        expect(store.get('managed-shutdown:server')).toBe(true)
      }
      expect(store.get('operation:motion')).toEqual({ state: 'unknown' })
    } finally {
      released()
      await first.close().catch(() => undefined)
      await second?.close()
      if (!recover) expect(store.get('managed-shutdown:server')).toBe(true)
      if (name === 'probe timeout') {
        await vi.advanceTimersByTimeAsync(3000)
        vi.useRealTimers()
      }
    }
  },
)

it('hands a working sessions port only to a reviewed declaration that sets sessions', async () => {
  const { store } = storage()
  const callers: unknown[] = []
  const sessions = {
    list: async () => [],
  } as unknown as import('../src/profile/managed-sessions.js').HostManagedSessions
  const manager = new ProfileManagedResources(
    'synthetic-sessions',
    () => ({
      async enqueue() {
        throw new Error('unbound-target')
      },
      async read() {
        throw new Error('unbound-target')
      },
    }),
    undefined,
    undefined,
    (caller) => {
      callers.push(caller)
      return sessions
    },
  )
  const descriptor: ManagedServiceDescriptor = {
    id: 'driver',
    scope: 'profile',
    artifact: { kind: 'in-process' },
    healthPath: '/health',
    apiVersion: '1.0.0',
    listeners: [],
    startupTimeoutMs: 1000,
    shutdownTimeoutMs: 1000,
    requires: [],
  }
  const definition = (
    id: string,
  ): ProfileManagedDefinition<import('@agnes/extension-api').ManagedSessions> => ({
    id,
    configSchema: { type: 'object', properties: {}, additionalProperties: false },
    defaultConfig: {},
    async start(init) {
      init.onShutdown(async () => ({ state: 'settled' }))
      init.ready()
      return init.sessions
    },
  })
  const base = {
    owner: 'plugin/row',
    packageId: '@example/driver',
    integrity: 'sha256-x',
    revision: 'r1',
    store,
    assert() {},
  }
  const declared = manager.register({
    ...base,
    descriptor: { ...descriptor, sessions: true },
    definition: definition('driver'),
  })
  const undeclared = manager.register({
    ...base,
    descriptor: { ...descriptor, id: 'plain' },
    definition: definition('plain'),
  })
  try {
    await manager.publish()
    expect(await (await declared.get()).list()).toEqual([])
    await expect((await undeclared.get()).list()).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    expect(callers).toEqual([
      { owner: 'plugin/row', packageId: '@example/driver', integrity: 'sha256-x', service: 'driver' },
    ])
  } finally {
    await manager.close()
  }
})

it('hands a working models port only to a row whose reviewed declaration sets model', async () => {
  const { store } = storage()
  const callers: import('../src/profile/managed-models.js').ManagedModelsCaller[] = []
  const manager = new ProfileManagedResources(
    'synthetic-models',
    () => ({
      async enqueue() {
        throw new Error('unbound-target')
      },
      async read() {
        throw new Error('unbound-target')
      },
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    (caller) => {
      callers.push(caller)
      return { list: async () => [], invoke: async () => Promise.reject(new Error('unused')) }
    },
  )
  const definition = (
    id: string,
  ): ProfileManagedDefinition<import('@agnes/extension-api').ProfileModelsPort> => ({
    id,
    configSchema: { type: 'object', properties: {}, additionalProperties: false },
    defaultConfig: {},
    async start(init) {
      init.onShutdown(async () => ({ state: 'settled' }))
      init.ready()
      return init.models
    },
  })
  const register = (id: string, row: { modelsRow?: string }) =>
    manager.register({
      owner: 'plugin/row',
      packageId: '@example/driver',
      integrity: 'sha256-x',
      revision: 'r1',
      store,
      assert() {},
      ...row,
      descriptor: {
        id,
        scope: 'profile',
        artifact: { kind: 'in-process' },
        healthPath: '/health',
        apiVersion: '1.0.0',
        listeners: [],
        startupTimeoutMs: 1000,
        shutdownTimeoutMs: 1000,
        requires: [],
      },
      definition: definition(id),
    })
  const declared = register('driver', { modelsRow: 'ext:example/driver' })
  const undeclared = register('plain', {})
  const denied = { data: { code: 'CAPABILITY_DENIED' } }
  try {
    await manager.publish()
    expect(await (await declared.get()).list()).toEqual([])
    const port = await undeclared.get()
    await expect(port.list()).rejects.toMatchObject(denied)
    await expect(
      port.invoke({ label: 'x', target: { route: 'r', model: 'm' } }, new AbortController().signal),
    ).rejects.toMatchObject(denied)
    expect(callers).toMatchObject([
      { packageId: '@example/driver', integrity: 'sha256-x', rowId: 'ext:example/driver' },
    ])
    expect(() => callers[0]!.assertCurrent()).not.toThrow()
    expect(callers[0]!.signal.aborted).toBe(false)
  } finally {
    await manager.close()
  }
  expect(callers[0]!.signal.aborted).toBe(true)
  expect(() => callers[0]!.assertCurrent()).toThrow()
})

it('never hands a plugin admitResolved, and resolves an ownerMessage receipt on the Host side', async () => {
  const { store } = storage()
  const admitResolved = vi.fn(async () => ({ state: 'absent', historyCoverage: 'complete' }) as const)
  const admitInput = vi.fn(async () => ({ state: 'absent', historyCoverage: 'complete' }) as const)
  const sessions = {
    admitResolved,
    admitInput,
  } as unknown as import('../src/profile/managed-sessions.js').HostManagedSessions
  const manager = new ProfileManagedResources(
    'synthetic-admission',
    () => ({
      async enqueue() {
        throw new Error('unbound-target')
      },
      async read() {
        throw new Error('unbound-target')
      },
    }),
    undefined,
    undefined,
    () => sessions,
  )
  const descriptor: ManagedServiceDescriptor = {
    id: 'driver',
    scope: 'profile',
    artifact: { kind: 'in-process' },
    healthPath: '/health',
    apiVersion: '1.0.0',
    listeners: [],
    startupTimeoutMs: 1000,
    shutdownTimeoutMs: 1000,
    requires: [],
  }
  const definition = (
    id: string,
  ): ProfileManagedDefinition<import('@agnes/extension-api').ManagedSessions> => ({
    id,
    configSchema: { type: 'object', properties: {}, additionalProperties: false },
    defaultConfig: {},
    async start(init) {
      init.onShutdown(async () => ({ state: 'settled' }))
      init.ready()
      return init.sessions
    },
  })
  const base = {
    owner: 'plugin/row',
    packageId: '@example/driver',
    integrity: 'sha256-x',
    revision: 'r1',
    store,
    assert() {},
  }
  const declared = manager.register({
    ...base,
    descriptor: { ...descriptor, sessions: true },
    definition: definition('driver'),
  })
  const undeclared = manager.register({
    ...base,
    descriptor: { ...descriptor, id: 'plain' },
    definition: definition('plain'),
  })
  try {
    await manager.publish()
    for (const handle of [declared, undeclared]) {
      const plugin = (await handle.get()) as unknown as Record<string, unknown>
      expect('admitResolved' in plugin, 'the Host-only method is not on the plugin object').toBe(false)
      expect(plugin.admitResolved).toBeUndefined()
    }
    const input = {
      key: 'k1',
      target: { taskId: 't1', taskGeneration: 1, startKey: 's1' },
      input: { kind: 'ownerMessage', receiptId: 'r'.repeat(64) },
    } as const
    await (await declared.get()).admitInput('s1', input)
    expect(admitInput).not.toHaveBeenCalled()
    expect(admitResolved).toHaveBeenCalledWith('s1', input, {
      kind: 'unresolved',
      receiptId: 'r'.repeat(64),
      reason: 'receiptUnknown',
    })
  } finally {
    await manager.close()
  }
})

it('isolates configure() to the target resource, runs in-place reconfigure when ready, and falls back cleanly', async () => {
  const wakes: BoundWakes = {
    async enqueue() {
      throw new Error('unbound')
    },
    async read() {
      throw new Error('unbound')
    },
  }
  const manager = new ProfileManagedResources('synthetic-targeted-configure', () => wakes)
  const makeDescriptor = (id: string): ManagedServiceDescriptor => ({
    id,
    scope: 'profile',
    artifact: { kind: 'in-process' },
    healthPath: '/health',
    apiVersion: '1.0.0',
    listeners: [],
    startupTimeoutMs: 1000,
    shutdownTimeoutMs: 1000,
    requires: [],
  })
  const configSchema = {
    type: 'object' as const,
    properties: { mode: { type: 'string' as const } },
    required: ['mode' as const],
    additionalProperties: false as const,
  }
  const siblingCounts = { starts: 0, stops: 0 }
  const plainCounts = { starts: 0, stops: 0, configs: [] as JsonValue[] }
  const liveCounts = {
    starts: 0,
    stops: 0,
    reconfigures: [] as JsonValue[],
    inFlight: 0,
    maxInFlight: 0,
    failStart: false,
    failReconfigure: false,
    unknownShutdown: false,
  }
  const sibling = manager.register({
    owner: 'plugin/superagent',
    packageId: '@example/superagent',
    integrity: 'v1',
    revision: 'r1',
    store: storage().store,
    assert() {},
    descriptor: makeDescriptor('superagent'),
    definition: {
      id: 'superagent',
      configSchema,
      defaultConfig: { mode: 'init' },
      async start(init) {
        siblingCounts.starts++
        init.onShutdown(async () => {
          siblingCounts.stops++
          return { state: 'settled' }
        })
        init.ready()
        return { kind: 'superagent', start: siblingCounts.starts }
      },
    },
  })
  const plain = manager.register({
    owner: 'plugin/plain-channel',
    packageId: '@example/plain',
    integrity: 'v1',
    revision: 'r1',
    store: storage().store,
    assert() {},
    descriptor: makeDescriptor('channel'),
    definition: {
      id: 'channel',
      configSchema,
      defaultConfig: { mode: 'v1' },
      async start(init) {
        plainCounts.starts++
        plainCounts.configs.push(structuredClone(init.config))
        init.onShutdown(async () => {
          plainCounts.stops++
          return { state: 'settled' }
        })
        init.ready()
        return { config: structuredClone(init.config), start: plainCounts.starts }
      },
    },
  })
  const live = manager.register({
    owner: 'plugin/live-channel',
    packageId: '@example/live',
    integrity: 'v1',
    revision: 'r1',
    store: storage().store,
    assert() {},
    descriptor: makeDescriptor('channel'),
    definition: {
      id: 'channel',
      configSchema,
      defaultConfig: { mode: 'v1' },
      async start(init) {
        liveCounts.starts++
        let activeConfig = structuredClone(init.config)
        init.onShutdown(async () => {
          liveCounts.stops++
          return { state: liveCounts.unknownShutdown ? 'unknown' : 'settled' }
        })
        if (liveCounts.failStart) throw new Error('synthetic-start-fail')
        init.ready()
        return {
          start: liveCounts.starts,
          getConfig: () => activeConfig,
          setConfig: (next: JsonValue) => {
            activeConfig = structuredClone(next)
          },
        }
      },
      async reconfigure(instance, config, signal) {
        expect(signal.aborted).toBe(false)
        liveCounts.inFlight++
        liveCounts.maxInFlight = Math.max(liveCounts.maxInFlight, liveCounts.inFlight)
        try {
          await new Promise((resolve) => setTimeout(resolve, 10))
          if (liveCounts.failReconfigure) throw new Error('reconfigure-failed')
          liveCounts.reconfigures.push(structuredClone(config))
          instance.setConfig(config)
        } finally {
          liveCounts.inFlight--
        }
      },
    } as ProfileManagedDefinition<{
      start: number
      getConfig(): JsonValue
      setConfig(next: JsonValue): void
    }>,
  })
  try {
    await manager.publish()
    expect(await sibling.get()).toEqual({ kind: 'superagent', start: 1 })
    expect(await plain.get()).toEqual({ config: { mode: 'v1' }, start: 1 })
    expect((await live.get()).getConfig()).toEqual({ mode: 'v1' })

    // Targeted restart for a resource without reconfigure must NOT restart siblings.
    await plain.configure({ mode: 'v2' })
    expect(await plain.get()).toEqual({ config: { mode: 'v2' }, start: 2 })
    expect(siblingCounts).toEqual({ starts: 1, stops: 0 })
    expect(liveCounts.starts).toBe(1)
    expect(liveCounts.stops).toBe(0)

    // In-place reconfigure serializes concurrent updates and restarts nothing.
    await Promise.all([live.configure({ mode: 'v2' }), live.configure({ mode: 'v3' })])
    expect(liveCounts.starts).toBe(1)
    expect(liveCounts.stops).toBe(0)
    expect(liveCounts.maxInFlight).toBe(1)
    expect(liveCounts.reconfigures).toEqual([{ mode: 'v2' }, { mode: 'v3' }])
    expect((await live.get()).getConfig()).toEqual({ mode: 'v3' })
    expect(siblingCounts).toEqual({ starts: 1, stops: 0 })
    expect(plainCounts.starts).toBe(2)

    // If reconfigure throws, fall back to targeted restart of ONLY that resource.
    liveCounts.failReconfigure = true
    await live.configure({ mode: 'fallback' })
    expect((await live.get()).getConfig()).toEqual({ mode: 'fallback' })
    expect(liveCounts.starts).toBe(2)
    expect(liveCounts.stops).toBe(1)
    expect(siblingCounts).toEqual({ starts: 1, stops: 0 })
    expect(plainCounts.starts).toBe(2)

    // Configuring a failed resource restarts ONLY that resource (bypassing failure backoff), not siblings.
    liveCounts.failStart = true
    await live.configure({ mode: 'broken' })
    await expect(live.get()).rejects.toThrow()
    expect(manager.statuses('@example/live')).toMatchObject([
      { id: 'channel', state: 'failed', code: 'unavailable' },
    ])
    liveCounts.failStart = false
    liveCounts.failReconfigure = false
    await live.configure({ mode: 'recovered' })
    expect((await live.get()).getConfig()).toEqual({ mode: 'recovered' })
    expect(liveCounts.starts).toBe(4)
    expect(siblingCounts).toEqual({ starts: 1, stops: 0 })
    expect(plainCounts.starts).toBe(2)

    // If reconfigure throws and shutdown is unconfirmed, fail closed on ONLY that resource.
    liveCounts.failReconfigure = true
    liveCounts.unknownShutdown = true
    await live.configure({ mode: 'unconfirmed' })
    await expect(live.get()).rejects.toThrow()
    expect(manager.statuses('@example/live')).toMatchObject([
      { id: 'channel', state: 'failed', code: 'shutdown-unconfirmed' },
    ])
    expect(siblingCounts).toEqual({ starts: 1, stops: 0 })
    expect(await sibling.get()).toEqual({ kind: 'superagent', start: 1 })
  } finally {
    liveCounts.unknownShutdown = false
    await manager.close().catch(() => undefined)
  }
})

it('wires ChannelRuntime.reconfigure through registerChannel without restarting sibling resources', async () => {
  const wakes: BoundWakes = {
    async enqueue() {
      throw new Error('unbound')
    },
    async read() {
      throw new Error('unbound')
    },
  }
  const managed = new ProfileManagedResources('synthetic-row-runtime-channel-reconfigure', () => wakes)
  const stores = new Map<string, Map<string, unknown>>()
  const services = new Map<string, ServiceDef>()
  const root = new Context()
  const origins = new WeakMap<Fiber, RowOrigin>()
  root.provide('providers', { register: () => () => {} })
  root.provide('services', {
    register(def: ServiceDef) {
      services.set(def.name, def)
    },
  })
  const channelDescriptor = (id: string): ManagedServiceDescriptor => ({
    id,
    scope: 'profile',
    artifact: { kind: 'in-process' },
    healthPath: '/health',
    apiVersion: '1.0.0',
    listeners: [],
    startupTimeoutMs: 1000,
    shutdownTimeoutMs: 1000,
    requires: [],
  })
  const reconfigures: ChannelConfiguration[] = []
  let channelStarts = 0
  let siblingStarts = 0
  let provideReconfigure = true
  installProfileRuntime(
    root,
    { lookup: (fiber) => origins.get(fiber) },
    {
      managed,
      streams: { bind: () => ({ register: () => () => {} }), forward: async () => {} } as never,
      channelStateDirectory: '/tmp/agh-channel-state',
      channelScope: { home: '/tmp', profile: 'default', dataDir: '/tmp', workspace: '/tmp' },
      resolveSecret: () => 'secret',
      channelLog: { debug() {}, info() {}, warn() {}, error() {} },
      channelRuntime: async (provider, init) => {
        channelStarts++
        init.onShutdown(async () => ({ state: 'settled' }))
        init.ready()
        const runtime: ChannelRuntime = {
          status: () => ({ provider: provider.id, starts: channelStarts }),
          ...(provideReconfigure
            ? {
                async reconfigure(next) {
                  reconfigures.push(structuredClone(next))
                },
              }
            : {}),
        }
        return runtime
      },
      namespace(owner, name) {
        const key = `${owner}\0${name}`
        const map = stores.get(key) ?? new Map<string, unknown>()
        stores.set(key, map)
        return {
          get: (k) => structuredClone(map.get(k)),
          set: (k, v) => {
            map.set(k, structuredClone(v))
          },
          delete: (k) => {
            map.delete(k)
          },
          entries: () => [...map].map(([k, v]) => ({ key: k, value: structuredClone(v) })),
          transaction: (fn) => fn(),
        }
      },
      describe(packageId) {
        return {
          integrity: 'sha256-v1',
          declaredCapabilities: {
            store: true,
            network: ['*'],
            managedServices: [channelDescriptor(packageId === '@example/chat' ? 'channel' : 'sibling')],
          },
        }
      },
    },
  )
  const provider: ChannelProvider = {
    id: 'chat',
    version: '1.0.0',
    manifest: {
      id: 'chat',
      displayName: 'Chat',
      version: '1.0.0',
      connection: { modes: ['websocket'], default: 'websocket' },
      capabilities: { edit: false, card: false, thread: true, attachment: false },
      credentials: { required: [], optional: [], exposes: [] },
      limits: { textChars: 1000, cardBytes: 1000, editWindowMs: 0 },
      events: { supported: ['message'] },
    },
    create() {
      throw new Error('unused')
    },
  }
  const chatOrigin: RowOrigin = Object.freeze({
    rowId: 'ext:example.chat/main',
    packageId: '@example/chat',
    snapshotId: 's1',
    exportName: 'main',
    rowRevision: 'r1',
    trustTier: 'third-party',
    declaredProvides: [],
  })
  const siblingOrigin: RowOrigin = Object.freeze({
    rowId: 'ext:example.sibling/main',
    packageId: '@example/sibling',
    snapshotId: 's1',
    exportName: 'main',
    rowRevision: 'r1',
    trustTier: 'third-party',
    declaredProvides: [],
  })
  let channelHandle!: import('@agnes/extension-api').ProfileManagedHandle<ChannelRuntime>
  let siblingHandle!: import('@agnes/extension-api').ProfileManagedHandle<{ starts: number }>
  await root.plugin((ctx) => {
    origins.set(ctx.fiber, chatOrigin)
    channelHandle = ctx.profileRuntime.registerChannel!(provider)
  })
  await root.plugin((ctx) => {
    origins.set(ctx.fiber, siblingOrigin)
    siblingHandle = ctx.profileRuntime.register({
      id: 'sibling',
      configSchema: { type: 'object', properties: {}, additionalProperties: false },
      defaultConfig: {},
      async start(init) {
        siblingStarts++
        init.onShutdown(async () => ({ state: 'settled' }))
        init.ready()
        return { starts: siblingStarts }
      },
    })
  })
  try {
    await managed.publish()
    await channelHandle.get()
    expect(await siblingHandle.get()).toEqual({ starts: 1 })
    expect(channelStarts).toBe(1)
    expect(siblingStarts).toBe(1)

    const configure = services.get('channel.configure')!
    const nextConfig: ChannelConfiguration = {
      instances: [
        {
          id: 'bot-a',
          workspace: '/tmp',
          agent: 'default',
          credentialRefs: {},
          allowFrom: ['owner'],
          requireMention: false,
        },
      ],
    }
    const ctx = {
      admission: { approval: { answer: 'allow' }, prepared: { input: nextConfig, presentation: {} } },
      signal: new AbortController().signal,
    } as never
    await configure.handler(nextConfig as unknown as JsonValue, ctx)
    expect(reconfigures).toEqual([nextConfig])
    expect(channelStarts).toBe(1)
    expect(siblingStarts).toBe(1)

    // When a ChannelRuntime omits reconfigure, fallback restarts ONLY the channel and keeps the sibling alive.
    provideReconfigure = false
    await managed.publishResource(pluginRowSource(chatOrigin.rowId), 'channel')
    const check = services.get('channel.check')!
    expect(await check.handler({}, ctx)).toEqual({ provider: 'chat', starts: 2 })
    await configure.handler({ instances: [] }, ctx)
    expect(await check.handler({}, ctx)).toEqual({ provider: 'chat', starts: 3 })
    expect(siblingStarts).toBe(1)
  } finally {
    await managed.close().catch(() => undefined)
  }
})

it('aborts timed-out reconfigure, fences onShutdown and queued calls on underlying completion, and fails closed when hung', async () => {
  const wakes: BoundWakes = {
    async enqueue() {
      throw new Error('unbound')
    },
    async read() {
      throw new Error('unbound')
    },
  }
  const manager = new ProfileManagedResources('synthetic-reconfigure-timeout', () => wakes)
  const configSchema = {
    type: 'object' as const,
    properties: { mode: { type: 'string' as const } },
    required: ['mode' as const],
    additionalProperties: false as const,
  }
  const makeDescriptor = (
    id: string,
    startupTimeoutMs = 40,
    shutdownTimeoutMs = 300,
  ): ManagedServiceDescriptor => ({
    id,
    scope: 'profile',
    artifact: { kind: 'in-process' },
    healthPath: '/health',
    apiVersion: '1.0.0',
    listeners: [],
    startupTimeoutMs,
    shutdownTimeoutMs,
    requires: [],
  })
  let siblingStarts = 0
  let siblingStops = 0
  const sibling = manager.register({
    owner: 'plugin/sibling',
    packageId: '@example/sibling',
    integrity: 'v1',
    revision: 'r1',
    store: storage().store,
    assert() {},
    descriptor: makeDescriptor('sibling', 1000, 1000),
    definition: {
      id: 'sibling',
      configSchema,
      defaultConfig: { mode: 'init' },
      async start(init) {
        siblingStarts++
        init.onShutdown(async () => {
          siblingStops++
          return { state: 'settled' }
        })
        init.ready()
        return 'ok'
      },
    },
  })

  // Case 1: reconfigure times out, receives abort, finishes shortly after; onShutdown waits for it
  // and a queued configure neither runs concurrently nor triggers a redundant double restart.
  let starts = 0
  let activeReconfigures = 0
  let maxConcurrentReconfigures = 0
  let reconfigureSettled = false
  let shutdownSawSettled = false
  let abortReason: unknown
  let enteredReconfigure!: () => void
  const entered = new Promise<void>((resolve) => {
    enteredReconfigure = resolve
  })
  const slow = manager.register({
    owner: 'plugin/slow',
    packageId: '@example/slow',
    integrity: 'v1',
    revision: 'r1',
    store: storage().store,
    assert() {},
    descriptor: makeDescriptor('channel', 40, 500),
    definition: {
      id: 'channel',
      configSchema,
      defaultConfig: { mode: 'v1' },
      async start(init) {
        starts++
        const booted = structuredClone(init.config)
        init.onShutdown(async () => {
          shutdownSawSettled = reconfigureSettled
          return { state: 'settled' }
        })
        init.ready()
        return { start: starts, booted }
      },
      async reconfigure(_instance, _config, signal) {
        activeReconfigures++
        maxConcurrentReconfigures = Math.max(maxConcurrentReconfigures, activeReconfigures)
        enteredReconfigure()
        try {
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                abortReason = signal.reason
                setTimeout(resolve, 25)
              },
              { once: true },
            )
          })
          reconfigureSettled = true
        } finally {
          activeReconfigures--
        }
      },
    },
  })

  // Case 2: reconfigure ignores abort and remains hung past shutdownTimeoutMs -> shutdown-unconfirmed, no twin!
  let hungStarts = 0
  let hungSignalAborted = false
  let releaseHung!: () => void
  const hungGate = new Promise<void>((resolve) => {
    releaseHung = resolve
  })
  const hung = manager.register({
    owner: 'plugin/hung',
    packageId: '@example/hung',
    integrity: 'v1',
    revision: 'r1',
    store: storage().store,
    assert() {},
    descriptor: makeDescriptor('channel', 30, 50),
    definition: {
      id: 'channel',
      configSchema,
      defaultConfig: { mode: 'v1' },
      async start(init) {
        hungStarts++
        init.onShutdown(async () => ({ state: 'settled' }))
        init.ready()
        return hungStarts
      },
      async reconfigure(_instance, _config, signal) {
        signal.addEventListener('abort', () => {
          hungSignalAborted = true
        })
        await hungGate
      },
    },
  })

  try {
    await manager.publish()
    await Promise.all([sibling.get(), slow.get(), hung.get()])

    const first = slow.configure({ mode: 'v2' })
    await entered
    const queued = slow.configure({ mode: 'v3' })
    await Promise.all([first, queued])
    expect(abortReason).toBe('reconfigure-timeout')
    expect(shutdownSawSettled).toBe(true)
    expect(maxConcurrentReconfigures).toBe(1)
    expect(await slow.get()).toEqual({ start: 2, booted: { mode: 'v3' } })
    expect(starts).toBe(2)
    expect(siblingStarts).toBe(1)
    expect(siblingStops).toBe(0)

    await hung.configure({ mode: 'hung' })
    expect(hungSignalAborted).toBe(true)
    await expect(hung.get()).rejects.toThrow()
    expect(manager.statuses('@example/hung')).toMatchObject([
      { id: 'channel', state: 'failed', code: 'shutdown-unconfirmed' },
    ])
    expect(hungStarts).toBe(1)
    expect(siblingStarts).toBe(1)
    expect(siblingStops).toBe(0)

    // Calling configure() on a shutdown-unconfirmed slot refuses starting a twin.
    await hung.configure({ mode: 'still-unconfirmed' })
    await expect(hung.get()).rejects.toThrow()
    expect(manager.statuses('@example/hung')).toMatchObject([
      { id: 'channel', state: 'failed', code: 'shutdown-unconfirmed' },
    ])
    expect(hungStarts).toBe(1)
    expect(siblingStarts).toBe(1)
  } finally {
    releaseHung()
    await manager.close().catch(() => undefined)
  }
})

it('fences in-flight reconfigure against successor manager takeover, activation revocation, and close', async () => {
  const wakes: BoundWakes = {
    async enqueue() {
      throw new Error('unbound')
    },
    async read() {
      throw new Error('unbound')
    },
  }
  const configSchema = {
    type: 'object' as const,
    properties: { mode: { type: 'string' as const } },
    required: ['mode' as const],
    additionalProperties: false as const,
  }
  const descriptor: ManagedServiceDescriptor = {
    id: 'channel',
    scope: 'profile',
    artifact: { kind: 'in-process' },
    healthPath: '/health',
    apiVersion: '1.0.0',
    listeners: [],
    startupTimeoutMs: 1000,
    shutdownTimeoutMs: 1000,
    requires: [],
  }

  // Sub-case 1: successor manager takes over while old manager's reconfigure is in flight.
  const key = 'synthetic-reconfigure-takeover'
  const one = new ProfileManagedResources(key, () => wakes)
  const two = new ProfileManagedResources(key, () => wakes)
  const shared = storage()
  let releaseOne!: () => void
  let enteredOne!: () => void
  const gateOne = new Promise<void>((resolve) => {
    releaseOne = resolve
  })
  const startedOne = new Promise<void>((resolve) => {
    enteredOne = resolve
  })
  let twoStarts = 0
  let twoStops = 0
  const h1 = one.register({
    owner: 'plugin/chat',
    packageId: '@example/chat',
    integrity: 'v1',
    revision: 'r1',
    store: shared.store,
    assert() {},
    descriptor,
    definition: {
      id: 'channel',
      configSchema,
      defaultConfig: { mode: 'v1' },
      async start(init) {
        init.onShutdown(async () => ({ state: 'settled' }))
        init.ready()
        return 'one'
      },
      async reconfigure() {
        enteredOne()
        await gateOne
        throw new Error('late-failure-after-takeover')
      },
    },
  })
  const h2 = two.register({
    owner: 'plugin/chat',
    packageId: '@example/chat',
    integrity: 'v2',
    revision: 'r2',
    store: shared.store,
    assert() {},
    descriptor,
    definition: {
      id: 'channel',
      configSchema,
      defaultConfig: { mode: 'v1' },
      async start(init) {
        twoStarts++
        init.onShutdown(async () => {
          twoStops++
          return { state: 'settled' }
        })
        init.ready()
        return 'two'
      },
    },
  })
  try {
    await one.publish()
    expect(await h1.get()).toBe('one')
    const racing = h1.configure({ mode: 'stale' })
    await startedOne
    const takeover = two.publish()
    releaseOne()
    await takeover
    await expect(racing).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    expect(await h2.get()).toBe('two')
    expect(twoStarts).toBe(1)
    expect(twoStops).toBe(0)
  } finally {
    releaseOne()
    await one.close().catch(() => undefined)
    await two.close().catch(() => undefined)
  }

  // Sub-case 2: activation revocation and close while reconfigure is in flight.
  for (const mode of ['revoked', 'closed'] as const) {
    let active = true
    const m = new ProfileManagedResources(
      `synthetic-reconfigure-${mode}`,
      () => wakes,
      () => active,
    )
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const seen = new Promise<void>((resolve) => {
      entered = resolve
    })
    let starts = 0
    const h = m.register({
      owner: 'plugin/chat',
      packageId: '@example/chat',
      integrity: 'v1',
      revision: 'r1',
      store: storage().store,
      assert() {},
      descriptor,
      definition: {
        id: 'channel',
        configSchema,
        defaultConfig: { mode: 'v1' },
        async start(init) {
          starts++
          init.onShutdown(async () => ({ state: 'settled' }))
          init.ready()
          return starts
        },
        async reconfigure() {
          entered()
          await gate
        },
      },
    })
    try {
      await m.publish()
      expect(await h.get()).toBe(1)
      const configuring = h.configure({ mode: 'v2' })
      await seen
      if (mode === 'revoked') {
        active = false
        release()
      } else {
        const closing = m.close()
        release()
        await closing
      }
      await expect(configuring).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
      expect(starts).toBe(1)
    } finally {
      release()
      await m.close().catch(() => undefined)
    }
  }
})

it('does not restart an unrelated failed sibling past FAILED_RESTART_BACKOFF_MS during targeted configure, and skips redundant fallback when successor already serves latest config', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const wakes: BoundWakes = {
    async enqueue() {
      throw new Error('unbound')
    },
    async read() {
      throw new Error('unbound')
    },
  }
  const manager = new ProfileManagedResources('synthetic-targeted-backoff-and-latest', () => wakes)
  const configSchema = {
    type: 'object' as const,
    properties: { mode: { type: 'string' as const } },
    required: ['mode' as const],
    additionalProperties: false as const,
  }
  const makeDescriptor = (id: string): ManagedServiceDescriptor => ({
    id,
    scope: 'profile',
    artifact: { kind: 'in-process' },
    healthPath: '/health',
    apiVersion: '1.0.0',
    listeners: [],
    startupTimeoutMs: 1000,
    shutdownTimeoutMs: 1000,
    requires: [],
  })
  let flakyStarts = 0
  const flaky = manager.register({
    owner: 'plugin/flaky',
    packageId: '@example/flaky',
    integrity: 'v1',
    revision: 'r1',
    store: storage().store,
    assert() {},
    descriptor: makeDescriptor('channel'),
    definition: {
      id: 'channel',
      configSchema,
      defaultConfig: { mode: 'init' },
      async start(init) {
        flakyStarts++
        init.onShutdown(async () => ({ state: 'settled' }))
        throw new Error('persistent-failure')
      },
    },
  })
  let plainStarts = 0
  const plain = manager.register({
    owner: 'plugin/plain',
    packageId: '@example/plain',
    integrity: 'v1',
    revision: 'r1',
    store: storage().store,
    assert() {},
    descriptor: makeDescriptor('channel'),
    definition: {
      id: 'channel',
      configSchema,
      defaultConfig: { mode: 'v1' },
      async start(init) {
        plainStarts++
        init.onShutdown(async () => ({ state: 'settled' }))
        init.ready()
        return { start: plainStarts, config: structuredClone(init.config) }
      },
    },
  })
  let liveStarts = 0
  let enteredFirst!: () => void
  let releaseFirst!: () => void
  const firstEntered = new Promise<void>((resolve) => {
    enteredFirst = resolve
  })
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const live = manager.register({
    owner: 'plugin/live',
    packageId: '@example/live',
    integrity: 'v1',
    revision: 'r1',
    store: storage().store,
    assert() {},
    descriptor: makeDescriptor('channel'),
    definition: {
      id: 'channel',
      configSchema,
      defaultConfig: { mode: 'v0' },
      async start(init) {
        liveStarts++
        init.onShutdown(async () => ({ state: 'settled' }))
        init.ready()
        return { start: liveStarts, booted: structuredClone(init.config) }
      },
      async reconfigure(_instance, config) {
        if ((config as { mode: string }).mode === 'v1') {
          enteredFirst()
          await firstGate
          throw new Error('stale-v1-aborted')
        }
      },
    },
  })

  try {
    await manager.publish()
    await expect(flaky.get()).rejects.toThrow()
    expect(await plain.get()).toEqual({ start: 1, config: { mode: 'v1' } })
    expect(await live.get()).toEqual({ start: 1, booted: { mode: 'v0' } })
    expect(flakyStarts).toBe(1)

    // Advance past FAILED_RESTART_BACKOFF_MS; configuring `plain` must NOT restart unrelated failed `flaky`.
    vi.setSystemTime(Date.now() + FAILED_RESTART_BACKOFF_MS + 5_000)
    await plain.configure({ mode: 'v2' })
    expect(await plain.get()).toEqual({ start: 2, config: { mode: 'v2' } })
    expect(flakyStarts).toBe(1)
    expect(manager.statuses('@example/flaky')).toMatchObject([
      { id: 'channel', state: 'failed', code: 'unavailable' },
    ])

    // Stale configure(v1) racing with configure(v2) + reload: once successor boots with v2 (latest),
    // neither configure(v1) nor configure(v2) triggers a redundant restart.
    const c1 = live.configure({ mode: 'v1' })
    await firstEntered
    const c2 = live.configure({ mode: 'v2' })
    const reload = manager.publishResource('plugin/live', 'channel')
    releaseFirst()
    await Promise.all([c1, c2, reload])
    expect(await live.get()).toEqual({ start: 2, booted: { mode: 'v2' } })
    expect(liveStarts).toBe(2)
    expect(flakyStarts).toBe(1)
  } finally {
    releaseFirst()
    await manager.close().catch(() => undefined)
    vi.useRealTimers()
  }
})
