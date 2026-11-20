import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { home } from './fixtures/observer-delivery-home.js'

const context = { conn: { credential: { kind: 'local' }, principalId: 'local-owner' } }
const observerFacts = async (session: {
  scan(query: { order: 'asc'; limit: number }): Promise<readonly { type: string }[]>
}) =>
  (await session.scan({ order: 'asc', limit: 512 }))
    .map((row) => row.type)
    .filter((type) => type.startsWith('x/observer/'))

it('runs nothing by default, records only sessions created while local usage is enabled, and drains then stops when disabled', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-default-off-')))
  let app: Awaited<ReturnType<typeof home>> | undefined
  const until = async (check: () => boolean, label: string) => {
    for (const deadline = Date.now() + 20_000; !check(); await pause(20))
      if (Date.now() > deadline) throw Error(`${label}: ${JSON.stringify(app?.runtime.activation())}`)
  }
  try {
    app = await home(
      root,
      () => undefined,
      () => true,
      true,
    )
    app.runtime.start()
    // Default off: a fresh home's Worker runs turns with no tick, no Observer files and no facts.
    await app.turns(2)
    await app.runtime.reconcile()
    expect(app.runtime.activation()).toEqual({ mode: 'off', timer: false })
    expect(app.runtime.otlpHealth().coordinator).toBeUndefined()
    expect(await observerFacts(app.remote)).toEqual([])
    expect(await app.runtime.usage.page({ sessionId: 's' })).toEqual({
      records: [],
      status: { revision: 0, state: 'outOfScope' },
    })
    expect(existsSync(join(root, 'home', 'observability'))).toBe(false)
    expect(existsSync(join(root, 'witness'))).toBe(false)
    expect(app.runtime.delivery.trajectory.idle()).toBe(true)

    // Enabling channel 2 (local usage recording) starts the tick for sessions created from then on.
    const ports = app.runtime.policy.admin(async () => ({ readOnly: false }))
    const initial = await ports.observer.get({}, context)
    if (initial.state !== 'unknown' || !initial.precondition) throw Error('missing setup')
    const setup = await ports.observer.enrollPolicy(
      { mode: 'newNamespace', precondition: initial.precondition, abandonPreviousObserverPermissions: true },
      context,
    )
    if (setup.state !== 'ready') throw Error('missing policy')
    // Setup leaves every channel denied: still off.
    expect(app.runtime.activation()).toEqual({ mode: 'off', timer: false })
    const enabled = await ports.observer.configure(
      {
        expectedPolicyNamespaceId: setup.policyNamespaceId,
        expectedPolicyRevision: setup.revision,
        channel: 'usage',
        enabled: true,
      },
      context,
    )
    if (enabled.state !== 'ready') throw Error('missing usage policy')
    expect(enabled.channels.usage).toMatchObject({ enabled: true, state: 'local', canActivate: false })
    await until(() => app!.runtime.activation().timer, 'tick did not start')
    expect(app.runtime.activation().mode).toBe('on')
    const created = await app.session('n')
    await created.turns(1)
    await app.turns(1, 3)
    await app.runtime.reconcile()
    expect(await observerFacts(created.remote)).toEqual([
      'x/observer/rules',
      'x/observer/identity',
      'x/observer/local-admission',
    ])
    expect((await app.runtime.usage.page({ sessionId: 'n' })).records.length).toBeGreaterThan(0)
    expect(await observerFacts(app.remote)).toEqual([])
    expect(await app.runtime.usage.page({ sessionId: 's' })).toMatchObject({
      records: [],
      status: { state: 'outOfScope' },
    })

    // Disabling the last channel stops admission at once, drains, then stops the tick.
    const disabled = await ports.observer.configure(
      {
        expectedPolicyNamespaceId: enabled.policyNamespaceId,
        expectedPolicyRevision: enabled.revision,
        channel: 'usage',
        enabled: false,
      },
      context,
    )
    expect(disabled).toMatchObject({
      state: 'ready',
      channels: { usage: { enabled: false, state: 'denied' } },
    })
    const later = await app.session('m')
    await later.turns(1)
    expect(await observerFacts(later.remote)).toEqual([])
    await until(() => !app!.runtime.activation().timer, 'tick did not stop')
    expect(app.runtime.activation()).toEqual({ mode: 'off', timer: false })
    expect(app.runtime.otlpHealth().coordinator).toBeUndefined()
    // Channel 3 never ran: no sender, and no trajectory storage from a usage-only period.
    expect(app.runtime.delivery.trajectory.idle()).toBe(true)
    expect(existsSync(join(root, 'home', 'observability', 'trajectory'))).toBe(false)
    // Records from the enabled period stay readable through the owner viewer.
    expect((await app.runtime.usage.page({ sessionId: 'n' })).records.length).toBeGreaterThan(0)
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)
