import { randomUUID } from 'node:crypto'
import type { ObserverBackendOperation, ObserverReadPort } from '@agnes/observability/contract'
import type { WorkerPool } from './worker-pool.js'

/** Authenticated existing Worker link; leases never reconnect to a replacement Worker. */
export function createObserverBackendClient(pool: WorkerPool, signal: AbortSignal) {
  const deliveries = new Map<string, Set<() => void>>()
  const backend = async (
    id: string | undefined,
    operation: ObserverBackendOperation,
    input: unknown,
    caller = signal,
    owner?: ReturnType<WorkerPool['businessWorker']>,
  ): Promise<unknown> => {
    if (!(operation === 'snapshot.close' && owner)) caller = AbortSignal.any([signal, caller])
    caller.throwIfAborted()
    const link = owner?.link ?? (await pool.acquireSharedWorker())
    const current = owner ?? pool.businessWorker()
    const cleanup = operation === 'snapshot.close' && owner !== undefined
    if (
      !current ||
      current.link !== link ||
      (!cleanup && pool.businessWorker()?.generation !== current.generation)
    )
      throw Error('observerOwnerChanged')
    const runId = randomUUID()
    const cancel = () => {
      void link.command('observer.cancel', { runId }).catch(() => undefined)
    }
    if (operation === 'deliver' && id) {
      let active = deliveries.get(id)
      if (!active) {
        active = new Set()
        deliveries.set(id, active)
      }
      active.add(cancel)
    }
    caller.addEventListener('abort', cancel, { once: true })
    let result: unknown
    try {
      caller.throwIfAborted()
      result = await link.command('observer.backend', { id, operation, input, runId })
    } finally {
      caller.removeEventListener('abort', cancel)
      if (id) {
        const active = deliveries.get(id)
        active?.delete(cancel)
        if (!active?.size) deliveries.delete(id)
      }
    }
    if (caller.aborted || (!cleanup && pool.businessWorker()?.generation !== current.generation)) {
      const leaseId =
        operation === 'snapshot.open' && result && typeof result === 'object'
          ? (result as { leaseId?: string }).leaseId
          : undefined
      if (leaseId)
        await link
          .command('observer.backend', {
            id,
            operation: 'snapshot.close',
            input: { leaseId },
            runId: randomUUID(),
          })
          .catch(() => undefined)
      if (pool.businessWorker()?.generation !== current.generation) throw Error('observerOwnerChanged')
    }
    caller.throwIfAborted()
    return result
  }
  const read: ObserverReadPort = {
    list: (cursor, limit, caller) =>
      backend(undefined, 'list', { cursor, limit }, caller) as ReturnType<ObserverReadPort['list']>,
    scan: (id, query, caller) => backend(id, 'scan', query, caller) as ReturnType<ObserverReadPort['scan']>,
    integrityAt: (id, seq, caller) => backend(id, 'integrityAt', { seq }, caller) as Promise<string>,
    privacy: (id, caller) => backend(id, 'privacy', {}, caller) as ReturnType<ObserverReadPort['privacy']>,
  }
  read.snapshot = async (id, toSeq, caller) => {
    const link = await pool.acquireSharedWorker()
    const owner = pool.businessWorker()
    if (!owner || owner.link !== link) throw Error('observerOwnerChanged')
    const opened = (await backend(id, 'snapshot.open', { toSeq }, caller, owner)) as {
      supported: boolean
      leaseId?: string
    }
    if (!opened.supported || !opened.leaseId)
      return {
        scan: (query, abort) => read.scan(id, { ...query, toSeq, limit: query.limit }, abort),
        integrityAt: (seq, abort) => read.integrityAt(id, seq, abort),
        close: async () => {},
      }
    const leaseId = opened.leaseId
    let closed: Promise<void> | undefined
    const close = () =>
      (closed ??= backend(id, 'snapshot.close', { leaseId }, new AbortController().signal, owner)
        .then(() => undefined)
        .finally(() => caller.removeEventListener('abort', cancel)))
    const cancel = () => {
      void close().catch(() => undefined)
    }
    caller.addEventListener('abort', cancel, { once: true })
    const current = pool.businessWorker()
    if (
      caller.aborted ||
      signal.aborted ||
      current?.generation !== owner.generation ||
      current.link !== owner.link
    ) {
      await close()
      caller.throwIfAborted()
      signal.throwIfAborted()
      throw Error('observerOwnerChanged')
    }
    return {
      scan: (query, abort) =>
        backend(id, 'snapshot.scan', { leaseId, query }, abort, owner) as ReturnType<
          import('@agnes/observability/contract').ObserverReadSnapshot['scan']
        >,
      integrityAt: (seq, abort) =>
        backend(id, 'snapshot.integrity', { leaseId, seq }, abort, owner) as Promise<string>,
      close,
    }
  }
  return {
    backend,
    read,
    fence: (id: string) => {
      for (const cancel of deliveries.get(id) ?? []) cancel()
    },
  }
}
