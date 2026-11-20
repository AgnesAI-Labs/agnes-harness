import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ObserverBackendOperation } from '@agnes/observability/contract'
import { createObserverCoordinator } from '@agnes/observability/observer'
import type { AssemblyBase } from './assembly-options.js'
import type { StoresState } from './assembly-stores.js'
import { createObserverActivation, drainObserver } from './observer-activation.js'
import { createObserverBackendClient } from './observer-backend-client.js'
import { observerCallbacks } from './observer-callbacks.js'
import { createObserverContinuity } from './observer-continuity.js'
import {
  createObserverOriginDiscovery,
  createObserverOriginRecovery,
  type ExistingObserverSession,
} from './observer-origin-recovery.js'
import { createObserverOtlpRuntime } from './observer-otlp-runtime.js'
import { createObserverPolicyPhysicalStorage } from './observer-policy-checkpoint.js'
import { createObserverPolicyRuntime } from './observer-policy-runtime.js'
import { createHomeObserverRequestGate } from './observer-request-gate.js'
import { createObserverRequests } from './observer-requests.js'
import { createObserverSourceBudget } from './observer-source-budget.js'
import * as channel3 from './observer-trajectory-home.js'
import { createObserverUsageOwner } from './observer-usage.js'
import type { createHomeUsageDelivery } from './observer-usage-delivery.js'
import type { WorkerPool } from './worker-pool.js'

/** This lifetime is created only after the canonical home's daemon lock has been acquired. */
export function createSupervisorObserver(
  state: AssemblyBase & StoresState,
  pool: WorkerPool,
  session: (id: string, signal: AbortSignal) => Promise<import('./remote-session.js').RemoteSession>,
  existingSession?: ExistingObserverSession,
) {
  const abort = new AbortController(),
    signal = abort.signal
  const physical = createObserverPolicyPhysicalStorage({ ...observerLocation(state), signal })
  let delivery: ReturnType<typeof channel3.withTrajectory>
  let pending: Promise<void> | undefined
  let coordinator: ReturnType<typeof createObserverCoordinator> | undefined,
    workerGeneration: number | undefined
  const client = createObserverBackendClient(pool, signal)
  const { backend, read: rawRead, fence: cancelDeliveries } = client
  const budget = homeObserverSourceBudget(pool)
  const read = budget.source(rawRead)
  const withSourceBudget = <T>(
    id: string,
    caller: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
  ) => {
    const joined = AbortSignal.any([signal, caller])
    return budget.authority(id, joined, () => operation(joined))
  }
  const gate = createHomeObserverRequestGate(state, pool, withSourceBudget, session)
  const fence = createSessionFence(gate, cancelDeliveries, () => delivery)
  state.o.observerFenceRequests = fence
  const continuity = createSupervisorContinuity(
    state,
    pool,
    physical,
    budget,
    backend,
    (input, original) => otlp.recovery(input, original),
    createObserverOriginRecovery({
      pool,
      budget,
      client,
      mixed: (id, control, caller) => usage.delivery.verifyRecovery(id, control, caller),
    }),
  )

  let policy: ReturnType<typeof createObserverPolicyRuntime>
  let usage: ReturnType<typeof createObserverUsageOwner>
  const otlp = createObserverOtlpRuntime({
    home: state.ownerHome,
    ownerGeneration: String(state.lock.owner.generation),
    pool,
    signal,
    backend,
    source: withSourceBudget,
    policy: () => policy,
    usage: () => usage,
  })
  policy = supervisorPolicy({
    ...{ state, pool, signal, physical, read, continuity, budget, backend, session, withSourceBudget, otlp },
    ...{ child: client.child, existing: existingSession },
    notify: (id) => coordinator?.notify(id),
    ...channel3.policy(policyFence, gate, cancelDeliveries, () => delivery),
    changed: () => void activation.evaluate(),
  })
  state.o.observerRequestAuthority ??= policy.authority
  const openUsage = () =>
    openSupervisorUsage(state, {
      read,
      backend,
      signal,
      storage: physical,
      authority: withSourceBudget,
      beforeProjectionOpen: otlp.beforeProjectionOpen,
      reserveRecovery: otlp.reserveRecovery,
    })
  usage = openUsage()
  let usageGeneration: number | undefined
  const deliveryOptions = { state, pool, gate, signal, withSourceBudget, backend, physical, read }
  const openDelivery = () => channel3.withTrajectory(deliveryOptions, usage.delivery)
  delivery = openDelivery()
  const ownerQueue = createOwnerQueue(signal),
    serializeOwner = ownerQueue.run
  const tick = () => serializeOwner(reconcile)
  const activation = createObserverActivation({
    signal,
    observing: policy.observing,
    retained: () => existsSync(join(state.ownerHome, 'observability', 'usage', 'control')),
    wake: () => wake(),
  })
  async function reconcile() {
    if (signal.aborted) return
    const work = await activation.next()
    if (work === 'drain') {
      const closed = async () => {
        const old = coordinator
        coordinator = workerGeneration = undefined
        await old?.dispose()
      }
      if (await drainObserver({ signal, coordinator: closed, delivery, otlp, usage })) activation.drained()
    }
    if (work !== 'reconcile') return
    await policy.prepare()
    await pool.acquireSharedWorker()
    const generation = pool.businessWorker()?.generation
    if (!generation) return
    if (generation !== workerGeneration) {
      await coordinator?.dispose()
      if (usageGeneration !== undefined && usageGeneration !== generation) {
        otlp.ownerChanged()
        await otlp.prepareReset()
        await delivery.close()
        await usage.close()
        otlp.projectionClosed()
        usage = openUsage()
        delivery = openDelivery()
      }
      usageGeneration = generation
      workerGeneration = generation
      coordinator = openSupervisorCoordinator({
        state,
        read,
        signal,
        budget,
        backend,
        usage,
        otlp,
        discover: createObserverOriginDiscovery({
          pool,
          budget,
          signal,
          ...(existingSession ? { existingSession } : {}),
          operatedChild: (id, caller) => policy.authority.childLive(id, caller),
        }),
        ...channel3.wakes(() => ({ policy, delivery })),
        sourceReady: async (id) => {
          await policy.sourceReady(id)
          await otlp.recover(id)
        },
      })
    }
    await coordinator!.tick()
    usage.sourceUnavailable(coordinator!.sourceUnsupported)
  }
  const ownerChanged = () => {
    policy.ownerChanged()
    gate.invalidate()
    void delivery.close().catch(() => undefined)
    workerGeneration = undefined
    void coordinator?.dispose().catch(() => undefined)
  }
  const wake = () => {
    if (workerGeneration !== undefined && pool.businessWorker()?.generation !== workerGeneration)
      ownerChanged()
    if (!signal.aborted && !pending)
      pending = tick()
        .catch(() => undefined)
        .finally(() => {
          pending = undefined
        })
  }
  // Shutdown's stop phase: refuse new work, but do not wait for work that only the later worker
  // drain releases (a pending shared-worker acquisition, an exit proof).
  const stop = () => {
    abort.abort()
    activation.stop()
    gate.close()
  }
  return {
    policy,
    otlpHealth: () => ({ ...otlp.health(), coordinator: coordinator?.health() }),
    get delivery() {
      return delivery
    },
    get usage() {
      return usage
    },
    reconcile: tick,
    rebuildUsage: (...args: Parameters<typeof usage.rebuild>) =>
      serializeOwner(() => usage.rebuild(...args)).finally(activation.settle),
    discardUsage: (...args: Parameters<typeof usage.discard>) =>
      serializeOwner(() => usage.discard(...args)).finally(activation.settle),
    /** Starts the tick only when the owner has a channel enabled (off by default). */
    start: () => void activation.start(),
    activation: activation.status,
    notify(id: string) {
      coordinator?.notify(id)
    },
    gate,
    ownerChanged,
    withSourceBudget,
    source: read,
    request: createObserverRequests({
      state,
      pool,
      signal,
      budget,
      continuity,
      notify: (id) => coordinator?.notify(id),
      fence,
      otlp: otlp.request,
      child: (id) => policy.authority.child(id),
    }),
    stop,
    async dispose() {
      stop()
      await coordinator?.dispose()
      await delivery.close()
      await pending
      await ownerQueue.drain()
      await budget.drain()
      await otlp.close()
      await usage.close()
      await policy.close()
    },
  }
}

function openSupervisorCoordinator(options: {
  state: AssemblyBase & StoresState
  read: import('@agnes/observability/contract').ObserverReadPort
  signal: AbortSignal
  budget: ReturnType<typeof createObserverSourceBudget>
  backend: ReturnType<typeof createObserverBackendClient>['backend']
  usage: ReturnType<typeof createObserverUsageOwner>
  otlp: ReturnType<typeof createObserverOtlpRuntime>
  discover: ReturnType<typeof createObserverOriginDiscovery>
  wakeDelivery(id: string): void
  sourceReady(id: string): Promise<void>
  trajectoryContext(id: string, head: number): Promise<void>
}) {
  const { state, read, signal, budget, backend, usage, otlp, discover, wakeDelivery, sourceReady } = options
  return createObserverCoordinator({
    read,
    signal,
    discover,
    ancestry: (id, caller) =>
      backend(id, 'ancestry', {}, caller) as Promise<readonly { key: string; throughSeq: number }[]>,
    privacyParents: (id, caller) =>
      backend(id, 'privacyParents', {}, caller) as Promise<
        readonly { key: string; throughSeq: number }[] | null
      >,
    ...observerCallbacks(
      {
        ...state.o,
        observerContext: async (batch, caller) => {
          await usage.consume(batch, caller)
          await state.o.observerContext?.(batch, caller)
        },
        observerCommitted: async (batch, caller) => {
          await usage.consume(batch, caller)
          await state.o.observerCommitted?.(batch, caller)
        },
      },
      budget,
      backend,
    ),
    ...(state.o.observerExportAuthority
      ? {}
      : {
          stageExport: otlp.stage,
          onDetachedPage: otlp.detached,
          detachedEvents: otlp.detachedEvents,
          // The committed callback above only re-folds events the context callback already folded
          // (the fold skips them), so only an injected committed hook needs the page read again.
          detachedRead: (id: string) => !!state.o.observerCommitted || otlp.detachedRead(id),
        }),
    ...usageContextHooks(usage, wakeDelivery, sourceReady, options.trajectoryContext),
  })
}

function usageContextHooks(
  usage: ReturnType<typeof createObserverUsageOwner>,
  wake: (id: string) => void,
  sourceReady: (id: string) => Promise<void>,
  trajectory: (id: string, head: number) => Promise<void>,
) {
  return {
    beforeContext: async (id: string, head: number, caller: AbortSignal) => {
      // Channel 3 recovers and wakes from this fixed head itself, independent of local usage below.
      await trajectory(id, head).catch(() => undefined)
      // Only a live Host creation capability can enroll; local materialization does not depend on it.
      try {
        await usage.beforeContext(id, head, caller)
        // Discovery already attempted local repair before the unchanged-head shortcut.
      } catch (error) {
        await usage.blocked(id, error).catch(() => undefined)
        throw error
      }
    },
    afterContext: async (id: string, head: number, digest: string, caller: AbortSignal) => {
      try {
        await usage.afterContext(id, head, digest, caller)
        await sourceReady(id)
        wake(id)
      } catch (error) {
        await usage.blocked(id, error).catch(() => undefined)
        throw error
      }
    },
  }
}

function createOwnerQueue(signal: AbortSignal) {
  let tail = Promise.resolve()
  return {
    run<T>(work: () => Promise<T>) {
      const operation = tail.then(() => {
        signal.throwIfAborted()
        return work()
      })
      tail = operation.then(
        () => {},
        () => {},
      )
      return operation
    },
    drain: () => tail,
  }
}

function observerLocation(state: AssemblyBase) {
  return {
    home: state.ownerHome,
    profile: state.o.profile.name,
    ...(state.o.profile.persistence === undefined
      ? { persistence: join(state.o.config.dataDir, 'sessions.db') }
      : {}),
    privateRoot: state.o.observerContinuityRoot ?? join(homedir(), '.agh-observer-continuity'),
  }
}
function openSupervisorUsage(
  state: AssemblyBase,
  options: Pick<
    import('./observer-usage-context.js').ObserverUsageOptions,
    'read' | 'backend' | 'signal' | 'storage' | 'authority' | 'beforeProjectionOpen' | 'reserveRecovery'
  >,
) {
  return createObserverUsageOwner({
    ...observerLocation(state),
    ...options,
    current: (id) => state.o.observerRequestAuthority?.current(id, 'usage'),
  })
}
function policyFence(
  gate: ReturnType<typeof createHomeObserverRequestGate>,
  delivery: () => ReturnType<typeof createHomeUsageDelivery>,
  cancel: (id: string) => void,
) {
  return (
    affected: readonly import('./observer-policy-contract.js').ObserverPolicyChannel[],
    id?: string,
  ) => {
    if (id) gate.fence(id, affected)
    else gate.invalidate(affected)
    if (affected.includes('usage')) {
      if (id) delivery()?.fence(id)
      else delivery()?.fenceAll()
    }
    if (affected.includes('otlp') && id) cancel(id)
  }
}

function homeObserverSourceBudget(pool: WorkerPool) {
  return createObserverSourceBudget({
    owner: () => pool.businessWorker(),
    acquireOwner: async () => {
      await pool.acquireSharedWorker()
      const owner = pool.businessWorker()
      if (!owner) throw Error('observerOwnerChanged')
      return owner
    },
  })
}

function createSupervisorContinuity(
  state: AssemblyBase & StoresState,
  pool: WorkerPool,
  physical: ReturnType<typeof createObserverPolicyPhysicalStorage>,
  budget: ReturnType<typeof homeObserverSourceBudget>,
  backend: ReturnType<typeof createObserverBackendClient>['backend'],
  admitRecovery: NonNullable<Parameters<typeof createObserverContinuity>[0]['admitRecovery']>,
  verifyRecovery: NonNullable<Parameters<typeof createObserverContinuity>[0]['verifyRecovery']>,
) {
  const continuityRead = (
    id: string,
    operation: ObserverBackendOperation,
    input: unknown,
    caller: AbortSignal,
  ) => {
    const owner = pool.businessWorker()
    budget.requireNested(id, owner)
    return backend(id, operation, input, caller, owner)
  }
  return createObserverContinuity({
    root: state.o.observerContinuityRoot ?? join(homedir(), '.agh-observer-continuity'),
    openPrivate: physical.openPrivate,
    admitRecovery,
    verifyRecovery,
    managedRoots: [state.ownerHome, state.o.config.dataDir, state.o.profileDir],
    location: async () => {
      if (state.o.profile.persistence !== undefined) throw Error('observerContinuityUnavailable')
      return {
        home: state.ownerHome,
        profile: state.o.profile.name,
        persistence: join(state.o.config.dataDir, 'sessions.db'),
      }
    },
    head: (id, caller) =>
      continuityRead(id, 'head', {}, caller) as ReturnType<
        Parameters<typeof createObserverContinuity>[0]['head']
      >,
    integrityAt: (id, seq, caller) => continuityRead(id, 'integrityAt', { seq }, caller) as Promise<string>,
  })
}

function createSessionFence(
  gate: ReturnType<typeof createHomeObserverRequestGate>,
  cancel: (id: string) => void,
  delivery: () => ReturnType<typeof createHomeUsageDelivery> | undefined,
) {
  return (id: string) => {
    gate.fence(id)
    cancel(id)
    delivery()?.fence(id)
  }
}

/** The home owner's policy runtime with this Observer's source, continuity and fence ports. */
function supervisorPolicy(o: {
  state: AssemblyBase & StoresState
  pool: WorkerPool
  signal: AbortSignal
  physical: ReturnType<typeof createObserverPolicyPhysicalStorage>
  read: import('@agnes/observability/contract').ObserverReadPort
  continuity: ReturnType<typeof createObserverContinuity>
  budget: ReturnType<typeof createObserverSourceBudget>
  backend: ReturnType<typeof createObserverBackendClient>['backend']
  session: (id: string, signal: AbortSignal) => Promise<import('./remote-session.js').RemoteSession>
  existing?: ExistingObserverSession | undefined
  child(id: string, signal: AbortSignal): Promise<unknown>
  withSourceBudget<T>(id: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T>
  otlp: ReturnType<typeof createObserverOtlpRuntime>
  trajectory: import('./observer-trajectory-policy.js').ObserverTrajectoryPort
  notify(id: string): void
  fence(channels: readonly import('./observer-policy-contract.js').ObserverPolicyChannel[], id?: string): void
  changed(): void
}) {
  const { pool, budget, continuity, backend } = o
  return createObserverPolicyRuntime({
    otlp: o.otlp,
    state: o.state,
    pool,
    signal: o.signal,
    storage: o.physical,
    read: o.read,
    continuity,
    inspectContinuity: (id, caller) => {
      const owner = pool.businessWorker()
      if (!owner) throw Error('observerOwnerChanged')
      return budget.nested(id, owner, caller, () => continuity.inspect(id, caller))
    },
    head: (id, caller, owner) =>
      backend(id, 'head', {}, caller, owner) as Promise<
        import('./observer-policy-recovery.js').ObserverPolicyRecoveryHead
      >,
    session: o.session,
    ...(o.existing ? { existing: o.existing } : {}),
    child: o.child,
    withSourceBudget: o.withSourceBudget,
    notify: o.notify,
    trajectory: o.trajectory,
    fence: o.fence,
    changed: o.changed,
  })
}
