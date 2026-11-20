import { mkdtemp, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestHost } from '@agnes/host/testkit'
import { writeObserverPolicy } from '@agnes/observability/testkit'
import type { ObserverGrant, ObserverProjectionRules } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { createSupervisorObserver } from '../src/supervisor/observer.js'
import { createObserverBackendClient } from '../src/supervisor/observer-backend-client.js'
import { observerLifecycle } from '../src/supervisor/observer-lifecycle.js'
import { observerPorts } from '../src/supervisor/observer-ports.js'
import { privateTempRoot, writePrivateFileSync } from './fixtures/private-temp.js'

it('fences a real writer admission whose authenticated reply arrives after completed supervisor revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'observer-owner-'))
  const signal = new AbortController().signal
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
  let stream = '',
    release!: () => void,
    admitted!: () => void,
    starts = 0
  const waiting = new Promise<void>((resolve) => {
      admitted = resolve
    }),
    reply = new Promise<void>((resolve) => {
      release = resolve
    })
  const { host } = await createTestHost({
    dataDir: join(root, 'data'),
    workspaceRoot: root,
    disableSessionTitle: true,
    observer: {
      privateRoot: join(root, 'private-witness'),
      rules: () => rules,
      authorize: async () => ({
        actor: { id: 'owner', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} },
        policy: {
          revision: 1,
          telemetryDisabled: false,
          destinations: [{ channel: 'usage', destinationId: 'synthetic' }],
        },
      }),
      continuity: {
        inspect: async () =>
          stream ? { state: 'continuous', continuityId: 'witness' } : { state: 'continuationRequired' },
        enroll: async (_id, value) => {
          stream = value
        },
        witness: async () => {},
      },
      integrityAt: async () => {
        throw Error('must use actual normalized source')
      },
      fenceRequests() {},
    },
  })
  let runtime: ReturnType<typeof createSupervisorObserver> | undefined
  try {
    const session = await host.createSession({ key: 's', cwd: root, skipBackgroundWriters: true })
    const credential = { kind: 'local' },
      context = { credential, signal }
    await host.observerCommand!('s', 'installRules', { rulesVersion: 'v1' }, context)
    const grant = (await host.observerCommand!(
      's',
      'activate',
      { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 1 },
      context,
    )) as ObserverGrant
    const remote = {
      observerCommand: async (
        operation: Parameters<NonNullable<typeof host.observerCommand>>[1],
        input: unknown,
        credential: unknown,
        signal: AbortSignal,
      ) => {
        const result = await host.observerCommand!('s', operation, input, { credential, signal })
        if (operation === 'admitRequest') {
          admitted()
          await reply
        }
        return result
      },
    }
    const link = {
      command: async (
        _method: string,
        params: {
          id?: string
          operation: Parameters<NonNullable<typeof host.observerBackend>>[1]
          input: unknown
        },
      ) => host.observerBackend!(params.id, params.operation, params.input, signal),
    }
    const pool = { acquireSharedWorker: async () => link, businessWorker: () => ({ generation: 1, link }) }
    const state = {
      lock: { owner: { generation: 'owner-generation' } },
      ownerHome: root,
      o: {
        config: { dataDir: join(root, 'data') },
        profile: { name: 'test' },
        profileDir: root,
        observerRequestAuthority: { current: () => grant, credential: async () => credential },
      },
    }
    runtime = createSupervisorObserver(state as never, pool as never, async () => remote as never)
    const pending = runtime.gate.admit('s', grant, signal, () => ++starts)
    await waiting
    const writer = observerPorts({
      authorize: async () => credential,
      session: async () => remote,
      fenceRequests: (id) => runtime!.gate.fence(id),
    })
    await writer.revoke('s', 'usage', 'synthetic', signal)
    expect(await session.scan({ type: 'x/observer/revoke', limit: 1 })).toHaveLength(1)
    release()
    await expect(pending).rejects.toThrow('observerRequestFenced')
    expect(starts).toBe(0)
  } finally {
    release?.()
    await runtime?.dispose()
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('bounds passive lifecycle work and closes with an uncooperative async exporter', async () => {
  let release!: () => void, entered!: () => void
  const ready = new Promise<void>((resolve) => {
    entered = resolve
  })
  const lifecycle = observerLifecycle({
    lifecycle: () => {
      entered()
      return new Promise<void>((resolve) => {
        release = resolve
      })
    },
  } as never)
  lifecycle.notify('daemon', 'start')
  await ready
  lifecycle.notify('worker', 'start')
  await lifecycle.close()
  release()
  const phases: string[] = []
  const readyToClose = observerLifecycle({
    lifecycle: (_kind: string, phase: string) => {
      phases.push(phase)
    },
  } as never)
  readyToClose.notify('daemon', 'stop')
  await readyToClose.close()
  expect(phases).toEqual(['stop'])
})

it('drops canceled snapshot replies and never closes an old lease through a replacement worker', async () => {
  const abort = new AbortController(),
    operations: string[] = []
  let release!: () => void,
    entered!: () => void,
    generation = 1
  const ready = new Promise<void>((resolve) => {
      entered = resolve
    }),
    held = new Promise<void>((resolve) => {
      release = resolve
    })
  const link = {
    command: async (_method: string, params: { operation?: string }) => {
      if (params.operation) operations.push(params.operation)
      if (params.operation === 'snapshot.open') {
        entered()
        await held
        return { supported: true, leaseId: 'lease' }
      }
      return {}
    },
  }
  const pool = {
    acquireSharedWorker: async () => {
      if (generation !== 1) throw Error('unexpected replacement acquisition')
      return link
    },
    businessWorker: () => ({ generation, link }),
  }
  const client = createObserverBackendClient(pool as never, new AbortController().signal)
  const opening = client.read.snapshot!('s', 1, abort.signal)
  const refused = expect(opening).rejects.toBeDefined()
  await ready
  abort.abort()
  release()
  await refused
  expect(operations).toContain('snapshot.close')
  const lease = await client.read.snapshot!('s', 1, new AbortController().signal)
  generation = 2
  await lease.close()
  expect(operations.filter((operation) => operation === 'snapshot.close')).toHaveLength(2)
  // Change owner in the microtask after the issuing RPC's final owner check, before
  // read.snapshot's awaiting continuation. The returned lease must never capture the new link.
  const routed: string[] = []
  let replyReady = false
  const original = {
    generation: 1,
    link: {
      command: async (_method: string, params: { operation: string }) => {
        routed.push(`old:${params.operation}`)
        if (params.operation === 'snapshot.open') {
          replyReady = true
          return { supported: true, leaseId: 'old' }
        }
        return {}
      },
    },
  }
  const replacement = {
    generation: 2,
    link: {
      command: async (_method: string, params: { operation: string }) => {
        routed.push(`new:${params.operation}`)
        throw Error('observerSnapshotUnavailable')
      },
    },
  }
  let current = original
  const racing = createObserverBackendClient(
    {
      acquireSharedWorker: async () => current.link,
      businessWorker: () => {
        if (replyReady) {
          replyReady = false
          queueMicrotask(() => {
            current = replacement
          })
        }
        return current
      },
    } as never,
    new AbortController().signal,
  )
  await expect(racing.read.snapshot!('s', 1, new AbortController().signal)).rejects.toThrow(
    'observerOwnerChanged',
  )
  expect(routed).toEqual(['old:snapshot.open', 'old:snapshot.close'])
})

it('materializes a first local turn discovered after completion through the actual Host source with no external authority', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-local-')))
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
  let ownerWrite = false,
    witnessAvailable = false
  const { host } = await createTestHost({
    dataDir: join(root, 'home', 'data'),
    homeDir: join(root, 'home'),
    profileInputs: { user: { name: 'test' } },
    workspaceRoot: root,
    disableSessionTitle: true,
    observer: {
      privateRoot: join(root, 'witness'),
      rules: (version) => (version === 'v1' ? rules : { ...rules, rulesVersion: version }),
      authorize: async () => {
        if (!ownerWrite) throw Error('no external authority')
        return {
          actor: { id: 'owner', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} },
          policy: { revision: 0, telemetryDisabled: false, destinations: [] },
        }
      },
      continuity: {
        inspect: async () =>
          witnessAvailable
            ? { state: 'continuous', continuityId: 'test' }
            : { state: 'continuityUnavailable' },
        enroll: async () => {
          if (!witnessAvailable) throw Error('no witness')
        },
        witness: async () => {
          if (!witnessAvailable) throw Error('no witness')
        },
      },
      integrityAt: async () => {
        throw Error('use actual source')
      },
      fenceRequests() {},
    },
  })
  let runtime: ReturnType<typeof createSupervisorObserver> | undefined
  const signal = new AbortController().signal
  try {
    // Off by default: the owner enables local usage recording (channel 2) before the session exists.
    writeObserverPolicy({
      home: join(root, 'home'),
      profile: 'test',
      persistence: join(root, 'home', 'data', 'sessions.db'),
      privateRoot: join(root, 'witness'),
      enabled: { usage: true },
    })
    const session = await host.createSession({ key: 'local', cwd: root })
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'hello' }],
      actor: session.d.actor,
      kind: 'prompt',
    })
    await session.run({ until: 'turn-end', signal })
    const pinned: { id: string | undefined; toSeq: number }[] = [],
      scans: { id: string | undefined; fromSeq: number }[] = []
    const link = {
      command: async (
        _method: string,
        params: {
          id?: string
          operation: Parameters<NonNullable<typeof host.observerBackend>>[1]
          input: unknown
        },
      ) => {
        const result = await host.observerBackend!(params.id, params.operation, params.input, signal)
        if (params.operation === 'snapshot.scan' || params.operation === 'scan') {
          const input = params.input as { fromSeq?: number; query?: { fromSeq: number } }
          scans.push({ id: params.id, fromSeq: input.query?.fromSeq ?? (input.fromSeq as number) })
        }
        if (params.operation === 'retention.pin')
          pinned.push({ id: params.id, toSeq: (params.input as { toSeq: number }).toSeq })
        return result
      },
    }
    const pool = { acquireSharedWorker: async () => link, businessWorker: () => ({ generation: 1, link }) }
    // Like the daemon assembly: discovery reaches only a session already open under the current owner.
    const existingSession = async (id: string, owner: { generation: number; link: unknown }) =>
      host.kernel.get(id) && owner.link === link && owner.generation === 1
        ? ({
            generation: 1,
            observerCommand: async (
              operation: Parameters<NonNullable<typeof host.observerCommand>>[1],
              input: unknown,
              credential: unknown,
              abort: AbortSignal,
              onDispatch?: (runId: string, execution: { drained: Promise<void> }) => void,
            ) => {
              const command = host.observerCommand?.execute
              if (!command) throw Error('missing original Host command')
              const execution = command(id, operation, input, {
                credential: credential as never,
                signal: abort,
              })
              onDispatch?.('observer:fixture', execution)
              try {
                return await execution.result
              } finally {
                await execution.drained
              }
            },
          } as never)
        : undefined
    const state = {
      lock: { owner: { generation: 'test' } },
      ownerHome: join(root, 'home'),
      o: {
        config: { dataDir: join(root, 'home', 'data') },
        profile: { name: 'test' },
        profileDir: join(root, 'home'),
        observerContinuityRoot: join(root, 'witness'),
      },
    }
    runtime = createSupervisorObserver(
      state as never,
      pool as never,
      async () => {
        throw Error('must not acquire writer while projecting')
      },
      existingSession,
    )
    await runtime.reconcile()
    const page = await runtime.usage.page({ sessionId: 'local', limit: 100 })
    expect(page.records.length).toBeGreaterThan(0)
    const parsed = JSON.parse(page.records[0]!)
    expect(parsed.streamId).toBeTypeOf('string')
    expect(page.records[0]!.endsWith('\n')).toBe(true)
    const { observerRecordBytes } = await import('@agnes/core-ledger/project/observer-usage')
    expect(page.records[0]).toBe(new TextDecoder().decode(observerRecordBytes(parsed)))
    expect(page.status.state).toBe('active')
    // A later turn materializes from the previous verified cut: no pass rescans from the first row.
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'again' }],
      actor: session.d.actor,
      kind: 'prompt',
    })
    await session.run({ until: 'turn-end', signal })
    scans.length = 0
    await runtime.reconcile()
    expect(scans.filter((scan) => scan.id === 'local')).not.toEqual([])
    expect(scans.filter((scan) => scan.id === 'local' && scan.fromSeq === 1)).toEqual([])
    const later = await runtime.usage.page({ sessionId: 'local', limit: 100 })
    expect(later.records.length).toBeGreaterThan(page.records.length)
    expect(later.records.slice(0, page.records.length)).toEqual(page.records)
    await runtime.dispose()
    await rm(join(root, 'home', 'observability', 'usage', 'projection'), { recursive: true, force: true })
    runtime = createSupervisorObserver(
      state as never,
      pool as never,
      async () => {
        throw Error('projection must not acquire writer')
      },
      existingSession,
    )
    // The reopened projection has no earlier fold or cursor: it rebuilds from the first row.
    scans.length = 0
    await runtime.reconcile()
    expect(scans).toContainEqual({ id: 'local', fromSeq: 1 })
    expect((await runtime.usage.page({ sessionId: 'local' })).records).toEqual(later.records)
    const legacy = await host.createSession({ key: 'legacy', cwd: root, skipBackgroundWriters: true })
    await legacy.enqueue('next-turn', {
      content: [{ type: 'text', text: 'legacy' }],
      actor: legacy.d.actor,
      kind: 'prompt',
    })
    await legacy.run({ until: 'turn-end', signal })
    await runtime.reconcile()
    expect((await runtime.usage.page({ sessionId: 'legacy' })).status.state).toBe('outOfScope')
    ownerWrite = true
    const rebuild = () =>
      host.observerCommand!(
        'legacy',
        'rebuildLocal',
        { expectedPolicyRevision: 0 },
        { credential: { kind: 'local' }, signal },
      )
    await expect(
      runtime.usage.rebuild({ sessionId: 'legacy', expectedRevision: 1 }, rebuild, signal),
    ).rejects.toThrow('observerRevisionChanged')
    expect(
      await runtime.usage.rebuild({ sessionId: 'legacy', expectedRevision: 0 }, rebuild, signal),
    ).toMatchObject({ state: 'active', revision: 1 })
    ownerWrite = false
    const rebuilt = await runtime.usage.page({ sessionId: 'legacy' })
    expect(rebuilt.records.length).toBeGreaterThan(0)
    ownerWrite = true
    witnessAvailable = true
    await host.observerCommand!(
      'legacy',
      'enrollContinuation',
      { expectedPolicyRevision: 0, reason: 'restore' },
      { credential: { kind: 'local' }, signal },
    )
    ownerWrite = false
    witnessAvailable = false
    await runtime.dispose()
    await rm(join(root, 'home', 'observability', 'usage', 'projection'), { recursive: true, force: true })
    runtime = createSupervisorObserver(
      state as never,
      pool as never,
      async () => {
        throw Error('reconstruction must not acquire writer')
      },
      existingSession,
    )
    await runtime.reconcile()
    expect((await runtime.usage.page({ sessionId: 'legacy' })).records).toEqual(rebuilt.records)
    expect(await legacy.scan({ type: 'x/observer/grant', limit: 10 })).toEqual([])
    expect(await runtime.usage.discard({ sessionId: 'local', expectedRevision: 0 }, signal)).toEqual({
      state: 'discarded',
      revision: 1,
      sourceRetention: 'released',
    })
    expect((await runtime.usage.page({ sessionId: 'local' })).records).toEqual([])
    expect((await runtime.usage.page({ sessionId: 'legacy' })).records).toEqual(rebuilt.records)
    await runtime.dispose()
    await rm(join(root, 'witness'), { recursive: true, force: true })
    // The outside policy head lived in that root too: the owner enables local usage again.
    writeObserverPolicy({
      home: join(root, 'home'),
      profile: 'test',
      persistence: join(root, 'home', 'data', 'sessions.db'),
      privateRoot: join(root, 'witness'),
      enabled: { usage: true },
    })
    runtime = createSupervisorObserver(
      state as never,
      pool as never,
      async () => {
        throw Error('local view must survive unavailable witness')
      },
      existingSession,
    )
    await runtime.reconcile()
    expect((await runtime.usage.page({ sessionId: 'legacy' })).records).toEqual(rebuilt.records)
    expect(await runtime.usage.discard({ sessionId: 'legacy', expectedRevision: 1 }, signal)).toMatchObject({
      state: 'discarded',
      revision: 2,
      reason: 'observerRetentionUnknown',
    })
    ownerWrite = true
    const unsupported = await host.createSession({ key: 'unsupported-rules', cwd: root })
    const commandContext = { credential: { kind: 'local' }, signal }
    const installed = (await host.observerCommand!(
      'unsupported-rules',
      'installRules',
      { rulesVersion: 'future-v2' },
      commandContext,
    )) as { rulesDigest: string }
    await host.observerCommand!(
      'unsupported-rules',
      'setRulesBoundary',
      { rulesDigest: installed.rulesDigest, expectedPolicyRevision: 0 },
      commandContext,
    )
    ownerWrite = false
    await unsupported.enqueue('next-turn', {
      content: [{ type: 'text', text: 'still runs' }],
      actor: unsupported.d.actor,
      kind: 'prompt',
    })
    await unsupported.run({ until: 'turn-end', signal })
    await runtime.reconcile()
    expect(await runtime.usage.status({ sessionId: 'unsupported-rules' })).toMatchObject({
      state: 'blocked',
      reason: 'projectionRulesUnavailable',
      sourceRetention: 'held',
    })
    const quotaSession = await host.createSession({ key: 'quota-held', cwd: root })
    await quotaSession.enqueue('next-turn', {
      content: [{ type: 'text', text: 'first cut' }],
      actor: quotaSession.d.actor,
      kind: 'prompt',
    })
    await quotaSession.run({ until: 'turn-end', signal })
    await runtime.reconcile()
    const priorHead = quotaSession.lastSeq
    expect((await runtime.usage.page({ sessionId: 'quota-held' })).records.length).toBeGreaterThan(0)
    await runtime.dispose()
    await quotaSession.enqueue('next-turn', {
      content: [{ type: 'text', text: 'new cut' }],
      actor: quotaSession.d.actor,
      kind: 'prompt',
    })
    await quotaSession.run({ until: 'turn-end', signal })
    expect(quotaSession.lastSeq).toBeGreaterThan(priorHead)
    const occupied = join(root, 'home', 'observability', 'usage', 'records', 'quota-fixture')
    writePrivateFileSync(occupied, '')
    await truncate(occupied, 255 * 1024 * 1024)
    runtime = createSupervisorObserver(
      state as never,
      pool as never,
      async () => {
        throw Error('no writer needed')
      },
      existingSession,
    )
    await runtime.reconcile()
    expect(pinned).toContainEqual({ id: 'quota-held', toSeq: quotaSession.lastSeq })
    expect(await runtime.usage.status({ sessionId: 'quota-held' })).toMatchObject({
      state: 'blocked',
      reason: 'storageBlocked',
      sourceRetention: 'held',
    })
  } finally {
    await runtime?.dispose()
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('reacquires a durable source hold after an interrupted release that already reached the provider', async () => {
  const { createUsageContext } = await import('../src/supervisor/observer-usage-context.js')
  const root = privateTempRoot('observer-release-')
  const signal = new AbortController().signal,
    holds = new Set<string>()
  const options = {
    home: root,
    profile: 'test',
    privateRoot: join(root, 'outside'),
    signal,
    read: {} as never,
    authority: async <T>(_id: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>) =>
      work(signal),
    backend: async (_id: string | undefined, operation: string, input: unknown) => {
      const reason = (input as { reasonId: string }).reasonId
      if (operation === 'retention.pin') {
        holds.add(reason)
        return {}
      }
      if (operation === 'retention.release') {
        holds.delete(reason)
        throw Error('reply lost after release')
      }
      throw Error('unexpected source access')
    },
  }
  let context = createUsageContext(options)
  const hold = {
    sessionId: 'session',
    fromSeq: 1,
    toSeq: 4,
    reasonId: `usage:${'a'.repeat(64)}`,
    state: 'planned' as const,
  }
  try {
    await context.retain((await context.ready()).control, hold, signal)
    expect(holds.has(hold.reasonId)).toBe(true)
    await expect(context.release(hold, signal)).rejects.toThrow('reply lost after release')
    expect(holds.has(hold.reasonId)).toBe(false)
    await context.close()
    context = createUsageContext(options)
    await context.retain((await context.ready()).control, hold, signal)
    expect(holds.has(hold.reasonId)).toBe(true)
  } finally {
    await context.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('installs the default policy owner cold without acquiring a Worker or creating metadata', async () => {
  const { mkdir, stat } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'observer-default-policy-'))
  const home = await realpath(root),
    data = join(home, 'data'),
    outside = join(home, '..', `${home.split('/').at(-1)}-outside`)
  await mkdir(data, { mode: 0o700 })
  await writeFile(join(data, 'sessions.db'), 'synthetic', { mode: 0o600 })
  const state = {
    ownerHome: home,
    lock: { owner: { generation: 'actual-owner' } },
    o: {
      profile: { name: 'synthetic' },
      config: { dataDir: data },
      profileDir: home,
      observerContinuityRoot: outside,
    },
  }
  const pool = {
    businessWorker: () => undefined,
    acquireSharedWorker: async () => {
      throw Error('cold Worker acquisition')
    },
  }
  const runtime = createSupervisorObserver(state as never, pool as never, async () => {
    throw Error('cold session open')
  })
  try {
    const ports = runtime.policy.admin(async () => ({ readOnly: false }))
    const snapshot = await ports.observer.get({}, {})
    expect(snapshot).toMatchObject({ state: 'unknown', canFirstSetup: false, canNewNamespace: true })
    expect(state.o).toHaveProperty('observerRequestAuthority.policy', expect.any(Function))
    await expect(stat(outside)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(home, 'observability'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      ports.observability({ settings: { enabled: true, endpoint: 'https://otlp.example' } }, {}),
    ).rejects.toThrow('observerPolicyUnknown')
    await expect(stat(join(home, 'observability.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    if (snapshot.state === 'unknown' && snapshot.precondition)
      await expect(
        ports.observer.enrollPolicy(
          {
            mode: 'newNamespace',
            precondition: snapshot.precondition,
            abandonPreviousObserverPermissions: true,
          },
          {},
        ),
      ).rejects.toThrow('observerFenceUnavailable')
    await expect(stat(outside)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await runtime.dispose()
    await rm(home, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

it.each(['0', 'false', 'TRUE', 'yes', ' '])(
  'rejects the nonempty unsupported telemetry override %j as a configuration error',
  (value) => {
    const prior = process.env.AGH_TELEMETRY_DISABLED
    process.env.AGH_TELEMETRY_DISABLED = value
    try {
      expect(() =>
        createSupervisorObserver(
          {
            ownerHome: '/synthetic',
            lock: { owner: { generation: 'test' } },
            o: { profile: { name: 'test' }, config: { dataDir: '/synthetic/data' } },
          } as never,
          {} as never,
          async () => {
            throw Error('must not open')
          },
        ),
      ).toThrow('AGH_TELEMETRY_DISABLED must be 1, true, or empty')
    } finally {
      if (prior === undefined) delete process.env.AGH_TELEMETRY_DISABLED
      else process.env.AGH_TELEMETRY_DISABLED = prior
    }
  },
)

it('retains the original source lease admission after a lost close reply until the captured old process exits', async () => {
  let exited!: (proven: boolean) => void, closeEntered!: () => void
  const exit = new Promise<boolean>((resolve) => {
      exited = resolve
    }),
    entered = new Promise<void>((resolve) => {
      closeEntered = resolve
    })
  const link = {
    command: async (_method: string, params: { operation: string }) => {
      if (params.operation === 'snapshot.open') return { supported: true, leaseId: 'original' }
      if (params.operation === 'snapshot.close') {
        closeEntered()
        throw Error('syntheticLostOriginalCloseReply')
      }
      return {}
    },
  }
  let owner = { generation: 1, link }
  const pool = {
    acquireSharedWorker: async () => owner.link,
    businessWorker: () => owner,
    waitForGenerationExit: (_key: string, generation: number) => {
      if (generation !== 1) throw Error('replacement-exit-is-not-proof')
      return exit
    },
  }
  const { createObserverSourceBudget } = await import('../src/supervisor/observer-source-budget.js')
  const budget = createObserverSourceBudget({ owner: () => owner, acquireOwner: async () => owner })
  const client = createObserverBackendClient(pool as never, new AbortController().signal)
  const source = budget.source(client.read),
    signal = new AbortController().signal
  const lease = await source.snapshot!('s', 1, signal)
  const closing = lease.close().catch((error) => error)
  await entered
  owner = {
    generation: 2,
    link: {
      command: async () => {
        throw Error('must-not-close-through-new-owner')
      },
    },
  }
  let admitted = false
  const waiting = budget.authority('s', signal, async () => {
    admitted = true
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  try {
    expect(admitted).toBe(false)
    exited(true)
    expect(await closing).toMatchObject({ message: 'syntheticLostOriginalCloseReply' })
    await waiting
    expect(admitted).toBe(true)
  } finally {
    exited(true)
    await closing
    await waiting
  }
})

it('notifies the owning capture fence synchronously before any disposable projection open', async () => {
  const { createUsageContext } = await import('../src/supervisor/observer-usage-context.js')
  const { stat } = await import('node:fs/promises')
  const root = privateTempRoot('observer-projection-fence-')
  const generations: string[] = []
  let refuse = true
  const options = {
    home: root,
    profile: 'test',
    privateRoot: join(root, 'outside'),
    signal: new AbortController().signal,
    read: {} as never,
    backend: async () => {
      throw Error('unexpected source access')
    },
    authority: async <T>(_id: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>) =>
      work(signal),
    beforeProjectionOpen(generation: string) {
      generations.push(generation)
      if (refuse) throw Error('fenced before reset')
    },
  }
  let context = createUsageContext(options)
  try {
    await context.controlReady()
    expect(generations).toEqual([])
    await expect(context.ready()).rejects.toThrow('fenced before reset')
    await expect(stat(join(root, 'observability', 'usage', 'projection'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await context.close()
    refuse = false
    context = createUsageContext(options)
    await context.ready()
    expect(generations).toHaveLength(2)
    expect(generations[0]).not.toBe(generations[1])
  } finally {
    await context.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps supervisor disposal pending until its original OTLP scope retirement settles before closing the index/link owner', async () => {
  const { otlpOwnerFixture } = await import('./fixtures/observer-otlp-owner.js')
  const otlpModule = await import('../src/supervisor/observer-otlp-runtime.js')
  let release!: () => void, entered!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const original = new Promise<void>((resolve) => {
    entered = resolve
  })
  const owner = await otlpOwnerFixture(() => {
    entered()
    return held
  })
  const factory = vi.spyOn(otlpModule, 'createObserverOtlpRuntime').mockReturnValue(owner.runtime)
  const state = {
    ownerHome: owner.home,
    lock: { owner: { generation: 'owner' } },
    o: {
      profile: { name: 'test' },
      config: { dataDir: join(owner.home, 'data') },
      profileDir: owner.home,
      observerContinuityRoot: join(owner.home, 'outside'),
    },
  }
  const supervisor = createSupervisorObserver(
    state as never,
    { businessWorker: () => undefined } as never,
    async () => {
      throw Error('no source during disposal')
    },
  )
  let closing: Promise<void> | undefined
  try {
    owner.setHead(8)
    const batch = {
      sessionId: 's',
      fromSeq: 7,
      toSeq: 8,
      privacy: { privateRoots: ['/synthetic-private'], memory: false, tainted: false },
      events: [
        {
          seq: 7,
          type: 'turn/start',
          data: { turn: 1, trigger: 'prompt' },
          lane: 'main',
          origin: 'system',
          trust: 'trusted',
        },
        { seq: 8, type: 'cost/ledger', data: {}, lane: 'main', origin: 'system', trust: 'trusted' },
      ],
    }
    owner.runtime.stage(batch as never)
    await owner.runtime.detached(batch as never, new AbortController().signal, owner.proof())
    expect(owner.runtime.health().scopes).toBe(1)
    let disposed = false
    closing = supervisor.dispose().then(() => {
      disposed = true
    })
    expect(await Promise.race([closing.then(() => 'closed'), original.then(() => 'original-held')])).toBe(
      'original-held',
    )
    expect(disposed).toBe(false)
    expect(owner.runtime.health().scopes).toBe(1)
    release()
    await closing
    expect(owner.runtime.health().scopes).toBe(0)
  } finally {
    release()
    await closing
    factory.mockRestore()
    await owner.close()
  }
})
