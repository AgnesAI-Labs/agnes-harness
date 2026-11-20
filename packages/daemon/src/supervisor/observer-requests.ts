import { isObserverRecoveryRequest } from '@agnes/observability/observer'
import type { AssemblyBase } from './assembly-options.js'
import type { StoresState } from './assembly-stores.js'
import type { createObserverContinuity } from './observer-continuity.js'
import type { createObserverSourceBudget, ObserverWorkerOwner } from './observer-source-budget.js'
import type { WorkerPool } from './worker-pool.js'

const CHILD_OPERATIONS = new Set([
  'authorize',
  'otlp.page',
  'otlp.authorize',
  'continuity.inspect',
  'continuity.enroll',
  'continuity.witness',
  'continuity.anchor',
  'continuity.repair-witness',
])
export function createObserverRequests(input: {
  state: AssemblyBase & StoresState
  pool: WorkerPool
  signal: AbortSignal
  budget: ReturnType<typeof createObserverSourceBudget>
  continuity: ReturnType<typeof createObserverContinuity>
  notify(id: string): void
  fence(id: string): void
  /** A usable operator entry of a live child (Observer-only; never an ordinary permission). */
  child?(id: string): boolean
  otlp?(
    id: string,
    operation: string,
    input: Record<string, unknown>,
    origin: ObserverWorkerOwner,
  ): Promise<unknown>
}) {
  const { state, pool, signal, budget, continuity, notify, fence, otlp, child } = input
  return async (
    id: string,
    raw: unknown,
    workerSignal: AbortSignal,
    origin: ObserverWorkerOwner,
  ): Promise<unknown> => {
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
      notify(id)
      return {}
    }
    if (operation === 'fence') {
      fence(id)
      return {}
    }
    if (operation === 'workspace') return (await state.workspaceCatalog.restoreBinding(id)).canonicalRoot
    const owner = state.sessionOwnership.resolve(id)
    // A child reaches only its own owner command authority, continuity and OTLP pages; never usage.
    if (
      !owner?.active &&
      !(
        child?.(id) &&
        (CHILD_OPERATIONS.has(operation) || (operation === 'export-admission' && !!input?.jobs))
      )
    )
      throw Error('observerAuthorityDenied')
    if (
      operation === 'otlp.page' ||
      operation === 'otlp.authorize' ||
      (operation === 'export-admission' && input?.jobs)
    ) {
      if (!otlp) throw Error('observerSourceUnsupported')
      return otlp(id, operation, input, origin)
    }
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
    if (operation === 'authorize.local-rebuild') {
      const local = state.o.observerRequestAuthority?.authorizeLocalRebuild
      if (!local) throw Error('observerSourceUnsupported')
      return budget.nested(id, origin, caller, async () => {
        await local(id, input?.credential, caller, input?.command as never)
        return {}
      })
    }
    if (operation === 'authorize') {
      const credential = input?.credential as { kind?: string } | undefined
      if (state.o.observerRequestAuthority?.policy)
        return budget.nested(id, origin, caller, () =>
          state.o.observerRequestAuthority!.policy!(id, input?.credential, caller, input?.command as never),
        )
      if (credential?.kind !== 'local') throw Error('observerAuthorityDenied')
      return { revision: 0, telemetryDisabled: false, destinations: [] }
    }
    if (operation === 'continuity.anchor' || operation === 'continuity.repair-witness') {
      const kind = operation === 'continuity.anchor' ? 'anchor' : 'witness'
      const execute = continuity.executeRecovery
      if (!execute || !isObserverRecoveryRequest(kind, input)) throw Error('observerRecoveryUnavailable')
      return budget.nested(id, origin, caller, async () => {
        const execution = execute.call(continuity, id, kind, input, caller)
        try {
          return await execution.result
        } finally {
          await execution.drained
        }
      })
    }
    if (operation === 'continuity.inspect')
      return budget.nested(id, origin, caller, () => continuity.inspect(id, caller))
    if (operation === 'continuity.enroll' && typeof input.streamId === 'string')
      return budget.nested(id, origin, caller, () => continuity.enroll(id, input.streamId as string, caller))
    if (operation === 'continuity.witness') {
      if (!continuity.executeWitness) throw Error('observerRecoveryUnavailable')
      return budget.nested(id, origin, caller, async () => {
        const execution = continuity.executeWitness(
          id,
          input as Parameters<typeof continuity.witness>[1],
          caller,
        )
        try {
          await execution.result
        } finally {
          await execution.drained
        }
      })
    }
    throw Error('observerAuthorityDenied')
  }
}
