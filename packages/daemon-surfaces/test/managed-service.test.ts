import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ProcessIdentity } from '@agnes/host'
import type { ManagedServiceReady } from '@agnes/protocol'
import { createPrivateDirectorySync } from '@agnes/system-node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { acquireManagedLease } from '../src/managed/lease.js'
import { allocateManagedListeners } from '../src/managed/listeners.js'
import { createManagedServiceSupervisor, type ReviewedManagedService } from '../src/managed/supervisor.js'
import type { SurfaceExit, SurfaceRuntimeHandle } from '../src/surfaces/types.js'

const directories: string[] = []
const running: ReturnType<typeof createManagedServiceSupervisor>[] = []
afterEach(async () => {
  for (const s of running.splice(0)) await s.close().catch(() => undefined)
  vi.useRealTimers()
  for (const d of directories.splice(0)) rmSync(d, { recursive: true, force: true })
})
function directory() {
  const d = mkdtempSync(join(tmpdir(), 'agh-managed-unit-'))
  directories.push(d)
  const privateDirectory = join(d, 'private')
  createPrivateDirectorySync(privateDirectory)
  return privateDirectory
}
const selector = { profileId: 'one', owner: 'sample/plugin', serviceId: 'sample' }
function fixture(
  options: {
    shutdown?: 'settled' | 'unknown'
    stuck?: boolean
    conflict?: boolean
    fixed?: boolean
    directory?: string
    processIdentity?: (pid: number) => Promise<ProcessIdentity>
    healthIntervalMs?: number | 'default'
    healthResponse?: (proof: ManagedServiceReady) => unknown
  } = {},
) {
  let revision = 'sha256-one',
    activationId = 'active-one',
    spawns = 0,
    stopped = 0
  let packageId = '@sample/plugin'
  const abort = new AbortController()
  const endpoints = new Map<
    number,
    { incarnation: string; listeners: readonly string[]; apiVersion: string; healthy: boolean }
  >()
  const events: string[] = []
  const crashes: Array<() => void> = []
  const allocations: Awaited<ReturnType<typeof allocateManagedListeners>>[] = []
  const healthRequests: { at: number; port: number; signal: AbortSignal }[] = []
  const descriptor: ReviewedManagedService['descriptor'] = {
    id: 'sample',
    scope: 'profile',
    artifact: { kind: 'node', entry: './dist/server.mjs' },
    healthPath: '/health',
    listeners: [{ name: 'device', host: '127.0.0.1', port: options.fixed ? 4180 : 'auto' }],
    startupTimeoutMs: 100,
    shutdownTimeoutMs: 100,
    apiVersion: '1.0.0',
    requires: [],
  }
  let rejectResolution = false
  const supervisor = createManagedServiceSupervisor({
    installationId: 'installation',
    directory: options.directory ?? directory(),
    processIdentity: options.processIdentity ?? (async () => ({ state: 'alive', startId: 'boot:child' })),
    ...(options.healthIntervalMs === 'default' ? {} : { healthIntervalMs: options.healthIntervalMs ?? 100 }),
    async resolve(s) {
      if (rejectResolution) throw new Error('disabled')
      return {
        owner: s.owner,
        profileId: s.profileId,
        packageId,
        revision,
        activationId,
        descriptor,
        artifact: { entry: '/synthetic/dist/server.mjs', cwd: '/synthetic' },
        signal: abort.signal,
        assertCurrent() {
          if (abort.signal.aborted) throw new Error('disabled')
        },
      }
    },
    async allocateListeners(d) {
      const listeners = Object.fromEntries(
        d.listeners.map((l) => [
          l.name,
          { host: '127.0.0.1' as const, port: l.port === 'auto' ? 32000 + spawns : l.port },
        ]),
      )
      allocations.push(listeners)
      return listeners
    },
    runtime(binding, init) {
      return {
        kind: 'fake',
        start(input) {
          spawns++
          events.push(`start:${binding.revision}`)
          let settle!: (exit: SurfaceExit) => void
          const exited = new Promise<SurfaceExit>((resolve) => {
            settle = resolve
          })
          crashes.push(() => settle({ code: 1, signal: null }))
          const port = 33000 + spawns
          endpoints.set(port, {
            incarnation: init.incarnation,
            listeners: Object.keys(init.listeners),
            apiVersion: binding.descriptor.apiVersion,
            healthy: true,
          })
          if (options.conflict) queueMicrotask(() => settle({ code: 98, signal: null }))
          const handle: SurfaceRuntimeHandle = {
            pid: 42,
            sourceId: input.surface.instance.sourceId,
            endpoint: { host: '127.0.0.1', port, healthPath: '/health' },
            exited,
            probe: async () => true,
            terminate() {
              events.push(`stop:${binding.revision}`)
              if (!options.stuck) {
                stopped++
                settle({ code: 0, signal: null })
              }
            },
            kill() {
              if (!options.stuck) settle({ code: null, signal: 'SIGKILL' })
            },
            cleanup() {},
          }
          return handle
        },
      }
    },
    async request(endpoint, incarnation, path, signal) {
      if (path === '/_agnes/managed/shutdown') return { incarnation, state: options.shutdown ?? 'settled' }
      healthRequests.push({ at: Date.now(), port: endpoint.port, signal })
      const ready = endpoints.get(endpoint.port)
      if (!ready?.healthy || options.conflict) throw new Error('unhealthy')
      const proof: ManagedServiceReady = {
        incarnation: ready.incarnation,
        apiVersion: ready.apiVersion,
        listeners: [...ready.listeners],
        storageReady: true,
        shutdownReady: true,
      }
      return options.healthResponse ? options.healthResponse(proof) : proof
    },
  })
  running.push(supervisor)
  return {
    supervisor,
    abort,
    events,
    descriptor,
    allocations,
    healthRequests,
    get spawns() {
      return spawns
    },
    get stopped() {
      return stopped
    },
    revision(value: string) {
      revision = value
    },
    setPackage(value: string) {
      packageId = value
    },
    activate() {
      activationId = 'active-two'
    },
    disable() {
      rejectResolution = true
    },
    unhealthy() {
      for (const e of endpoints.values()) e.healthy = false
    },
    crash(index: number) {
      crashes[index]?.()
    },
  }
}
describe('managed service supervisor', () => {
  it('shares one ready instance across generations and refuses other profiles and API majors', async () => {
    const f = fixture()
    const [a, b] = await Promise.all([f.supervisor.ensure(selector, 1), f.supervisor.ensure(selector, 1)])
    expect(a.state).toBe('ready')
    expect(b.instanceId).toBe(a.instanceId)
    expect(f.spawns).toBe(1)
    expect(await f.supervisor.ensure(selector)).toEqual(a)
    const connection = await f.supervisor.withInstance(selector, 1, async (value) => value)
    expect(connection.instanceId).toBe(a.instanceId)
    expect(connection.endpoint.host).toBe('127.0.0.1')
    expect(JSON.stringify(a)).not.toContain(connection.incarnation)
    await expect(f.supervisor.withInstance(selector, 2, async () => true)).rejects.toThrow('REFUSED')

    await expect(f.supervisor.ensure(selector, 2)).rejects.toThrow('REFUSED')
    const other = await f.supervisor.ensure({ ...selector, profileId: 'two' })
    expect(other.state).toBe('ready')
    expect(other.instanceId).not.toBe(a.instanceId)
    expect(f.spawns).toBe(2)
    await f.supervisor.stop(selector)
    expect(f.supervisor.signal(selector).aborted).toBe(true)
    expect(f.supervisor.status({ ...selector, profileId: 'two' })?.state).toBe('ready')
    const otherSignal = f.supervisor.signal({ ...selector, profileId: 'two' })
    f.crash(1)
    await Promise.resolve()
    await Promise.resolve()
    expect(otherSignal.aborted).toBe(true)
    expect(f.spawns).toBe(2)
    f.setPackage('@other/plugin')
    const isolatedPackage = await f.supervisor.ensure(selector)
    expect(isolatedPackage.instanceId).not.toBe(a.instanceId)
    expect(f.spawns).toBe(3)
  })
  it.each([
    { name: 'wrong incarnation', changes: { incarnation: 'different-instance' } },
    { name: 'wrong API version', changes: { apiVersion: '1.0.1' } },
    { name: 'duplicate listener', changes: { listeners: ['device', 'device'] } },
    { name: 'missing listener', changes: { listeners: ['device'] } },
    { name: 'extra listener', changes: { listeners: ['web', 'device', 'extra'] } },
    { name: 'incorrect listener', changes: { listeners: ['device', 'other'] } },
    { name: 'storage unavailable', changes: { storageReady: false } },
    { name: 'shutdown handler unavailable', changes: { shutdownReady: false } },
  ])('fails closed on a ready proof with $name during startup and monitoring', async ({ changes }) => {
    vi.useFakeTimers()
    let invalid = true
    const f = fixture({
      healthResponse: (proof) => ({
        ...proof,
        listeners: [...proof.listeners].reverse(),
        ...(invalid && changes),
      }),
    })
    f.descriptor.listeners.push({ name: 'web', host: '127.0.0.1', port: 'auto' })
    const pending = f.supervisor.ensure(selector)
    await vi.advanceTimersByTimeAsync(100)
    expect(await pending).toMatchObject({ state: 'failed' })
    expect(f.spawns).toBe(1)
    invalid = false
    expect(await f.supervisor.ensure(selector)).toMatchObject({ state: 'ready' })
    const signal = f.supervisor.signal(selector)
    await vi.advanceTimersByTimeAsync(100)
    expect(signal.aborted).toBe(false)
    invalid = true
    await vi.advanceTimersByTimeAsync(100)
    expect(signal.aborted).toBe(true)
    expect(f.supervisor.status(selector)).toMatchObject({ state: 'failed', reason: 'health-failed' })
  })
  it('bounds auto-port retries without restoring old code', async () => {
    vi.useFakeTimers()
    const auto = fixture({ conflict: true })
    const a = await auto.supervisor.ensure(selector)
    expect(a).toMatchObject({ state: 'failed', reason: 'port-in-use' })
    expect(auto.spawns).toBe(3)
    const fixed = fixture({ conflict: true, fixed: true })
    expect(await fixed.supervisor.ensure(selector)).toMatchObject({ state: 'failed', reason: 'port-in-use' })
    expect(fixed.spawns).toBe(1)
  })
  it('uses the listener names captured before startup for subsequent proof checks', async () => {
    vi.useFakeTimers()
    let reportExtra = false
    const f = fixture({
      healthResponse: (proof) => ({
        ...proof,
        listeners: reportExtra ? [...proof.listeners, 'extra'] : proof.listeners,
      }),
    })
    expect(await f.supervisor.ensure(selector)).toMatchObject({ state: 'ready' })
    const signal = f.supervisor.signal(selector)
    const [listeners] = f.allocations
    if (!listeners) throw new Error('missing listener allocation')
    listeners.extra = { host: '127.0.0.1', port: 32001 }
    await vi.advanceTimersByTimeAsync(100)
    expect(signal.aborted).toBe(false)
    reportExtra = true
    await vi.advanceTimersByTimeAsync(100)
    expect(signal.aborted).toBe(true)
    expect(f.supervisor.status(selector)).toMatchObject({ state: 'failed', reason: 'health-failed' })
  })
  it.each([1, 10, 50])('spreads default probes across 60 cycles for %i ready services', async (count) => {
    vi.useFakeTimers()
    let measuring = false
    let active = 0
    let peak = 0
    const f = fixture({
      healthIntervalMs: 'default',
      async healthResponse(proof) {
        if (measuring) {
          peak = Math.max(peak, ++active)
          await new Promise<void>((resolve) => setTimeout(resolve, 1))
          active--
        }
        return proof
      },
    })
    const selectors = Array.from({ length: count }, (_, i) => ({ ...selector, profileId: `profile-${i}` }))
    const ready = await Promise.all(selectors.map((s) => f.supervisor.ensure(s)))
    expect(ready.every((status) => status.state === 'ready')).toBe(true)
    expect(f.healthRequests).toHaveLength(count)
    f.healthRequests.length = 0
    measuring = true
    await vi.advanceTimersByTimeAsync(100)
    expect(f.healthRequests).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(900)
    expect(f.healthRequests).toHaveLength(count)
    await vi.advanceTimersByTimeAsync(59_000)
    expect(f.healthRequests).toHaveLength(count * 60)
    const previous = new Map<number, number>()
    const periods = new Set<number>()
    for (const { at, port } of f.healthRequests) {
      const last = previous.get(port)
      if (last !== undefined) periods.add(at - last)
      previous.set(port, at)
    }
    expect(previous.size).toBe(count)
    expect(periods).toEqual(new Set([1000]))
    expect(peak, `${f.healthRequests.length} probes in 60 cycles`).toBe(1)
    await f.supervisor.close()
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.healthRequests).toHaveLength(count * 60)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('uses a full first period for each service with an explicit 1000 ms interval', async () => {
    vi.useFakeTimers()
    const f = fixture({ healthIntervalMs: 1000 })
    await Promise.all([f.supervisor.ensure(selector), f.supervisor.ensure({ ...selector, profileId: 'two' })])
    f.healthRequests.length = 0
    await vi.advanceTimersByTimeAsync(999)
    expect(f.healthRequests).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.healthRequests).toHaveLength(2)
  })
  it('keeps explicit cadence, skips overlapping probes and permits retry after a held request times out', async () => {
    vi.useFakeTimers()
    let hold = false
    const f = fixture({
      healthIntervalMs: 100,
      healthResponse: (proof) => (hold ? new Promise<never>(() => {}) : proof),
    })
    expect(await f.supervisor.ensure(selector)).toMatchObject({ state: 'ready' })
    const signal = f.supervisor.signal(selector)
    f.healthRequests.length = 0
    await vi.advanceTimersByTimeAsync(99)
    expect(f.healthRequests).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.healthRequests).toHaveLength(1)
    hold = true
    await vi.advanceTimersByTimeAsync(100)
    expect(f.healthRequests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(999)
    expect(f.healthRequests).toHaveLength(2)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.healthRequests[1]?.signal.aborted).toBe(true)
    expect(signal.aborted).toBe(true)
    expect(f.supervisor.status(selector)).toMatchObject({ state: 'failed', reason: 'health-failed' })
    expect(vi.getTimerCount()).toBe(0)
    hold = false
    expect(await f.supervisor.ensure(selector)).toMatchObject({ state: 'ready' })
    await vi.advanceTimersByTimeAsync(100)
    expect(f.healthRequests).toHaveLength(4)
    expect(f.spawns).toBe(2)
  })
  it.each(['stop', 'close', 'upgrade', 'revoke'] as const)(
    'cleans up the first probe or an in-flight probe on %s',
    async (action) => {
      vi.useFakeTimers()
      for (const inFlight of [false, true]) {
        let reply: (() => void) | undefined
        let hold = false
        const f = fixture({
          healthIntervalMs: 'default',
          healthResponse: (proof) => {
            if (!hold) return proof
            return new Promise((resolve) => {
              reply = () => resolve({ ...proof, listeners: [] })
            })
          },
        })
        await f.supervisor.ensure(selector)
        const old = await f.supervisor.withInstance(selector, 1, (connection) => connection)
        f.healthRequests.length = 0
        if (inFlight) {
          hold = true
          await vi.advanceTimersByTimeAsync(1000)
          expect(f.healthRequests).toHaveLength(1)
        }
        hold = false
        if (action === 'close') await f.supervisor.close()
        if (action === 'stop') await f.supervisor.stop(selector)
        if (action === 'revoke') {
          f.disable()
          f.abort.abort()
          await vi.advanceTimersByTimeAsync(0)
          await expect(f.supervisor.ensure(selector)).rejects.toThrow('REFUSED')
        }
        if (action === 'upgrade') {
          f.revision('sha256-two')
          expect(await f.supervisor.ensure(selector)).toMatchObject({
            state: 'ready',
            revision: 'sha256-two',
          })
          const next = await f.supervisor.withInstance(selector, 1, (connection) => connection)
          expect(next.incarnation).not.toBe(old.incarnation)
        }
        expect(old.signal.aborted).toBe(true)
        if (inFlight) {
          expect(f.healthRequests[0]?.signal.aborted).toBe(true)
          if (!reply) throw new Error('missing in-flight probe')
          reply()
        }
        await vi.advanceTimersByTimeAsync(2000)
        expect(f.healthRequests.filter(({ port }) => port === old.endpoint.port)).toHaveLength(
          Number(inFlight),
        )
        if (action === 'upgrade') {
          expect(f.supervisor.signal(selector).aborted).toBe(false)
          expect(f.supervisor.status(selector)).toMatchObject({ state: 'ready', revision: 'sha256-two' })
        } else {
          expect(f.supervisor.status(selector)).toMatchObject({ state: 'stopped' })
          expect(vi.getTimerCount()).toBe(0)
        }
        await f.supervisor.close()
      }
    },
  )
  it('preempts a pending readiness proof without starting a health monitor', async () => {
    vi.useFakeTimers()
    let reply: (() => void) | undefined
    const f = fixture({
      healthIntervalMs: 'default',
      healthResponse: (proof) =>
        new Promise((resolve) => {
          reply = () => resolve(proof)
        }),
    })
    const starting = f.supervisor.ensure(selector)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.supervisor.status(selector)).toMatchObject({ state: 'starting' })
    expect(f.healthRequests).toHaveLength(1)
    await f.supervisor.stop(selector)
    expect(await starting).toMatchObject({ state: 'failed' })
    expect(f.healthRequests[0]?.signal.aborted).toBe(true)
    if (!reply) throw new Error('missing readiness probe')
    reply()
    await vi.advanceTimersByTimeAsync(2000)
    expect(f.healthRequests).toHaveLength(1)
    expect(f.supervisor.signal(selector).aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('cold upgrades terminate first, expose unknown settlement and never restart old work', async () => {
    const f = fixture({ shutdown: 'unknown' })
    await f.supervisor.ensure(selector)
    f.revision('sha256-two')
    const next = await f.supervisor.ensure(selector)
    expect(next).toMatchObject({ state: 'ready', revision: 'sha256-two' })
    expect(f.events).toEqual(['start:sha256-one', 'stop:sha256-one', 'start:sha256-two'])
    f.disable()
    f.abort.abort()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await f.supervisor.stop(selector)
    expect(f.supervisor.status(selector)).toMatchObject({ state: 'stopped', reason: 'shutdown-unconfirmed' })
    await expect(f.supervisor.ensure(selector)).rejects.toThrow('REFUSED')
    expect(f.spawns).toBe(2)
  })
  it('revokes live authority when health fails and retains failed cleanup as visible unknown', async () => {
    vi.useFakeTimers()
    const f = fixture({ stuck: true })
    await f.supervisor.ensure(selector)
    const signal = f.supervisor.signal(selector)
    f.unhealthy()
    await vi.advanceTimersByTimeAsync(2200)
    expect(signal.aborted).toBe(true)
    expect(f.supervisor.status(selector)).toMatchObject({ state: 'failed', reason: 'shutdown-unconfirmed' })
    f.revision('sha256-two')
    await expect(f.supervisor.ensure(selector)).rejects.toThrow('SHUTDOWN_UNCONFIRMED')
    expect(f.spawns).toBe(1)
  })
  it('reports a busy fixed listener without disturbing its owner and allocates distinct automatic listeners', async () => {
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const address = blocker.address()
    if (!address || typeof address === 'string') throw new Error('missing port')
    const f = fixture()
    try {
      await expect(
        allocateManagedListeners({
          ...f.descriptor,
          listeners: [{ name: 'device', host: '127.0.0.1', port: address.port }],
        }),
      ).rejects.toThrow('PORT_IN_USE')
      expect(blocker.listening).toBe(true)
      const ports = await allocateManagedListeners({
        ...f.descriptor,
        listeners: [
          { name: 'one', host: '127.0.0.1', port: 'auto' },
          { name: 'two', host: '127.0.0.1', port: 'auto' },
        ],
      })
      expect(ports.one?.host).toBe('127.0.0.1')
      expect(ports.one?.port).not.toBe(ports.two?.port)
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })

  it('serializes independent supervisors with kernel leases and preserves crash uncertainty', () => {
    const d = directory(),
      one = acquireManagedLease(d, 'same-profile-owner-service')
    one.record('active')
    one.recordOwner(42, 'boot:original')
    expect(() => acquireManagedLease(d, 'same-profile-owner-service')).toThrow('BUSY')
    const isolated = acquireManagedLease(d, 'other-profile-owner-service')
    isolated.record('stopped')
    isolated.release()
    one.release()
    const recovered = acquireManagedLease(d, 'same-profile-owner-service')
    expect(recovered.previous).toBe('active')
    expect(recovered.owner()).toEqual({ pid: 42, startId: 'boot:original' })
    recovered.record('active')
    expect(recovered.owner()).toBeUndefined()
    recovered.record('stopped')
    recovered.release()
  })

  it('keeps one instance row and rebuilds a lease file left by the three-table layout', () => {
    const d = directory()
    const key = 'legacy-layout-service'
    const first = acquireManagedLease(d, key)
    first.record('active')
    first.release()
    const file = join(d, `${first.id}.db`)
    const inventory = () => {
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        return {
          tables: db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all(),
          columns: (db.prepare('PRAGMA table_info(instance)').all() as Array<{ name: string }>).map(
            (c) => c.name,
          ),
        }
      } finally {
        db.close()
      }
    }
    expect(inventory()).toEqual({
      tables: [{ name: 'instance' }],
      columns: ['id', 'state', 'pid', 'start_id'],
    })
    const legacy = new DatabaseSync(file)
    legacy.exec(`DROP TABLE instance;
      CREATE TABLE instance (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL);
      CREATE TABLE process_owner (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL, start_id TEXT);
      CREATE TABLE diagnostics (seq INTEGER PRIMARY KEY, reason TEXT NOT NULL);
      INSERT INTO instance VALUES (1, 'stopped');
      INSERT INTO process_owner VALUES (1, 42, 'boot:old');
      INSERT INTO diagnostics (reason) VALUES ('health-failed');`)
    legacy.close()
    const rebuilt = acquireManagedLease(d, key)
    expect(rebuilt.previous).toBeUndefined()
    expect(rebuilt.owner()).toBeUndefined()
    rebuilt.release()
    expect(inventory()).toEqual({
      tables: [{ name: 'instance' }],
      columns: ['id', 'state', 'pid', 'start_id'],
    })
  })
  it.each([
    { name: 'dead child', state: 'active', startId: 'boot:child', found: { state: 'dead' }, recover: true },
    {
      name: 'dead child after failed cleanup',
      state: 'unknown',
      startId: 'boot:child',
      found: { state: 'dead' },
      recover: true,
    },
    {
      name: 'PID reused',
      state: 'active',
      startId: 'boot:old',
      found: { state: 'alive', startId: 'boot:child' },
      recover: true,
    },
    {
      name: 'old process still alive',
      state: 'active',
      startId: 'boot:child',
      found: { state: 'alive', startId: 'boot:child' },
      recover: false,
    },
    {
      name: 'identity ambiguous',
      state: 'unknown',
      startId: 'boot:child',
      found: { state: 'unknown', reason: 'permission' },
      recover: false,
    },
    {
      name: 'no recorded identity',
      state: 'active',
      startId: null,
      found: { state: 'dead' },
      recover: false,
    },
    {
      name: 'malformed identity',
      state: 'active',
      startId: 'boot:child',
      found: { state: 'alive', startId: '' },
      recover: false,
    },
    { name: 'probe failed', state: 'active', startId: 'boot:child', found: null, recover: false },
  ] as const)(
    'restarts only after proving the previous process gone: $name',
    async ({ state, startId, found, recover }) => {
      const d = directory()
      const key = JSON.stringify(['installation', 'one', '@sample/plugin', 'sample'])
      const old = acquireManagedLease(d, key)
      old.record(state)
      old.recordOwner(42, startId)
      old.release() // Simulates kernel lock release on daemon crash; the durable marker survives.
      const f = fixture({
        directory: d,
        processIdentity: async () => {
          if (!found) throw new Error('identity unavailable')
          return found
        },
      })
      if (recover) {
        expect(await f.supervisor.ensure(selector)).toMatchObject({ state: 'ready' })
        await f.supervisor.close()
        const restarted = fixture({ directory: d })
        expect(await restarted.supervisor.ensure(selector)).toMatchObject({ state: 'ready' })
      } else {
        await expect(f.supervisor.ensure(selector)).rejects.toThrow('SHUTDOWN_UNCONFIRMED')
        expect(f.spawns).toBe(0)
        const retained = acquireManagedLease(d, key)
        expect(retained.previous).toBe(state)
        retained.release()
      }
    },
  )
  it('disable during asynchronous resolution cannot start a late instance', async () => {
    let resolve!: (binding: ReviewedManagedService) => void
    const binding: ReviewedManagedService = {
      owner: selector.owner,
      profileId: selector.profileId,
      packageId: '@sample/plugin',
      revision: 'sha256-one',
      activationId: 'one',
      descriptor: {
        id: 'sample',
        scope: 'profile',
        artifact: { kind: 'node', entry: './dist/server.mjs' },
        healthPath: '/health',
        listeners: [],
        startupTimeoutMs: 100,
        shutdownTimeoutMs: 100,
        apiVersion: '1.0.0',
        requires: [],
      },
      artifact: { entry: '/synthetic/dist/server.mjs', cwd: '/synthetic' },
      signal: new AbortController().signal,
      assertCurrent() {},
    }
    const s = createManagedServiceSupervisor({
      installationId: 'installation',
      directory: directory(),
      resolve: () =>
        new Promise((r) => {
          resolve = r
        }),
    })
    running.push(s)
    const start = s.ensure(selector)
    const failure = expect(start).rejects.toThrow()
    const stopping = s.stop(selector)
    resolve(binding)
    await failure
    await stopping
    expect(s.status(selector)).toBeUndefined()
  })
})
