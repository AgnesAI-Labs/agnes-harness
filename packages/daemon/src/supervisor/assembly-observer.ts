import type { AssemblyLifetime } from './assembly-lifetime.js'
import type { AssemblyBase } from './assembly-options.js'
import type { StoresState } from './assembly-stores.js'
import { createSupervisorObserver } from './observer.js'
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
  lifetime.own({ stop: () => observer.dispose(), dispose: () => observer.dispose() })
  return observer
}
