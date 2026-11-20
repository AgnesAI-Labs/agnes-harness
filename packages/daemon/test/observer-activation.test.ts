import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { createTestHost } from '@agnes/host/testkit'
import { writeObserverPolicy } from '@agnes/observability/testkit'
import type { ObserverProjectionRules } from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { createSupervisorObserver } from '../src/supervisor/observer.js'
import { createObserverActivation, drainObserver } from '../src/supervisor/observer-activation.js'

const stops: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop()
})
function activation(retained = false) {
  let observing: boolean | undefined = false,
    wakes = 0
  const abort = new AbortController()
  const value = createObserverActivation({
    signal: abort.signal,
    observing: async () => observing,
    retained: () => retained,
    wake: () => {
      wakes++
    },
  })
  stops.push(() => value.stop())
  return {
    value,
    set(next: boolean | undefined) {
      observing = next
    },
    wakes: () => wakes,
  }
}

it('runs no tick until a channel is enabled, keeps the mode on an unknown read, and drains before stopping', async () => {
  const a = activation()
  await a.value.start()
  expect(a.value.status()).toEqual({ mode: 'off', timer: false })
  expect(await a.value.next()).toBeUndefined()
  a.set(undefined)
  await a.value.evaluate()
  expect(a.value.status()).toEqual({ mode: 'off', timer: false })
  expect(a.wakes()).toBe(0)

  a.set(true)
  await a.value.evaluate()
  expect(a.value.status()).toEqual({ mode: 'on', timer: true })
  expect(a.wakes()).toBe(1)
  a.set(undefined)
  expect(await a.value.next()).toBe('reconcile')

  a.set(false)
  await a.value.evaluate()
  expect(a.value.status()).toEqual({ mode: 'draining', timer: true })
  expect(await a.value.next()).toBe('drain')
  a.value.drained()
  expect(a.value.status()).toEqual({ mode: 'off', timer: false })
  expect(await a.value.next()).toBeUndefined()
  // An explicit owner operation while off drains what it may have left, then stops again.
  a.value.settle()
  expect(a.value.status()).toEqual({ mode: 'draining', timer: true })
  a.value.drained()
  expect(a.value.status()).toEqual({ mode: 'off', timer: false })
})

it('changes mode before start without a timer and drains an earlier period left at startup', async () => {
  const early = activation()
  early.set(true)
  await early.value.evaluate()
  expect(early.value.status()).toEqual({ mode: 'on', timer: false })
  expect(await early.value.next()).toBe('reconcile')
  expect(early.wakes()).toBe(0)

  const retained = activation(true)
  await retained.value.start()
  expect(retained.value.status()).toEqual({ mode: 'draining', timer: true })
  expect(await retained.value.next()).toBe('drain')
  retained.value.drained()
  expect(retained.value.status()).toEqual({ mode: 'off', timer: false })
  // A re-enable while draining keeps the tick: drained() never stops an enabled Observer.
  retained.set(false)
  retained.value.settle()
  retained.set(true)
  await retained.value.evaluate()
  retained.value.drained()
  expect(retained.value.status()).toEqual({ mode: 'on', timer: true })
})

it('drains only after OTLP scopes settle, then releases inspection holds', async () => {
  const order: string[] = []
  let scopes = 1
  const drain = () =>
    drainObserver({
      signal: new AbortController().signal,
      coordinator: async () => {
        order.push('coordinator')
      },
      otlp: { fence: () => order.push('otlp-fence'), health: () => ({ scopes, jobs: 0 }) },
      usage: {
        releaseInspection: async () => {
          order.push('release')
        },
      },
    })
  expect(await drain()).toBe(false)
  scopes = 0
  expect(await drain()).toBe(true)
  expect(order).toEqual(['coordinator', 'otlp-fence', 'coordinator', 'otlp-fence', 'release'])
})

const rules: ObserverProjectionRules = {
  rulesVersion: 'v1',
  schemaVersion: 1,
  canonicalizationVersion: 'jcs-utf8-lf-v1',
  accountingVersion: 'v1',
  classificationVersion: 'v1',
  timingVersion: 'v1',
  redactionVersion: 'v1',
  toolCategories: [],
}
const observerFacts = async (session: {
  scan(query: { limit: number }): Promise<readonly { type: string }[]>
}) =>
  (await session.scan({ limit: 512 })).map((row) => row.type).filter((type) => type.startsWith('x/observer/'))

it.each(['otlp', 'usage'] as const)(
  'runs the Observer while only channel %s is enabled and admits only sessions created meanwhile',
  async (channel) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-activation-')))
    stops.push(() => rm(root, { recursive: true, force: true }))
    const home = join(root, 'home'),
      signal = new AbortController().signal
    const { host } = await createTestHost({
      dataDir: join(home, 'data'),
      homeDir: home,
      profileInputs: { user: { name: 'test' } },
      workspaceRoot: root,
      disableSessionTitle: true,
      observer: {
        privateRoot: join(root, 'witness'),
        rules: (version) => (version === 'v1' ? rules : undefined),
        authorize: async () => {
          throw Error('no external authority')
        },
        continuity: {
          inspect: async () => ({ state: 'continuityUnavailable' }),
          enroll: async () => {
            throw Error('no witness')
          },
          witness: async () => {
            throw Error('no witness')
          },
        },
        integrityAt: async () => {
          throw Error('use actual source')
        },
        fenceRequests() {},
      },
    })
    stops.push(() => host.close())
    const link = {
      command: async (
        method: string,
        params: {
          id?: string
          operation: Parameters<NonNullable<typeof host.observerBackend>>[1]
          input: unknown
        },
      ) =>
        method === 'observer.cancel'
          ? {}
          : host.observerBackend!(params.id, params.operation, params.input, signal),
    }
    const pool = { acquireSharedWorker: async () => link, businessWorker: () => ({ generation: 1, link }) }
    const state = {
      lock: { owner: { generation: 'test' } },
      ownerHome: home,
      sessionOwnership: { resolve: () => ({ active: true }) },
      o: {
        config: { dataDir: join(home, 'data') },
        profile: { name: 'test' },
        profileDir: home,
        observerContinuityRoot: join(root, 'witness'),
      },
    }
    const runtime = createSupervisorObserver(state as never, pool as never, async () => {
      throw Error('no writer needed')
    })
    stops.push(() => runtime.dispose())
    const owner = runtime.policy.admin(async () => ({ readOnly: false }))
    const context = { conn: { credential: { kind: 'local' }, principalId: 'local-owner' } }
    const location = {
      home,
      profile: 'test',
      persistence: join(home, 'data', 'sessions.db'),
      privateRoot: join(root, 'witness'),
    }
    const until = async (check: () => boolean) => {
      for (const deadline = Date.now() + 10_000; !check(); await pause(10))
        if (Date.now() > deadline) throw Error(`activation stayed ${JSON.stringify(runtime.activation())}`)
    }

    // Off by default: the started owner keeps no timer and a new session gets no Observer facts.
    runtime.start()
    const before = await host.createSession({ key: 'before', cwd: root })
    expect(runtime.activation()).toEqual({ mode: 'off', timer: false })
    expect(await observerFacts(before)).toEqual([])
    expect(existsSync(join(home, 'observability'))).toBe(false)
    // An older policy that enabled channel 3 alone keeps the Observer off: that slot never counts.
    writeObserverPolicy({ ...location, enabled: { trajectory: true } })
    await owner.observer.get({}, context)
    expect(runtime.activation()).toEqual({ mode: 'off', timer: false })
    expect(await observerFacts(await host.createSession({ key: 'legacy', cwd: root }))).toEqual([])

    writeObserverPolicy({
      ...location,
      enabled: { otlp: channel === 'otlp', usage: channel === 'usage' },
    })
    await owner.observer.get({}, context)
    await until(() => runtime.activation().timer)
    expect(runtime.activation().mode).toBe('on')
    const during = await host.createSession({ key: 'during', cwd: root })
    expect(await observerFacts(during)).toContain('x/observer/local-admission')
    expect(await observerFacts(before)).toEqual([])

    writeObserverPolicy({ ...location, enabled: {} })
    const after = await host.createSession({ key: 'after', cwd: root })
    expect(await observerFacts(after)).toEqual([])
    await owner.observer.get({}, context)
    await until(() => !runtime.activation().timer)
    expect(runtime.activation()).toEqual({ mode: 'off', timer: false })
  },
)
