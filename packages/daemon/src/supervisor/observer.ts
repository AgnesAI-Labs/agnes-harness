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
import { createObserverSourceBudget, type ObserverWorkerOwner } from './observer-source-budget.js'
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
    root: join(homedir(), '.agh-observer-continuity'),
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
  async function tick() {
    if (signal.aborted) return
    await pool.acquireSharedWorker()
    const generation = pool.businessWorker()?.generation
    if (!generation) return
    if (generation !== workerGeneration) {
      await coordinator?.dispose()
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
        ...observerCallbacks(state.o, budget, backend),
      })
    }
    await coordinator!.tick()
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
    async request(
      id: string,
      raw: unknown,
      workerSignal: AbortSignal,
      origin: ObserverWorkerOwner,
    ): Promise<unknown> {
      const caller = AbortSignal.any([signal, workerSignal])
      caller.throwIfAborted()
      const currentWorker = pool.businessWorker()
      if (
        !currentWorker ||
        origin.link !== currentWorker.link ||
        origin.generation !== currentWorker.generation
      )
        throw Error('observerOwnerChanged')
      if (!raw || typeof raw !== 'object') throw Error('observerAuthorityDenied')
      const { operation, input } = raw as { operation: string; input: Record<string, unknown> }
      if (operation === 'notify') {
        coordinator?.notify(id)
        return {}
      }
      if (operation === 'fence') {
        fence(id)
        return {}
      }
      if (operation === 'workspace') return (await state.workspaceCatalog.restoreBinding(id)).canonicalRoot
      const owner = state.sessionOwnership.resolve(id)
      if (!owner?.active) throw Error('observerAuthorityDenied')
      if (operation === 'export-admission') {
        if (
          !state.o.observerExportAuthority ||
          !Array.isArray(input.seqs) ||
          input.seqs.length > 64 ||
          input.seqs.some((seq) => !Number.isSafeInteger(seq))
        )
          throw Error('observerGrantInactive')
        return budget.callback(() => state.o.observerExportAuthority!(id, input.seqs as number[], caller))
      }
      if (operation === 'authorize') {
        const credential = input?.credential as { kind?: string } | undefined
        if (credential?.kind !== 'local') throw Error('observerAuthorityDenied')
        return { revision: 0, telemetryDisabled: false, destinations: [] }
      }
      if (operation === 'continuity.inspect')
        return budget.nested(id, origin, caller, () => continuity.inspect(id, caller))
      if (operation === 'continuity.enroll' && typeof input.streamId === 'string')
        return budget.nested(id, origin, caller, () =>
          continuity.enroll(id, input.streamId as string, caller),
        )
      if (operation === 'continuity.witness')
        return budget.nested(id, origin, caller, () =>
          continuity.witness(id, input as Parameters<typeof continuity.witness>[1], caller),
        )
      throw Error('observerAuthorityDenied')
    },
    async dispose() {
      abort.abort()
      if (timer) clearInterval(timer)
      gate.close()
      await coordinator?.dispose()
      await pending
      await budget.drain()
    },
  }
}
