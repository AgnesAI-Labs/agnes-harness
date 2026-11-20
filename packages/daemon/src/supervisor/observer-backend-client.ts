import { randomUUID } from 'node:crypto'
import type { ObserverBackendOperation, ObserverReadPort } from '@agnes/observability/contract'
import type { WorkerPool } from './worker-pool.js'

/** Authenticated existing Worker link; leases never reconnect to a replacement Worker. */
export function createObserverBackendClient(pool: WorkerPool, signal: AbortSignal) {
  const deliveries = new Map<string, Set<() => void>>()
  const exits = new WeakMap<object, Map<number, Promise<boolean>>>()
  const captureExit = (owner: NonNullable<ReturnType<WorkerPool['businessWorker']>>) => {
    let generations = exits.get(owner.link)
    if (!generations) {
      generations = new Map()
      exits.set(owner.link, generations)
    }
    let proof = generations.get(owner.generation)
    if (!proof) {
      proof =
        typeof pool.waitForGenerationExit === 'function'
          ? pool.waitForGenerationExit('@shared', owner.generation)
          : new Promise<boolean>(() => {})
      generations.set(owner.generation, proof)
    }
    return proof
  }
  const afterUnknown = async (proof: Promise<boolean>, error: unknown): Promise<never> => {
    if ((await proof) !== true) await new Promise<void>(() => {})
    throw error
  }
  const closeOriginal = async (
    id: string | undefined,
    leaseId: string,
    owner: NonNullable<ReturnType<WorkerPool['businessWorker']>>,
    proof: Promise<boolean>,
  ) => {
    try {
      await owner.link.command('observer.backend', {
        id,
        operation: 'snapshot.close',
        input: { leaseId },
        runId: randomUUID(),
      })
    } catch (error) {
      await afterUnknown(proof, error)
    }
  }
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
    const sameOwner = () =>
      pool.businessWorker()?.generation === current?.generation &&
      pool.businessWorker()?.link === current?.link
    if (!current || current.link !== link || (!cleanup && !sameOwner())) throw Error('observerOwnerChanged')
    const exit =
      owner !== undefined ||
      operation === 'snapshot.open' ||
      operation === 'snapshot.close' ||
      operation === 'otlp.root' ||
      operation === 'head' ||
      operation === 'origin.child'
        ? captureExit(current)
        : undefined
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
    let result: unknown,
      replied = false
    try {
      caller.throwIfAborted()
      try {
        result = await link.command(
          'observer.backend',
          { id, operation, input, runId },
          {
            onReply: () => {
              replied = true
            },
          },
        )
      } catch (error) {
        if (exit && !replied) await afterUnknown(exit, error)
        throw error
      }
    } finally {
      caller.removeEventListener('abort', cancel)
      if (id) {
        const active = deliveries.get(id)
        active?.delete(cancel)
        if (!active?.size) deliveries.delete(id)
      }
    }
    if (caller.aborted || (!cleanup && !sameOwner())) {
      const leaseId =
        operation === 'snapshot.open' && result && typeof result === 'object'
          ? (result as { leaseId?: string }).leaseId
          : undefined
      if (leaseId && exit) await closeOriginal(id, leaseId, current, exit)
      if (!sameOwner()) throw Error('observerOwnerChanged')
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
  const snapshot = async (
    id: string,
    toSeq: number,
    caller: AbortSignal,
    pinned?: NonNullable<ReturnType<WorkerPool['businessWorker']>>,
  ): Promise<import('@agnes/observability/contract').ObserverReadSnapshot> => {
    const link = pinned?.link ?? (await pool.acquireSharedWorker())
    const owner = pinned ?? pool.businessWorker()
    if (!owner || owner.link !== link) throw Error('observerOwnerChanged')
    const opened = (await backend(id, 'snapshot.open', { toSeq }, caller, owner)) as {
      supported: boolean
      leaseId?: string
    }
    if (!opened.supported || !opened.leaseId) {
      if (pinned) throw Error('observerSourceUnsupported')
      return {
        scan: (query, abort) => read.scan(id, { ...query, toSeq, limit: query.limit }, abort),
        integrityAt: (seq, abort) => read.integrityAt(id, seq, abort),
        close: async () => {},
      }
    }
    const leaseId = opened.leaseId,
      exit = captureExit(owner)
    let closed: Promise<void> | undefined
    const close = () =>
      (closed ??= closeOriginal(id, leaseId, owner, exit).finally(() =>
        caller.removeEventListener('abort', cancel),
      ))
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
  read.snapshot = (id, toSeq, caller) => snapshot(id, toSeq, caller)
  return {
    backend,
    read,
    /**
     * A1: `otlp.child` only through the currently captured Worker; it never acquires one. Null means the
     * Worker answered with a refusal (the Host has no such live child); a transport failure throws.
     */
    async child(id: string, caller: AbortSignal) {
      const owner = pool.businessWorker()
      if (!owner) throw Error('observerOwnerChanged')
      try {
        return await backend(id, 'otlp.child', { version: 1, childSessionId: id }, caller, owner)
      } catch (error) {
        // A reply error is the plain frame error; link loss, timeouts and owner changes are Error instances.
        if (error && typeof error === 'object' && !(error instanceof Error) && 'code' in error) return null
        throw error
      }
    },
    readOwned(owner: NonNullable<ReturnType<WorkerPool['businessWorker']>>): ObserverReadPort {
      return {
        list: (cursor, limit, caller) =>
          backend(undefined, 'list', { cursor, limit }, caller, owner) as ReturnType<
            ObserverReadPort['list']
          >,
        scan: (id, query, caller) =>
          backend(id, 'scan', query, caller, owner) as ReturnType<ObserverReadPort['scan']>,
        integrityAt: (id, seq, caller) =>
          backend(id, 'integrityAt', { seq }, caller, owner) as Promise<string>,
        privacy: (id, caller) =>
          backend(id, 'privacy', {}, caller, owner) as ReturnType<ObserverReadPort['privacy']>,
        snapshot: (id, toSeq, caller) => snapshot(id, toSeq, caller, owner),
      }
    },
    fence: (id: string) => {
      for (const cancel of deliveries.get(id) ?? []) cancel()
    },
  }
}
