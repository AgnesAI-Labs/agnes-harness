import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ObserverBackendOperation } from '@agnes/observability/contract'
import { createObserverCoordinator } from '@agnes/observability/observer'
import type { AssemblyBase } from './assembly-options.js'
import type { StoresState } from './assembly-stores.js'
import { createObserverBackendClient } from './observer-backend-client.js'
import { observerCallbacks } from './observer-callbacks.js'
import { createObserverContinuity } from './observer-continuity.js'
import { createObserverRequestGate } from './observer-request-gate.js'
import { createObserverRequests } from './observer-requests.js'
import { createObserverSourceBudget } from './observer-source-budget.js'
import { createObserverUsageOwner } from './observer-usage.js'
import type { WorkerPool } from './worker-pool.js'

/** This lifetime is created only after the canonical home's daemon lock has been acquired. */
export function createSupervisorObserver(
  state: AssemblyBase & StoresState,
  pool: WorkerPool,
  session: (id: string, signal: AbortSignal) => Promise<import('./remote-session.js').RemoteSession>,
) {
  const abort = new AbortController(),
    signal = abort.signal
  let timer: ReturnType<typeof setInterval> | undefined, pending: Promise<void> | undefined
  let coordinator: ReturnType<typeof createObserverCoordinator> | undefined,
    workerGeneration: number | undefined
  const { backend, read: rawRead, fence: cancelDeliveries } = createObserverBackendClient(pool, signal)
  const budget = createObserverSourceBudget({
    owner: () => pool.businessWorker(),
    acquireOwner: async () => {
      await pool.acquireSharedWorker()
      const owner = pool.businessWorker()
      if (!owner) throw Error('observerOwnerChanged')
      return owner
    },
  })
  const read = budget.source(rawRead)
  const withSourceBudget = <T>(
    id: string,
    caller: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
  ) => {
    const joined = AbortSignal.any([signal, caller])
    return budget.authority(id, joined, () => operation(joined))
  }
  const gate = createObserverRequestGate({
    generation: () => `${state.lock.owner.generation}:${pool.businessWorker()?.generation ?? 'closed'}`,
    // No real receiver verifier/settings authority is installed yet. Source or wire JSON cannot
    // create a current external grant. The owner gate is installed even in this local-only state.
    current: (id, channel) => state.o.observerRequestAuthority?.current(id, channel),
    verify: (id, grant, attempt, caller) =>
      withSourceBudget(id, caller, async (caller) => {
        const authority = state.o.observerRequestAuthority
        if (!authority) throw Error('observerReceiverUnverified')
        const credential = await authority.credential(id, caller)
        const backend = await session(id, caller)
        const reply = (await backend.observerCommand(
          'admitRequest',
          { grant, attempt },
          credential,
          caller,
        )) as { attempt?: string }
        if (reply?.attempt !== attempt) throw Error('observerRequestFenced')
      }),
  })
  const fence = (id: string) => {
    gate.fence(id)
    cancelDeliveries(id)
  }
  state.o.observerFenceRequests = fence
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
  const continuity = createObserverContinuity({
    root: state.o.observerContinuityRoot ?? join(homedir(), '.agh-observer-continuity'),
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
  const openUsage = () =>
    createObserverUsageOwner({
      home: state.ownerHome,
      profile: state.o.profile.name,
      ...(state.o.profile.persistence === undefined
        ? { persistence: join(state.o.config.dataDir, 'sessions.db') }
        : {}),
      privateRoot: state.o.observerContinuityRoot ?? join(homedir(), '.agh-observer-continuity'),
      read,
      backend,
      signal,
      authority: withSourceBudget,
      current: (id) => state.o.observerRequestAuthority?.current(id, 'usage'),
    })
  let usage = openUsage(),
    usageGeneration: number | undefined
  const ownerQueue = createOwnerQueue(signal),
    serializeOwner = ownerQueue.run
  const tick = () => serializeOwner(reconcile)
  async function reconcile() {
    if (signal.aborted) return
    await pool.acquireSharedWorker()
    const generation = pool.businessWorker()?.generation
    if (!generation) return
    if (generation !== workerGeneration) {
      await coordinator?.dispose()
      if (usageGeneration !== undefined && usageGeneration !== generation) {
        await usage.close()
        usage = openUsage()
      }
      usageGeneration = generation
      workerGeneration = generation
      coordinator = createObserverCoordinator({
        read,
        signal,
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
        ...usageContextHooks(usage, (id, caller) =>
          withSourceBudget(id, caller, async (abort) =>
            (await session(id, abort)).observerCommand('reconcileLocal', {}, { kind: 'local' }, abort),
          ),
        ),
      })
    }
    await coordinator!.tick()
    usage.sourceUnavailable(coordinator!.health().state === 'observerSourceUnsupported')
  }
  const ownerChanged = () => {
    gate.invalidate()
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
  return {
    get usage() {
      return usage
    },
    reconcile: tick,
    rebuildUsage: (...args: Parameters<typeof usage.rebuild>) => serializeOwner(() => usage.rebuild(...args)),
    discardUsage: (...args: Parameters<typeof usage.discard>) => serializeOwner(() => usage.discard(...args)),
    start() {
      if (!timer) {
        timer = setInterval(wake, 5000)
        timer.unref()
        wake()
      }
    },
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
    }),
    async dispose() {
      abort.abort()
      if (timer) clearInterval(timer)
      gate.close()
      await coordinator?.dispose()
      await pending
      await ownerQueue.drain()
      await budget.drain()
      await usage.close()
    },
  }
}

function usageContextHooks(
  usage: ReturnType<typeof createObserverUsageOwner>,
  reconcile: (id: string, signal: AbortSignal) => Promise<unknown>,
) {
  return {
    beforeContext: async (id: string, head: number, caller: AbortSignal) => {
      // Only a live Host creation capability can enroll; local materialization does not depend on it.
      try {
        await usage.beforeContext(id, head, caller)
        await reconcile(id, caller).catch(() => undefined)
      } catch (error) {
        await usage.blocked(id, error).catch(() => undefined)
        throw error
      }
    },
    afterContext: async (id: string, head: number, digest: string, caller: AbortSignal) => {
      try {
        await usage.afterContext(id, head, digest, caller)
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
