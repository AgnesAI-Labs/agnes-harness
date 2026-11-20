import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { requireSessionOwner } from '@agnes/daemon-rpc/local/methods/agnes'
import { expect, it, vi } from 'vitest'
import type { ObserverGuardScope } from '../src/supervisor/observer-policy-guard.js'
import { RemoteSession } from '../src/supervisor/remote-session.js'
import { childHome, ownerContext, startCollector } from './fixtures/observer-child-home.js'

type Frame = { method: string; operation?: unknown; id?: unknown }
/** The ordinary session-owner refusal: SESSION_NOT_FOUND (no row) or CAPABILITY_DENIED (another row). */
const ownerRefused = (error: unknown) => [-32003, -32006].includes((error as { code?: number })?.code ?? 0)
/** Every authenticated frame the daemon sends on the captured Worker link. */
function recordFrames(app: Awaited<ReturnType<typeof childHome>>['app']) {
  const frames: Frame[] = []
  const link = app.pool.businessWorker()!.link as {
    command(method: string, params: unknown, options?: unknown): Promise<unknown>
  }
  const original = link.command.bind(link)
  link.command = (method, params, options) => {
    const value = params as { operation?: unknown; id?: unknown }
    frames.push({ method, operation: value?.operation, id: value?.id })
    return original(method, params, options)
  }
  return frames
}

async function scenario(spawns: number, work: (s: Awaited<ReturnType<typeof childHome>>) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-child-refusal-')))
  const collector = await startCollector()
  let value: Awaited<ReturnType<typeof childHome>> | undefined
  try {
    value = await childHome(root, collector.port, spawns)
    await value.app.runtime.reconcile()
    await work(value)
  } finally {
    try {
      await value?.app.close()
    } finally {
      await collector.close()
      if (value?.app.cleanupStatus().originalExits === 'complete')
        await rm(root, { recursive: true, force: true })
    }
  }
}

it('A4 sourceReady returns before any resolver for a live child (no cold open, no session acquire)', async () => {
  await scenario(1, async ({ app, keys }) => {
    const [a] = keys as [string]
    const acquire = vi.spyOn(app.pool, 'acquire')
    await app.runtime.policy.sourceReady(a).catch(() => undefined)
    await app.runtime.reconcile()
    expect(app.coldOpens.filter((id) => id === a)).toEqual([])
    expect(acquire.mock.calls.filter(([key]) => key === a)).toEqual([])
  })
}, 120_000)

it('A3/A4/I-7/M2 keeps ordinary permissions and admits a child only for its OTLP owner cases, opening nothing', async () => {
  await scenario(2, async ({ app, ownership, keys, ports, ...owner }) => {
    const [a, b] = keys as [string, string]
    const frames = recordFrames(app)
    const acquire = vi.spyOn(app.pool, 'acquire')
    const shared = vi.spyOn(app.pool, 'acquireSharedWorker')
    // N-1: a child get takes no source authority and starts no Worker; it reads the captured Worker only.
    const first = await owner.ready(a)
    expect(first).toMatchObject({
      canEnrollContinuation: true,
      channels: {
        otlp: { state: 'blocked', reason: 'observerSourceUnsupported', canActivate: false, canRevoke: false },
        usage: { canActivate: false, canRevoke: false },
        trajectory: { canActivate: false, canRevoke: false },
      },
    })
    expect(shared).not.toHaveBeenCalled()
    expect(frames).toContainEqual({ method: 'observer.backend', operation: 'otlp.child', id: a })
    // I-7: usage and trajectory never take the child branch: refused at the guard, nothing opened.
    frames.length = 0
    for (const channel of ['usage', 'trajectory'] as const)
      await expect(owner.activate(a, channel)).rejects.toSatisfy(ownerRefused)
    expect(frames.filter((frame) => frame.method !== 'observer.backend')).toEqual([])
    expect(frames.filter((frame) => frame.operation !== 'otlp.child')).toEqual([])
    // M2: every guard call of one child activation, including the nested recheck, sees the same scope.
    const scopes: (ObserverGuardScope | undefined)[] = []
    const cx = {
      sessionOwnership: ownership,
      registry: { get: () => undefined },
      workspaces: { sessionPath: () => undefined },
    }
    const recorded = app.runtime.policy.admin(async (context, _write, id, scope) => {
      scopes.push(scope)
      const caller = context as ReturnType<typeof ownerContext>
      if (id !== undefined && !(await app.runtime.policy.childGuard(id, caller, scope)))
        requireSessionOwner(cx)('observer', id, caller as never)
      return { readOnly: false }
    })
    const cas = await owner.ready()
    await owner.enroll(a)
    await recorded.observer.activate(
      {
        expectedPolicyNamespaceId: cas.policyNamespaceId,
        expectedPolicyRevision: cas.revision,
        sessionId: a,
        channel: 'otlp',
        destinationId: cas.channels.otlp.destinationId!,
      },
      ownerContext(),
    )
    expect(scopes.length).toBeGreaterThan(3)
    expect(new Set(scopes.map((scope) => JSON.stringify(scope)))).toEqual(
      new Set([JSON.stringify({ method: 'activate', channel: 'otlp' })]),
    )
    expect(app.runtime.policy.authority.current(a, 'otlp')).toMatchObject({ channel: 'otlp' })
    // Even with an operator entry, usage is never current for a child, so its gate resolves no session.
    expect(app.runtime.policy.authority.current(a, 'usage')).toBeUndefined()
    expect(app.runtime.policy.authority.current(a, 'trajectory')).toBeUndefined()
    // M2: rebuildLocal is refused at its first guard call, before any fence or priority Worker fence.
    frames.length = 0
    await expect(ports.rebuildLocal(a, ownerContext())).rejects.toSatisfy(ownerRefused)
    expect(frames.filter((frame) => frame.method === 'observer.policy')).toEqual([])
    expect(app.runtime.policy.authority.current(a, 'otlp')).toMatchObject({ channel: 'otlp' })
    // A3: the child has no ordinary row; listing, feedback, service open, reclaim and management read it.
    expect(ownership.reservationState(a)).toBeUndefined()
    expect(ownership.resolve(a)).toBeUndefined()
    expect(ownership.lineage(a)).toBeUndefined()
    expect(ownership.activeSessionIds('local-owner')).toEqual(['s'])
    expect(() => requireSessionOwner(cx)('feedback', a, ownerContext() as never)).toThrow()
    // A4: the coordinator's sourceReady never opens a child; no child reached a resolver or an acquire.
    await app.runtime.policy.sourceReady(a)
    await app.runtime.policy.sourceReady(b)
    await app.runtime.reconcile()
    expect(app.coldOpens.filter((id) => keys.includes(id))).toEqual([])
    expect(acquire.mock.calls.filter(([key]) => keys.includes(key as string))).toEqual([])
    // M11: an ordinary row that appears later refuses the next child step and grants nothing more.
    expect(ownership.bindNew(a, 'local-owner')).toBe(true)
    expect(app.runtime.policy.authority.current(a, 'otlp')).toBeUndefined()
    await expect(owner.revoke(a)).rejects.toSatisfy(ownerRefused)
    expect(ownership.reservationState(a)).toBe('pending')
  })
}, 120_000)

it('A5 sends child commands through the parent with an exact target and authorizes only that exact command', async () => {
  await scenario(1, async ({ app, keys, ...owner }) => {
    const [a] = keys as [string]
    const sent: { key: string; operation: unknown; target: unknown }[] = []
    const observerCommand = RemoteSession.prototype.observerCommand
    vi.spyOn(RemoteSession.prototype, 'observerCommand').mockImplementation(function (
      this: RemoteSession,
      ...args
    ) {
      sent.push({ key: this.key, operation: args[0], target: args[5] })
      return observerCommand.apply(this, args)
    })
    // Probe the real nested authorization of the child's own `activate` while it is in flight.
    const authority = app.runtime.policy.authority as {
      policy: NonNullable<typeof app.runtime.policy.authority.policy>
    }
    const original = authority.policy
    const probes: PromiseSettledResult<{ destinations: readonly { channel: string }[] }>[] = []
    authority.policy = async (id, raw, caller, command) => {
      if (id === a && command?.operation === 'activate' && !probes.length)
        probes.push(
          ...(await Promise.allSettled([
            original(a, raw, caller, command),
            original('s', raw, caller, command),
            original(a, raw, caller, { ...command, runId: 'observer:other' }),
            original(a, raw, caller, { ...command, inputDigest: 'f'.repeat(64) }),
            original(a, { kind: 'other' }, caller, command),
            original(a, raw, caller, { ...command, hostIncarnation: 'f'.repeat(64) }),
          ])),
        )
      return original(id, raw, caller, command)
    }
    await owner.enroll(a)
    await owner.activate(a)
    // Every command went to the parent's existing hosted session, with one exact child target.
    expect(sent.map((value) => [value.key, value.operation])).toEqual([
      ['s', 'enrollContinuation'],
      ['s', 'installRules'],
      ['s', 'reconcileLocal'],
      ['s', 'activate'],
    ])
    expect(new Set(sent.map((value) => JSON.stringify(value.target)))).toEqual(
      new Set([
        JSON.stringify({
          sessionId: a,
          childIncarnation:
            sent[0]!.target && (sent[0]!.target as { childIncarnation: string }).childIncarnation,
        }),
      ]),
    )
    expect((sent[0]!.target as { childIncarnation: string }).childIncarnation).toMatch(/^[a-f0-9]{64}$/)
    // The exact command (child key, runId, digest, credential, Host) is authorized, for OTLP only (N-4);
    // a parent-keyed call or any changed field is refused.
    expect(probes[0]).toMatchObject({ status: 'fulfilled' })
    expect(
      (probes[0] as PromiseFulfilledResult<{ destinations: { channel: string }[] }>).value.destinations,
    ).toEqual([expect.objectContaining({ channel: 'otlp' })])
    expect(probes.slice(1).map((probe) => probe.status)).toEqual(Array(5).fill('rejected'))
    // A child command never opened or acquired the child, and the grant is the child's own.
    expect(app.coldOpens.filter((id) => id === a)).toEqual([])
    expect(app.runtime.policy.authority.current(a, 'otlp')).toMatchObject({ channel: 'otlp' })
  })
}, 120_000)

it('M3 never takes the OTLP recovery path for a child: after an owner change it needs a new explicit activation', async () => {
  await scenario(1, async ({ app, keys, ...owner }) => {
    const [a] = keys as [string]
    const baseline = app.runtime.otlpHealth().records
    await owner.enroll(a)
    await owner.activate(a)
    expect(app.runtime.policy.authority.current(a, 'otlp')).toMatchObject({ channel: 'otlp' })
    expect(app.runtime.otlpHealth().records).toBe(baseline + 1)
    const resolveActor = vi.spyOn(RemoteSession.prototype, 'resolveActor')
    await app.restartWorker()
    const frames = recordFrames(app)
    for (let n = 0; n < 3; n++) {
      await app.runtime.reconcile()
      await pause(20)
    }
    await app.runtime.policy.sourceReady(a)
    // No root admission, no resolver, no actor resolution for the child; no grant came back.
    expect(frames.filter((frame) => frame.id === a && frame.operation === 'otlp.root')).toEqual([])
    expect(app.coldOpens.filter((id) => id === a)).toEqual([])
    expect(resolveActor).not.toHaveBeenCalled()
    expect(app.runtime.policy.authority.current(a, 'otlp')).toBeUndefined()
    // I-1: the child's session is dropped once its originals drain; its reservation is back.
    await expect.poll(() => app.runtime.otlpHealth().records, { timeout: 10_000 }).toBe(baseline)
    expect(app.runtime.otlpHealth().sessions).toBe(0)
  })
}, 120_000)

it('I-1/I-2 frees a dead child at the next discovery and re-activates a live child after its revoke', async () => {
  await scenario(2, async ({ app, keys, ...owner }) => {
    const [a, b] = keys as [string, string]
    const baseline = app.runtime.otlpHealth().records
    for (const id of [a, b]) {
      await owner.enroll(id)
      await owner.activate(id)
    }
    expect(app.runtime.otlpHealth()).toMatchObject({ records: baseline + 2, sessions: 2 })
    // Revoking A ends its entry and drops its OTLP session; the same live child can be granted again.
    await owner.revoke(a)
    await expect.poll(() => app.runtime.otlpHealth().records, { timeout: 10_000 }).toBe(baseline + 1)
    await owner.activate(a)
    expect(app.runtime.policy.authority.current(a, 'otlp')).toMatchObject({ channel: 'otlp' })
    expect(app.runtime.otlpHealth()).toMatchObject({ records: baseline + 2, sessions: 2 })
    // The parent's real subagent_cancel ends B; discovery asks the Host, ends B's entry and frees B.
    await app.prompt([
      { tool: 'tool_describe', args: { name: 'subagent_cancel' } },
      { tool: 'subagent_cancel', args: { childKey: b } },
    ])
    for (let n = 0; n < 40 && app.runtime.policy.authority.current(b, 'otlp'); n++) {
      await app.runtime.reconcile()
      await pause(50)
    }
    expect(app.runtime.policy.authority.current(b, 'otlp')).toBeUndefined()
    await expect.poll(() => app.runtime.otlpHealth().records, { timeout: 10_000 }).toBe(baseline + 1)
    expect(app.runtime.policy.authority.current(a, 'otlp')).toMatchObject({ channel: 'otlp' })
    expect(app.coldOpens.filter((id) => keys.includes(id))).toEqual([])
  })
}, 180_000)
