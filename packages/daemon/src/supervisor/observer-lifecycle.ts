import type { ObservabilityProvider } from '@agnes/observability'
import type { AssemblyLifetime } from './assembly-lifetime.js'
/** Coalesce passive metadata independently of interaction callbacks; no event content is queued. */
export function observerLifecycle(provider: ObservabilityProvider | undefined) {
  let stop!: () => void
  const stopped = new Promise<void>((resolve) => {
    stop = resolve
  })
  const pending = new Map<'daemon' | 'worker', Parameters<ObservabilityProvider['lifecycle']>>()
  let work: Promise<void> | undefined,
    scheduled = false,
    closed = false
  const drain = async () => {
    if (work) return work
    work = (async () => {
      while (pending.size) {
        const [key, args] = pending.entries().next().value!
        pending.delete(key)
        try {
          await Promise.race([Promise.resolve(provider?.lifecycle(...args)), stopped])
        } catch {
          /* Passive metadata. */
        }
      }
    })().finally(() => {
      work = undefined
    })
    return work
  }
  return {
    notify(...args: Parameters<ObservabilityProvider['lifecycle']>): void {
      if (closed) return
      pending.set(args[0], args)
      if (!scheduled) {
        scheduled = true
        setImmediate(() => {
          scheduled = false
          void drain()
        })
      }
    },
    async close() {
      closed = true
      if (!work) void drain()
      pending.clear()
      stop()
      await work
    },
  }
}

/** Worker transitions synchronously fence source/request ownership before passive metadata. */
export function workerObserverLifecycle(
  provider: ObservabilityProvider | undefined,
  lifetime: AssemblyLifetime,
  owner: () => { ownerChanged(): void } | undefined,
) {
  const lifecycle = observerLifecycle(provider)
  lifetime.own({ dispose: () => lifecycle.close() })
  return (phase: 'start' | 'stop' | 'restart', id: string) => {
    if (id === '@shared' || id.startsWith('@shared:')) owner()?.ownerChanged()
    lifecycle.notify('worker', phase, undefined, id)
  }
}
