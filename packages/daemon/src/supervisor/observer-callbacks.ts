import type { ObserverBackendCommand } from '@agnes/observability/contract'
import type { ObserverCoordinatorOptions } from '@agnes/observability/observer'
import type { StartSupervisorOptions } from './assembly-options.js'
import type { createObserverSourceBudget } from './observer-source-budget.js'
/** Page callbacks may perform local I/O, but must defer source-reading writer work until close. */
export function observerCallbacks(
  options: StartSupervisorOptions,
  budget: ReturnType<typeof createObserverSourceBudget>,
  backend: ObserverBackendCommand,
): Pick<ObserverCoordinatorOptions, 'onContext' | 'onCommitted' | 'authorizeExport' | 'onExport'> {
  return {
    ...(options.observerContext
      ? {
          onContext: (
            batch: import('@agnes/observability/observer').ObserverSourceBatch,
            caller: AbortSignal,
          ) => budget.callback(() => options.observerContext!(batch, caller)),
        }
      : {}),
    onCommitted: (batch, caller) =>
      budget.callback(() => options.observerCommitted?.(batch, caller) ?? Promise.resolve()),
    ...(options.observerExportAuthority
      ? {
          authorizeExport: (id: string, seqs: readonly number[], caller: AbortSignal) =>
            budget.callback(() => options.observerExportAuthority!(id, seqs, caller)),
        }
      : {}),
    onExport: async (batch, caller) => {
      await budget.callback(() => backend(batch.sessionId, 'deliver', batch, caller))
    },
  }
}
