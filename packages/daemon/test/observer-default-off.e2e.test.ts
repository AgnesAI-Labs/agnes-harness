import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { MemorySessionPrincipalOwnership } from '@agnes/daemon-foundation/storage/session-ownership'
import { requireSessionOwner } from '@agnes/daemon-rpc/local/methods/agnes'
import { expect, it } from 'vitest'
import { observerAdminGuard } from '../src/supervisor/observer-policy-guard.js'
import { home } from './fixtures/observer-home.js'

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
    app = await home(root, true)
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
    // Nothing writes the retired trajectory storage.
    expect(existsSync(join(root, 'home', 'observability', 'trajectory'))).toBe(false)
    // Records from the enabled period stay readable through the owner viewer.
    expect((await app.runtime.usage.page({ sessionId: 'n' })).records.length).toBeGreaterThan(0)
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 90_000)

it('rebuilds the local view through the default owner without an external policy or outside witness', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-local-policy-')))
  let app: Awaited<ReturnType<typeof home>> | undefined
  try {
    app = await home(root, true)
    const signal = new AbortController().signal,
      context = { conn: { credential: { kind: 'local' }, principalId: 'local-owner' } }
    let readOnly = false,
      authenticated = true
    const ports = app.runtime.policy.admin(async () => {
      if (!authenticated) throw Error('observerAuthorityDenied')
      return { readOnly }
    })
    await writeFile(join(root, 'source-witness-unavailable'), 'synthetic')
    await app.turns(1)
    await app.runtime.reconcile()
    const before = await app.remote.scan({ order: 'asc', limit: 64 })
    expect((await ports.observer.get({ sessionId: 's' }, context)).state).toBe('unknown')
    await expect(
      app.runtime.rebuildUsage(
        { sessionId: 's', expectedRevision: 0 },
        () => ports.rebuildLocal('s', context),
        signal,
      ),
    ).resolves.toMatchObject({ state: 'active', revision: 1 })
    const after = await app.remote.scan({ order: 'asc', limit: 64 })
    const controls = after.filter(
      (row) => row.seq > (before.at(-1)?.seq ?? 0) && row.type.startsWith('x/observer/'),
    )
    expect(controls.length).toBeGreaterThan(0)
    expect(
      controls.every((row) =>
        ['x/observer/rules', 'x/observer/identity', 'x/observer/rebuild-binding'].includes(row.type),
      ),
    ).toBe(true)
    expect(
      after.filter((row) => row.type === 'x/observer/grant' || row.type === 'x/observer/revoke'),
    ).toEqual([])
    expect((await app.runtime.usage.page({ sessionId: 's' })).records.length).toBeGreaterThan(0)
    // Nothing outside the home records local usage; whatever lives there names no session or head.
    const listOutside = async () => (existsSync(join(root, 'witness')) ? readdir(join(root, 'witness')) : [])
    const outside = await listOutside()
    for (const file of outside.filter((name) => name.endsWith('.json'))) {
      const value = JSON.parse(readFileSync(join(root, 'witness', file), 'utf8')) as {
        sessionId?: string
        head?: unknown
      }
      expect(value.sessionId).toBeUndefined()
      expect(value.head).toBeUndefined()
    }
    readOnly = true
    await expect(
      app.runtime.rebuildUsage(
        { sessionId: 's', expectedRevision: 1 },
        () => ports.rebuildLocal('s', context),
        signal,
      ),
    ).rejects.toThrow('E_ADMIN_READ_ONLY')
    readOnly = false
    authenticated = false
    await expect(
      app.runtime.rebuildUsage(
        { sessionId: 's', expectedRevision: 1 },
        () => ports.rebuildLocal('s', context),
        signal,
      ),
    ).rejects.toThrow('observerAuthorityDenied')
    expect(await app.remote.scan({ order: 'asc', limit: 64 })).toEqual(after)
    expect(await listOutside()).toEqual(outside)
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('C6 runs no child lookup and writes no Observer fact for a live resident child while every channel is off', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-default-off-child-')))
  let app: Awaited<ReturnType<typeof home>> | undefined
  try {
    const ownership = new MemorySessionPrincipalOwnership()
    ownership.bindNew('s', 'local-owner')
    ownership.activateNew('s', 'local-owner')
    app = await home(root, true, { children: true, ownership })
    app.runtime.start()
    await app.prompt([
      { tool: 'tool_describe', args: { name: 'subagent_spawn' } },
      { tool: 'subagent_spawn', args: { task: 'child task', isolation: 'shared', wait: true } },
    ])
    const [child] = await app.childKeys()
    expect(child).toBeDefined()
    const frames: string[] = []
    const link = app.pool.businessWorker()!.link as { command(...args: unknown[]): Promise<unknown> }
    const original = link.command.bind(link)
    link.command = (...args) => {
      frames.push(String(args[0]))
      return original(...args)
    }
    const cx = {
      sessionOwnership: ownership,
      registry: { get: () => undefined },
      workspaces: { sessionPath: () => undefined },
    }
    const ports = app.runtime.policy.admin(
      observerAdminGuard({
        local: () => {},
        owner: (id, caller) => requireSessionOwner(cx)('observer', id, caller),
        child: app.runtime.policy.childGuard,
        readOnly: async () => false,
      }),
    )
    const caller = { ...context, signal: new AbortController().signal }
    // The child branch does not run while off: the ordinary refusal stands, with no Worker round trip.
    // SESSION_NOT_FOUND (-32003) or CAPABILITY_DENIED (-32006): the ordinary owner refusal.
    await expect(ports.observer.get({ sessionId: child! }, caller)).rejects.toSatisfy((error) =>
      [-32003, -32006].includes((error as { code?: number }).code ?? 0),
    )
    expect(frames).toEqual([])
    link.command = original
    await app.runtime.reconcile()
    expect(app.runtime.activation()).toEqual({ mode: 'off', timer: false })
    expect(app.runtime.otlpHealth().coordinator).toBeUndefined()
    const head = (await app.pool.businessWorker()!.link.command('observer.backend', {
      id: child,
      operation: 'head',
      input: {},
      runId: 'probe-head',
    })) as { seq: number }
    const types: string[] = []
    for (let fromSeq = 1; fromSeq <= head.seq; ) {
      const page = await app.runtime.source.scan(
        child!,
        { fromSeq, toSeq: head.seq, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 1024 * 1024 },
        new AbortController().signal,
      )
      types.push(...page.events.map((row) => row.type))
      fromSeq = page.nextSeq
    }
    expect(types).toContain('turn/end')
    expect(types.filter((type) => type.startsWith('x/observer/'))).toEqual([])
    expect(existsSync(join(root, 'home', 'observability'))).toBe(false)
    expect(existsSync(join(root, 'witness'))).toBe(false)
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
}, 120_000)
