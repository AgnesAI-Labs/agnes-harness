import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeProvider, openSession } from '@agnes/core/testkit'
import type {
  ClientModuleHandoffAdmission,
  ClientModuleHandoffRequest,
} from '@agnes/daemon-admin/packages/index'
import { BoundWakeService } from '@agnes/daemon-foundation/jobs/bound-wakes'
import { JobsRepo } from '@agnes/daemon-foundation/jobs/repo'
import { TaskHandoffs } from '@agnes/daemon-foundation/storage/task-handoffs'
import { CommandQueue } from '@agnes/daemon-rpc/local/command-queue'
import {
  additiveUiBindingDigest,
  createPackageUiStorage,
  createSqliteStorage,
  type Host,
  type HostSession,
} from '@agnes/host'
import {
  capabilityHash,
  clientModuleRowIdForContribution,
  emptyLock,
  hashDirectory,
  type LockEntry,
  lockPath,
  RuntimeGenerationSnapshotStore,
  type RuntimePluginSnapshot,
  readPackageUiEpoch,
  withLock,
  writeLock,
} from '@agnes/package-manager'
import { buildRuntimeTarget, createPluginRow } from '@agnes/plugin-runtime/host'
import { type NavigationCardPayload, rpcError } from '@agnes/protocol'
import { handleCommand } from '@agnes/worker-runtime'
import { expect, it } from 'vitest'
import { createBoundWakeDelivery } from '../src/supervisor/handoff-wakes.js'
import { createSupervisorProfileServices } from '../src/supervisor/profile-services.js'
import { adaptHostTables } from '../src/supervisor/storage-adapters.js'
import { createTaskHandoffEngine, type TaskHandoffEngine } from '../src/supervisor/task-handoffs.js'

const action = {
  id: 'assist',
  workspace: 'Project',
  agent: '@sample/tasks#task-assistant',
  prepare: 'tasks.prepare',
  start: 'tasks.start',
}
const at = '2026-12-10T00:00:00.000Z'
const integrity = `sha256-${'a'.repeat(64)}`
const lockEntry: LockEntry = {
  source: { type: 'file', ref: 'file:./tasks.tgz' },
  version: '1.0.0',
  integrity,
  treeIntegrity: integrity,
  trust: 'trusted',
  license: 'MIT',
  state: { installed: at, trusted: at, enabled: true },
  previous: null,
  dependencies: {},
}
const grant = {
  approvalId: '810f4709-2883-4b78-8180-000000000001',
  packageId: '@sample/tasks',
  moduleClientId: 'panel',
  rowId: 'web:@sample/tasks:panel',
  approvedAt: at,
  version: lockEntry.version,
  source: lockEntry.source,
  integrity,
  treeIntegrity: integrity,
  capabilityHash: capabilityHash(lockEntry),
  declarationDigest: 'b'.repeat(64),
  closureDigest: 'c'.repeat(64),
  pages: ['panel'],
}
const profile = 'local-dev'
const proof = {
  profile,
  rowId: grant.rowId,
  bindingDigest: additiveUiBindingDigest(profile, grant),
  packageId: grant.packageId,
  integrity,
  extension: 'sample/tasks',
  backendRows: ['ext:sample/tasks'],
}
const admission: ClientModuleHandoffAdmission = {
  prepare: { proof: { ...proof, service: action.prepare }, revalidate: async () => undefined },
  start: { proof: { ...proof, service: action.start }, revalidate: async () => undefined },
  withAuthorization: (commit) => commit(),
}
const request = (operationId: string, taskRef?: string): ClientModuleHandoffRequest => ({
  profileId: proof.profile,
  actor: 'local',
  rowId: proof.rowId,
  bindingDigest: proof.bindingDigest,
  approvalId: grant.approvalId,
  packageName: proof.packageId,
  inventoryId: proof.integrity,
  generation: 1,
  action,
  operationId,
  ...(taskRef === undefined ? {} : { taskRef, locale: 'en' }),
})

type Fault = 'before-open' | 'before-wake' | 'queue-transition' | 'after-wake'

async function fixture(
  run: (test: {
    directory: string
    engine(): TaskHandoffEngine
    jobs(): JobsRepo
    restart(): Promise<void>
    opened: Set<string>
    first(sessionId: string, commandId: string): void
    loseReply: Fault | undefined
  }) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'agh-handoff-journal-'))
  const file = join(directory, 'handoffs.db')
  let storage = createSqliteStorage({ file })
  const opened = new Set<string>()
  const admitted = new Map<string, string>()
  let engine: TaskHandoffEngine
  let jobs: JobsRepo
  let queue: CommandQueue
  const test = {
    directory,
    engine: () => engine,
    jobs: () => jobs,
    async restart() {
      await queue.close()
      await storage.close()
      storage = createSqliteStorage({ file })
      initialize()
    },
    opened,
    loseReply: undefined as Fault | undefined,
    first(sessionId: string, commandId: string) {
      admitted.set(sessionId, commandId)
    },
  }
  function initialize() {
    const tables = adaptHostTables(storage.tables('@agnes/daemon'))
    const store = new TaskHandoffs<ClientModuleHandoffRequest>(tables.table('task_handoffs'))
    jobs = new JobsRepo(tables.table('jobs'), () => 42)
    queue = new CommandQueue()
    engine = createTaskHandoffEngine({
      store,
      jobs,
      queue,
      prepare: async (_request, taskRef) => ({
        title: `Task ${taskRef}`,
        input: { taskRef, loginEpoch: 'first-login' },
      }),
      open: async ({ sessionId }) => {
        if (test.loseReply === 'before-open') throw new Error('worker unavailable before open')
        opened.add(sessionId)
      },
      resolveTarget: async () => ({
        workspaceId: 'project-id',
        cwd: '/project',
        agentDigest: 'pinned-agent',
      }),
      available: (task) => opened.has(task.sessionId),
      inspectInput: async (task) => {
        const commandId = admitted.get(task.sessionId)
        return commandId ? { commandId } : null
      },
      start: async (task) => {
        if (test.loseReply === 'before-wake') throw new Error('transport lost before any wake receipt')
        const binding = {
          bindingId: task.sessionId,
          producerOwner: proof.extension,
          producerIntegrity: proof.integrity,
          producerPackageId: proof.packageId,
          profileId: proof.profile,
          activationId: 'active',
          sessionId: task.sessionId,
          actorId: 'local',
          laneId: 'main',
          generationId: 'first-generation',
          handoff: true as const,
        }
        const wakes = new BoundWakeService({
          repo: jobs,
          profileHash: 'profile-hash',
          clock: () => 42,
          resolve: async () => ({ binding, active: true }),
          enqueueHandoff: (target, id, _credential, commit) =>
            engine.registerWake(
              target,
              id,
              async () => admission,
              (transition) =>
                commit(() => {
                  transition()
                  if (test.loseReply === 'queue-transition')
                    throw new Error('both queue writes must roll back')
                }),
            ),
        })
        await wakes.enqueue(
          {
            target: { bindingId: task.sessionId },
            idempotencyKey: task.taskRef,
            event: { name: 'tasks.accepted', summary: `Accepted ${task.taskRef}` },
          },
          {},
        )
        if (test.loseReply === 'after-wake') throw new Error('transport lost after durable enqueue')
      },
    })
  }
  initialize()
  try {
    await run(test)
  } finally {
    await queue!.close()
    await storage.close()
    await rm(directory, { force: true, recursive: true })
  }
}

it('shares one durable target and queue receipt across replay, lost reply, and worker recreation', () =>
  fixture(async (test) => {
    const call = (operation: string, ref?: string) =>
      test.engine().execute(request(operation, ref), admission)
    expect(await call('operation-one')).toEqual({ state: 'refused', code: 'HANDOFF_NOT_FOUND' })
    test.loseReply = 'after-wake'
    const [one, alias] = await Promise.all([
      call('operation-one', 'task-one'),
      call('operation-alias', 'task-one'),
    ])
    expect(one).toMatchObject({ state: 'queued', workspaceId: 'project-id' })
    const target = one.sessionId
    if (!target) throw new Error('handoff did not open a target')
    expect(alias).toEqual(one)
    const job = test.jobs().claimDue(42, 'worker', 1_000, 5)[0]
    expect(job?.sessionKey).toBe(target)
    if (!job) throw new Error('handoff did not queue a wake')
    expect(test.engine().inputAdmission(target, { first: false })).toBe(false)
    expect(test.engine().inputAdmission(target, { first: true, commandId: 'another-wake' })).toBe(false)
    expect(test.engine().inputAdmission(target, { first: true, commandId: job.idempotencyKey })).toBe(true)
    await test.restart()
    expect(await call('operation-one')).toEqual(one)
    expect(await call('operation-one', 'other-task')).toEqual({
      state: 'refused',
      code: 'HANDOFF_OPERATION_CONFLICT',
    })
    expect(
      await test
        .engine()
        .execute({ ...request('later-approval', 'task-one'), approvalId: 'later' }, admission),
    ).toEqual({ state: 'refused', code: 'HANDOFF_SCOPE_CHANGED' })
    test.jobs().settle(job.idempotencyKey, { status: 'completed', result: { reason: 'delivered', seq: 42 } })
    expect(await call('operation-alias')).toEqual({ ...one, state: 'completed' })
    expect(test.engine().inputAdmission(target, { first: false })).toBe(true)
    const other = await call('another-operation', 'another-task')
    expect(other).toMatchObject({ state: 'queued', workspaceId: 'project-id' })
    expect(other.sessionId).not.toBe(target)
    expect([...test.opened]).toEqual([target, other.sessionId])
  }))

it.each(['empty', 'ordinary-input', 'already-delivered'])(
  'reconciles a failed wake only against the original %s slot',
  (first) =>
    fixture(async (test) => {
      const call = (taskRef?: string) => test.engine().execute(request('operation', taskRef), admission)
      const receipt = await call('task-one')
      const job = test.jobs().claimDue(42, 'worker', 1_000, 5)[0]
      if (!receipt.sessionId || !job) throw new Error('missing original handoff')
      const { sessionId } = receipt
      test.jobs().settle(job.idempotencyKey, { status: 'failed' })
      expect(test.engine().inputAdmission(sessionId, { first: false })).toBe(true)
      if (first !== 'empty')
        test.first(sessionId, first === 'already-delivered' ? job.idempotencyKey : 'ordinary')
      const retry = await call('task-one')
      expect(retry.sessionId).toBe(sessionId)
      if (first === 'empty') {
        expect(retry.state).toBe('queued')
        expect(
          test
            .jobs()
            .claimDue(42, 'worker', 1_000, 5)
            .map((row) => row.idempotencyKey),
        ).toEqual([job.idempotencyKey])
        expect(test.engine().inputAdmission(sessionId, { first: false })).toBe(false)
      } else {
        expect(retry.state).toBe(first === 'already-delivered' ? 'completed' : 'refused')
        expect(test.jobs().claimDue(42, 'worker', 1_000, 5)).toEqual([])
        expect(test.engine().inputAdmission(sessionId, { first: false })).toBe(true)
      }
      expect([...test.opened]).toEqual([sessionId])
    }),
)

it('never replays an uncertain dispatched effect', () =>
  fixture(async (test) => {
    const call = (taskRef?: string) => test.engine().execute(request('operation', taskRef), admission)
    test.loseReply = 'before-wake'
    const result = await call('task-one')
    expect(result.state).toBe('unknown')
    await test.restart()
    test.loseReply = undefined
    expect(await call()).toEqual(result)
    expect(await call('task-one')).toEqual(result)
    expect(test.jobs().claimDue(42, 'worker', 1_000, 5)).toEqual([])
    if (!result.sessionId) throw new Error('missing initial target')
    expect(test.engine().inputAdmission(result.sessionId, { first: false })).toBe(true)
  }))

it('only an explicit start can advance a reserved operation after loss before opening', () =>
  fixture(async (test) => {
    const call = (taskRef?: string, locale: 'en' | 'zh-CN' = 'en') =>
      test.engine().execute(
        {
          ...request('operation', taskRef),
          ...(taskRef === undefined ? {} : { locale }),
        },
        admission,
      )
    test.loseReply = 'before-open'
    await expect(call('task-one')).rejects.toThrow('worker unavailable before open')
    await test.restart()
    test.loseReply = undefined
    expect(await call()).toEqual({ state: 'pending', code: 'HANDOFF_RETRY_START' })
    expect(test.opened.size).toBe(0)
    expect(test.jobs().claimDue(42, 'worker', 1_000, 5)).toEqual([])
    expect(await call('other-task', 'zh-CN')).toEqual({
      state: 'refused',
      code: 'HANDOFF_OPERATION_CONFLICT',
    })
    expect(await call('task-one', 'zh-CN')).toMatchObject({ state: 'queued', workspaceId: 'project-id' })
  }))

it('rolls back both queue insertion and queued receipt when their transaction fails', () =>
  fixture(async (test) => {
    test.loseReply = 'queue-transition'
    const result = await test.engine().execute(request('operation', 'task-one'), admission)
    expect(result.state).toBe('unknown')
    await test.restart()
    expect(test.jobs().claimDue(42, 'worker', 1_000, 5)).toEqual([])
    expect(await test.engine().execute(request('operation'), admission)).toEqual(result)
  }))

async function inputFixture(
  directory: string,
  engine: TaskHandoffEngine,
  options: {
    authorize?: () => Promise<ClientModuleHandoffAdmission>
    beforeOrdinaryAdmission?(): Promise<void>
    afterWorkerLock?(): void
  } = {},
) {
  const call = (taskRef?: string) => engine.execute(request('input-race', taskRef), admission)
  const { sessionId } = await call('task-one')
  if (!sessionId) throw new Error('handoff did not open its original target')
  const pending = engine.pending(sessionId)
  if (pending?.phase !== 'queued') throw new Error('handoff did not queue its original wake')
  const commandId = pending.wakeId
  const services = createSupervisorProfileServices({
    profile,
    profileHash: profile,
    clock: () => 42,
    repo: undefined,
    runtime: {
      profileDirectory: async () => directory,
      manager: {
        inventory: async () => ({
          packages: [{ id: proof.packageId, enabled: true, trusted: true, blockers: [], entry: lockEntry }],
        }),
      },
    },
    ownership: { resolve: () => ({ principalId: 'local' }) },
    workspaces: {
      restoreBinding: async () => ({ workspaceId: pending.workspaceId, canonicalRoot: pending.cwd }),
    },
    registry: {
      open: async () => ({
        inflight: true,
        session: {
          inspectHandoffInput: async () => (await session.inspectFirstInput()) ?? null,
          deliverSystemInput,
        },
      }),
    },
    pool: {
      acquireSharedWorker: async () => ({
        command: async (method: string) => {
          if (method !== 'boundWake.read' && method !== 'boundWake.require')
            throw new Error(`unexpected command ${method}`)
          return {
            bindingId: sessionId,
            sessionId,
            handoff: true,
            profileId: profile,
            activationId: 'active',
            producerOwner: proof.extension,
            producerPackageId: proof.packageId,
            producerIntegrity: proof.integrity,
            laneId: session.lane,
            generationId: profile,
            actorId: session.d.actor.id,
          }
        },
      }),
    },
    handoffs: { engine, directory, authorize: options.authorize ?? (async () => admission) },
  } as unknown as Parameters<typeof createSupervisorProfileServices>[0])
  const lock = {
    ...emptyLock(profile, '0.1.0'),
    resolvedProfileHash: `sha256-${'0'.repeat(64)}`,
    seams: Object.fromEntries(
      ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((name) => [
        name,
        { provider: 'local' },
      ]),
    ),
    policySnapshot: { capabilityCeiling: ['ui'], workspacePackages: 'require-project-trust' as const },
    packages: { [proof.packageId]: lockEntry },
  }
  writeLock(directory, lock)
  const store = createPackageUiStorage(directory)
  await store.write({
    version: 1,
    grants: [
      {
        epoch: readPackageUiEpoch(directory, grant.packageId, lockEntry, true),
        grant,
        reviewId: 'review',
        actor: 'owner',
      },
    ],
    decisions: [{ packageId: grant.packageId, id: grant.approvalId }],
    operations: [],
    revocations: [],
  })
  const { session } = await openSession({
    provider: fakeProvider([]),
    inputAdmission: async (id, first) => {
      if (!first) await options.beforeOrdinaryAdmission?.()
      if (!services.handoffInputAdmission(sessionId, { first, commandId: id }))
        throw rpcError('SEMANTIC_REJECTED', { reason: 'HANDOFF_FIRST_INPUT_RESERVED' })
    },
  })
  const host = {
    profile: { name: profile, hash: profile },
    ordinaryConvergence() {
      options.afterWorkerLock?.()
      return { ok: true, rows: [{ id: proof.backendRows[0], state: 'active' }] }
    },
  } as unknown as Host
  const deliverSystemInput = (params: Record<string, unknown>) =>
    handleCommand(
      session as HostSession,
      {
        kind: 'command',
        requestId: 'handoff-delivery',
        method: 'deliverSystemInput',
        params,
      },
      { host, aborts: new Map() },
    )
  const wake = () =>
    deliverSystemInput({
      commandId,
      laneId: session.lane,
      generationId: profile,
      targetActorId: session.d.actor.id,
      targetActorOrg: session.d.actor.org,
      actor: { id: proof.extension, org: 'local', role: 'extension', deptPath: [], attrs: {} },
      handoff: { directory, proof: admission.start.proof },
      system: { source: proof.extension, type: action.start, summary: 'Accepted task', data: null },
    })
  const ordinary = () =>
    session.enqueue('next-turn', {
      actor: session.d.actor,
      commandId: 'ordinary',
      content: [{ type: 'text', text: 'Ordinary prompt' }],
    })
  return { call, session, commandId, ordinary, wake, boundWake: services.boundWake, lock, store }
}

it('refuses concurrent ordinary input without waiting on the first wake package lock', () =>
  fixture(async ({ directory, engine }) => {
    const ordinaryHasCoreLock = Promise.withResolvers<void>()
    const workerHasPackageLock = Promise.withResolvers<void>()
    const nestedPackageLock = Promise.withResolvers<'nested package lock'>()
    const releaseOrdinary = Promise.withResolvers<void>()
    const stopNestedLock = new AbortController()
    const input = await inputFixture(directory, engine(), {
      authorize: () => {
        const result = withLock(directory, async () => admission, { signal: stopNestedLock.signal })
        nestedPackageLock.resolve('nested package lock')
        return result
      },
      async beforeOrdinaryAdmission() {
        ordinaryHasCoreLock.resolve()
        await releaseOrdinary.promise
      },
      afterWorkerLock: () => workerHasPackageLock.resolve(),
    })
    const ordinary = input.ordinary().then(
      () => 'accepted',
      (error: unknown) => {
        expect(error).toMatchObject({ data: { reason: 'HANDOFF_FIRST_INPUT_RESERVED' } })
        return 'reserved'
      },
    )
    let wake: Promise<unknown> | undefined
    try {
      await Promise.race([ordinaryHasCoreLock.promise, ordinary])
      wake = input.wake()
      await Promise.race([workerHasPackageLock.promise, wake])
      releaseOrdinary.resolve()
      expect(await Promise.race([ordinary, nestedPackageLock.promise])).toBe('reserved')
      const seq = await wake
      expect(await input.session.inspectFirstInput()).toMatchObject({ seq, commandId: input.commandId })
    } finally {
      releaseOrdinary.resolve()
      stopNestedLock.abort()
      await Promise.allSettled([ordinary, wake])
      await input.session.close()
    }
  }))

it.each(['approval', 'package'])(
  'keeps the first slot through unavailable %s evidence and releases it on verified revocation',
  (source) =>
    fixture(async ({ directory, engine }) => {
      const input = await inputFixture(directory, engine())
      const denied = { data: { reason: 'HANDOFF_FIRST_INPUT_RESERVED' } }
      try {
        const validApproval = await input.store.read()
        if (source === 'approval') await input.store.write({ version: 'unreadable' })
        else await writeFile(lockPath(directory), '{')
        await expect(input.ordinary()).rejects.toMatchObject(denied)
        expect(await input.session.inspectFirstInput()).toBeUndefined()
        expect(await input.call()).toMatchObject({ state: 'queued' })

        await input.store.write(validApproval)
        writeLock(directory, input.lock)
        await expect(input.ordinary()).rejects.toMatchObject(denied)
        await withLock(directory, async () => {
          if (source === 'approval')
            await input.store.write({
              version: 1,
              grants: [],
              decisions: [{ packageId: grant.packageId, id: 'revoked' }],
              operations: [],
              revocations: [{ approvalId: grant.approvalId, actor: 'owner' }],
            })
          else
            writeLock(directory, {
              ...input.lock,
              packages: {
                [grant.packageId]: { ...lockEntry, state: { ...lockEntry.state, enabled: false } },
              },
            })
        })
        const seq = await input.ordinary()
        expect(await input.session.inspectFirstInput()).toEqual({ seq, pending: true })
        expect(await input.call()).toMatchObject({ state: 'refused', code: 'HANDOFF_TARGET_REVOKED' })
        await expect(input.wake()).rejects.toMatchObject({
          data: { reason: 'HANDOFF_AUTHORIZATION_UNAVAILABLE' },
        })
      } finally {
        await input.session.close()
      }
    }),
)

it('keeps the first slot when bound wake authorization cannot read the approval journal', () =>
  fixture(async ({ directory, engine, jobs }) => {
    const journal = createPackageUiStorage(directory)
    const input = await inputFixture(directory, engine(), {
      async authorize() {
        if ((await journal.read()) === undefined) throw rpcError('CAPABILITY_DENIED')
        return admission
      },
    })
    try {
      const [job] = jobs().claimDue(42, 'worker', 1_000, 1)
      if (!job) throw new Error('handoff did not queue its original wake')
      const signal = new AbortController().signal
      const validApproval = await journal.read()
      await rm(join(directory, 'additive-ui-approvals.json'))
      await expect(input.boundWake(job, signal)).rejects.toMatchObject({
        data: { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' },
      })
      await expect(input.ordinary()).rejects.toMatchObject({
        data: { reason: 'HANDOFF_FIRST_INPUT_RESERVED' },
      })
      expect(await input.call()).toMatchObject({ state: 'queued' })
      expect(await input.session.inspectFirstInput()).toBeUndefined()

      await journal.write(validApproval)
      await expect(input.boundWake(job, signal)).resolves.toMatchObject({ reason: 'delivered' })
      expect(await input.session.inspectFirstInput()).toMatchObject({ commandId: input.commandId })
      expect(await input.call()).toMatchObject({ state: 'completed' })
    } finally {
      await input.session.close()
    }
  }))

it('attributes wake navigationCard from locked handoff proof or producerPackageId, drops when absent, and skips on refusal', async () => {
  const card: NavigationCardPayload = {
    surface: {
      id: 'task-card',
      revision: 1,
      title: 'Task Update',
      placement: { inline: true, workbench: false, preferred: 'inline' },
      components: [
        {
          id: 'detail',
          kind: 'detail-card',
          dataKey: 'summary',
          fields: [{ key: 'status', label: 'Status' }],
        },
      ],
      data: { summary: { status: 'Ready' } },
      actions: [],
    },
    navigation: {
      label: 'Open Task',
      pageId: 'tasks.detail',
      selection: { taskId: 'task-1' },
    },
  }
  const delivered: Array<Record<string, unknown>> = []
  let bindingOverrides: Record<string, unknown> = {}
  let owned = true
  const makeBinding = () => ({
    bindingId: 'b-1',
    sessionId: 'sess-1',
    profileId: profile,
    activationId: 'active',
    producerOwner: 'plugin/0123456789abcdef',
    producerIntegrity: proof.integrity,
    laneId: 'main',
    generationId: profile,
    actorId: 'local',
    ...bindingOverrides,
  })
  const baseInput = {
    profile,
    profileHash: profile,
    clock: () => 42,
    repo: undefined,
    runtime: {
      profileDirectory: async () => '/unused',
      manager: {
        inventory: async () => ({
          packages: [{ id: '@sample/tasks', enabled: true, trusted: true, blockers: [], entry: lockEntry }],
        }),
      },
    },
    ownership: { resolve: () => (owned ? { principalId: 'local' } : undefined) },
    workspaces: {
      restoreBinding: async () => ({ workspaceId: 'ws-1', canonicalRoot: '/project' }),
    },
    registry: {
      open: async () => ({
        inflight: true,
        session: {
          deliverSystemInput: async (params: Record<string, unknown>) => {
            delivered.push(params)
            return delivered.length
          },
        },
      }),
    },
    pool: {
      acquireSharedWorker: async () => ({
        command: async () => makeBinding(),
      }),
    },
  } as unknown as Parameters<typeof createSupervisorProfileServices>[0]
  const services = createSupervisorProfileServices(baseInput)
  const directDelivery = createBoundWakeDelivery(baseInput, {
    read: async () => makeBinding(),
    resolve: async () => ({ binding: makeBinding(), active: true }),
    require: async () => makeBinding(),
  })

  const makeJob = (idempotencyKey: string) => ({
    idempotencyKey,
    sessionKey: 'sess-1',
    profileHash: profile,
    payload: {
      pluginNotification: {
        bindingId: 'b-1',
        event: { name: 'tasks.done', summary: 'Task finished' },
        delivery: 'next-turn' as const,
        navigationCard: card,
      },
    },
    schedule: { kind: 'once' as const },
    status: 'active' as const,
    attempts: 0,
    maxAttempts: 8,
    backoffMs: 1000,
    delayUntil: 42,
    stalledCounter: 0,
    protected: true,
    createdAt: 42,
    updatedAt: 42,
  })
  const signal = new AbortController().signal

  bindingOverrides = { producerPackageId: '@sample/tasks' }
  await expect(services.boundWake(makeJob('wake:trusted'), signal)).resolves.toEqual({
    reason: 'delivered',
    seq: 1,
  })
  expect(delivered[0]).toMatchObject({
    commandId: 'wake:trusted',
    navigationCard: { packageId: '@sample/tasks', card },
  })

  bindingOverrides = {}
  await expect(services.boundWake(makeJob('wake:missing-pkg-auth'), signal)).resolves.toEqual({
    reason: 'refused',
    code: 'TARGET_REVOKED',
  })
  expect(delivered).toHaveLength(1)
  await expect(directDelivery.boundWake(makeJob('wake:missing-pkg'), signal)).resolves.toEqual({
    reason: 'delivered',
    seq: 2,
  })
  expect(delivered[1]).toMatchObject({ commandId: 'wake:missing-pkg' })
  expect(delivered[1]).not.toHaveProperty('navigationCard')

  owned = false
  bindingOverrides = { producerPackageId: '@sample/tasks' }
  await expect(services.boundWake(makeJob('wake:rejected'), signal)).resolves.toEqual({
    reason: 'refused',
    code: 'TARGET_REVOKED',
  })
  expect(delivered).toHaveLength(2)

  await fixture(async ({ directory, engine, jobs }) => {
    const input = await inputFixture(directory, engine())
    try {
      const [job] = jobs().claimDue(42, 'worker', 1_000, 1)
      if (!job || !('pluginNotification' in job.payload)) throw new Error('missing handoff wake job')
      const jobWithCard = {
        ...job,
        payload: {
          pluginNotification: {
            ...job.payload.pluginNotification,
            navigationCard: card,
          },
        },
      }
      await expect(input.boundWake(jobWithCard, signal)).resolves.toMatchObject({ reason: 'delivered' })
      const inboxCards = await input.session.scan({ type: 'x/core/inbox-navigation-card', limit: 10 })
      expect(inboxCards).toHaveLength(1)
      expect(inboxCards[0]?.data).toMatchObject({
        version: 1,
        packageId: proof.packageId,
        commandId: input.commandId,
        card,
      })
    } finally {
      await input.session.close()
    }
  })
})

it('wires session-pinned package UI component declarations into BoundWakeService enqueue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agh-wake-custom-'))
  const storage = createSqliteStorage({ file: join(dir, 'jobs.sqlite') })
  const tables = adaptHostTables(storage.tables('@agnes/daemon'))
  const repo = new JobsRepo(tables.table('jobs'), () => 42)
  try {
    const profileDir = join(dir, 'profiles', profile)
    const pkgDir = join(dir, 'pkg-tasks')
    await mkdir(join(pkgDir, 'dist'), { recursive: true })
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: '@sample/tasks', version: '1.0.0' }))
    await writeFile(join(pkgDir, 'dist', 'index.js'), 'export default {}\n')
    const rowId = clientModuleRowIdForContribution('@sample/tasks', 'panel', 1, 'panel')
    const source: RuntimePluginSnapshot = {
      generation: 1,
      trusted: true,
      snapshot: {
        snapshotId: integrity,
        integrity,
        profile,
        packageId: '@sample/tasks',
        version: '1.0.0',
        treeIntegrity: hashDirectory(pkgDir, { exclude: [] }),
        capabilityHash: capabilityHash({ dependencies: {} }),
        directory: pkgDir,
        contributions: [
          {
            kind: 'client',
            id: 'panel',
            rowId,
            path: './client/agnes.client.json',
            client: {
              id: 'panel',
              entry: './dist/index.js',
              intelligentComponents: [
                {
                  kind: '@sample/tasks/task-card@1',
                  propsSchema: {
                    type: 'object',
                    properties: { status: { type: 'string' } },
                    required: ['status'],
                    additionalProperties: false,
                  },
                  maxPropsBytes: 512,
                  fallback: 'Task summary',
                  accessibility: { label: 'Task card', keyboard: true },
                },
              ],
            },
          },
        ],
      },
    }
    const store = new RuntimeGenerationSnapshotStore(profileDir)
    const gen = store.create(
      buildRuntimeTarget({
        rows: [
          createPluginRow({
            id: rowId,
            plugin: `@sample/tasks@${integrity}/client`,
            snapshotDigest: integrity,
            exportName: 'client',
            entryRevision: integrity,
            extrasRevision: 'none',
            mountRevision: 'v1',
            runtime: 'in-process',
            disabled: false,
          }),
        ],
        resources: { mcp: [], skills: {} },
        resourceRevision: '1'.repeat(64),
        compositeRevision: '2'.repeat(64),
      }),
      [source],
      'test',
    )
    store.pin('sess-pinned', gen.id, [])

    const bindingFor = (sessionId: string) => ({
      bindingId: `b-${sessionId}`,
      sessionId,
      profileId: profile,
      activationId: 'active',
      producerOwner: 'plugin/0123456789abcdef',
      producerIntegrity: integrity,
      producerPackageId: '@sample/tasks',
      laneId: 'main',
      generationId: gen.id,
      actorId: 'local',
    })
    const services = createSupervisorProfileServices({
      profile,
      profileHash: profile,
      clock: () => 42,
      repo,
      runtime: {
        profileDirectory: async () => profileDir,
        manager: {
          inventory: async () => ({
            packages: [{ id: '@sample/tasks', enabled: true, trusted: true, blockers: [], entry: lockEntry }],
          }),
        },
      },
      ownership: { resolve: () => ({ principalId: 'local' }) },
      workspaces: { restoreBinding: async () => ({ workspaceId: 'ws-1', canonicalRoot: '/project' }) },
      registry: {
        open: async () => {
          throw new Error('unused')
        },
      },
      pool: {
        acquireSharedWorker: async () => ({
          command: async (_method: string, params: { bindingId: string }) =>
            params.bindingId === 'b-sess-pinned' ? bindingFor('sess-pinned') : bindingFor('sess-unpinned'),
        }),
      },
    } as unknown as Parameters<typeof createSupervisorProfileServices>[0])

    const customCard: NavigationCardPayload = {
      surface: {
        id: 'task-custom-1',
        revision: 1,
        title: 'Task Update',
        placement: { inline: true, workbench: false, preferred: 'inline' },
        components: [
          {
            id: 'task',
            kind: '@sample/tasks/task-card@1',
            dataKey: 'task',
            fallback: 'Task summary',
            actionIds: [],
          },
        ],
        data: { task: { status: 'done' } },
        actions: [],
      },
      navigation: { label: 'Open Task', pageId: 'tasks.detail', selection: { taskId: '1' } },
    }
    const receipt = await services.ownedWake({
      owner: 'plugin/0123456789abcdef',
      integrity,
      action: 'enqueue',
      input: {
        target: { bindingId: 'b-sess-pinned' },
        idempotencyKey: 'wake-custom-pinned',
        event: { name: 'tasks.done', summary: 'Done' },
        navigationCard: customCard,
      },
    })
    expect(receipt).toMatchObject({ state: 'queued' })

    await expect(
      services.ownedWake({
        owner: 'plugin/0123456789abcdef',
        integrity,
        action: 'enqueue',
        input: {
          target: { bindingId: 'b-sess-unpinned' },
          idempotencyKey: 'wake-custom-unpinned',
          event: { name: 'tasks.done', summary: 'Done' },
          navigationCard: customCard,
        },
      }),
    ).rejects.toMatchObject({
      message: 'INVALID_PARAMS',
      data: { code: 'UNDECLARED_CUSTOM_COMPONENT' },
    })
  } finally {
    await storage.close()
    await rm(dir, { recursive: true, force: true })
  }
})
