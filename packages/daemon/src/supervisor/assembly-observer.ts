import type { ObservabilityProvider } from '@agnes/observability'
import type { AssemblyLifetime } from './assembly-lifetime.js'
import type { AssemblyBase } from './assembly-options.js'
import type { StoresState } from './assembly-stores.js'
import { createSupervisorObserver } from './observer.js'
import { workerObserverLifecycle } from './observer-lifecycle.js'
import type { WorkerRegistry } from './registry.js'
import type { SupervisorRegistry } from './registry-facade.js'
import type { WorkerPool } from './worker-pool.js'
/** Attach the one home owner to the existing cold-session writer resolver and shutdown order. */
export function openSupervisorObserver(
  state: AssemblyBase & StoresState,
  pool: WorkerPool,
  registry: WorkerRegistry,
  supervisorRegistry: SupervisorRegistry,
  lifetime: AssemblyLifetime,
) {
  const observer = createSupervisorObserver(
    state,
    pool,
    async (id, signal) => {
      if (!registry.get(id)) {
        const binding = await state.workspaceCatalog.restoreBinding(id)
        signal.throwIfAborted()
        await supervisorRegistry.open({
          key: id,
          cwd: binding.canonicalRoot,
          binding,
          resume: true,
          backendPurpose: 'observer',
        })
      }
      signal.throwIfAborted()
      return registry.require(id).session
    },
    async (id, owner, signal) => {
      signal.throwIfAborted()
      const current = pool.businessWorker(),
        session = registry.get(id)?.session
      if (
        current?.link !== owner.link ||
        current.generation !== owner.generation ||
        session?.generation !== owner.generation
      )
        return undefined
      return session
    },
  )
  // Stop only fences: in-flight Observer work can wait on the pool, which drains after this stop.
  lifetime.own({ stop: () => observer.stop(), dispose: () => observer.dispose() })
  return observer
}

/**
 * The worker pool's Observer callbacks. The pool is built before the supervisor Observer it reports
 * to, so both callbacks read that owner through `observer` when they are called.
 */
export function workerObserverHooks(
  provider: ObservabilityProvider | undefined,
  lifetime: AssemblyLifetime,
  observer: () => ReturnType<typeof openSupervisorObserver>,
): Pick<ConstructorParameters<typeof WorkerPool>[0], 'onLifecycle' | 'onObserverRequest'> {
  return {
    onLifecycle: workerObserverLifecycle(provider, lifetime, observer),
    onObserverRequest: (id, frame, signal, origin) => observer().request(id, frame.params, signal, origin),
  }
}
