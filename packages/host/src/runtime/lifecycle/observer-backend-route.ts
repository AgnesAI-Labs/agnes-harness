import type { ObserverBackendCommand } from '@agnes/observability/contract'
import type { Host } from './host.js'

/** One live source lease per facade. Existing leases retain their exact inner Host through drain. */
export function observerBackendRoute(owner: (id: string | undefined) => Host): ObserverBackendCommand {
  let opening = false
  type Lease = {
    id: string
    leaseId: string
    backend: ObserverBackendCommand
    close(): Promise<unknown>
    closing?: Promise<unknown>
  }
  let bound: Lease | undefined
  return async (id, operation, input, signal) => {
    signal.throwIfAborted()
    if (operation.startsWith('snapshot.') && operation !== 'snapshot.open') {
      const lease = bound
      if (!lease || id !== lease.id || (input as { leaseId?: string }).leaseId !== lease.leaseId)
        throw Error('observerSnapshotUnavailable')
      if (operation === 'snapshot.close') return lease.close()
      if (lease.closing) throw Error('observerSnapshotUnavailable')
      try {
        return await lease.backend(id, operation, input, signal)
      } catch (error) {
        await lease.close().catch(() => undefined)
        throw error
      }
    }
    const host = owner(id)
    const backend = host.observerBackend?.bind(host)
    if (!backend) throw Error('observerSourceUnsupported')
    if (operation !== 'snapshot.open') return backend(id, operation, input, signal)
    if (opening || bound) throw Error('observerSnapshotBusy')
    opening = true
    try {
      const result = (await backend(id, operation, input, signal)) as { supported: boolean; leaseId?: string }
      if (!result.supported || !result.leaseId || !id) return result
      const lease: Lease = {
        id,
        leaseId: result.leaseId,
        backend,
        close: () =>
          (lease.closing ??= backend(
            id,
            'snapshot.close',
            { leaseId: lease.leaseId },
            new AbortController().signal,
          ).finally(() => {
            signal.removeEventListener('abort', cancel)
            if (bound === lease) bound = undefined
          })),
      }
      const cancel = () => {
        void lease.close().catch(() => undefined)
      }
      bound = lease
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) {
        await lease.close()
        signal.throwIfAborted()
      }
      return result
    } finally {
      opening = false
    }
  }
}
