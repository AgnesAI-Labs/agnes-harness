import { AsyncLocalStorage } from 'node:async_hooks'
import type { ObserverReadPort, ObserverReadSnapshot } from '@agnes/observability/contract'

export type ObserverWorkerOwner = { generation: number; link: object }
/** One home budget, independent of Worker/Host generations. It never grants data authority. */
export function createObserverSourceBudget(deps: {
  owner(): ObserverWorkerOwner | undefined
  acquireOwner(): Promise<ObserverWorkerOwner>
}) {
  const callbacks = new AsyncLocalStorage<boolean>(),
    nestedReads = new AsyncLocalStorage<{ id: string; owner: ObserverWorkerOwner }>()
  let occupied = false
  const waiters: (() => void)[] = [],
    drained: (() => void)[] = []
  let authority: { id: string; owner: ObserverWorkerOwner; nested: Promise<unknown> } | undefined
  const acquire = async (signal: AbortSignal): Promise<() => void> => {
    if (callbacks.getStore()) throw Error('observerRecursiveSource')
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        const at = waiters.indexOf(enter)
        if (at >= 0) waiters.splice(at, 1)
        reject(signal.reason)
      }
      const enter = () => {
        signal.removeEventListener('abort', cancel)
        occupied = true
        resolve()
      }
      if (!occupied) enter()
      else {
        waiters.push(enter)
        signal.addEventListener('abort', cancel, { once: true })
      }
    })
    let released = false
    return () => {
      if (released) return
      released = true
      occupied = false
      waiters.shift()?.()
      if (!occupied) for (const done of drained.splice(0)) done()
    }
  }
  const run = async <T>(signal: AbortSignal, operation: () => Promise<T>) => {
    const release = await acquire(signal)
    try {
      signal.throwIfAborted()
      return await operation()
    } finally {
      release()
    }
  }
  return {
    acquire,
    drain: () =>
      occupied
        ? new Promise<void>((resolve) => {
            drained.push(resolve)
          })
        : Promise.resolve(),
    requireNested(id: string, owner: ObserverWorkerOwner | undefined): void {
      const scope = nestedReads.getStore(),
        current = deps.owner()
      if (
        !scope ||
        scope.id !== id ||
        !owner ||
        scope.owner.link !== owner.link ||
        scope.owner.generation !== owner.generation ||
        authority?.id !== id ||
        authority.owner.link !== owner.link ||
        authority.owner.generation !== owner.generation ||
        current?.link !== owner.link ||
        current.generation !== owner.generation
      )
        throw Error('observerSourceReentryDenied')
    },
    callback<T>(operation: () => Promise<T>): Promise<T> {
      return callbacks.run(true, operation)
    },
    async authority<T>(
      id: string,
      signal: AbortSignal,
      operation: () => Promise<T>,
      capturedOwner?: ObserverWorkerOwner,
    ): Promise<T> {
      return run(signal, async () => {
        const owner = capturedOwner ?? (await deps.acquireOwner())
        if (capturedOwner) {
          const current = deps.owner()
          if (current?.link !== capturedOwner.link || current.generation !== capturedOwner.generation)
            throw Error('observerOwnerChanged')
        }
        const active = { id, owner, nested: Promise.resolve() as Promise<unknown> }
        authority = active
        try {
          return await operation()
        } finally {
          await active.nested.catch(() => undefined)
          authority = undefined
        }
      })
    },
    async nested<T>(
      id: string,
      owner: ObserverWorkerOwner,
      signal: AbortSignal,
      operation: () => Promise<T>,
    ): Promise<T> {
      const active = authority
      const assert = () => {
        const current = deps.owner()
        if (
          !active ||
          authority !== active ||
          active.id !== id ||
          active.owner.generation !== owner.generation ||
          active.owner.link !== owner.link ||
          current?.generation !== owner.generation ||
          current.link !== owner.link
        )
          throw Error('observerSourceReentryDenied')
        signal.throwIfAborted()
      }
      assert()
      const work = active!.nested
        .catch(() => undefined)
        .then(() => {
          assert()
          return nestedReads.run({ id, owner }, operation)
        })
      active!.nested = work
      return work
    },
    source(raw: ObserverReadPort): ObserverReadPort {
      return {
        ...raw,
        scan: (id, query, signal) => run(signal, () => raw.scan(id, query, signal)),
        integrityAt: (id, seq, signal) => run(signal, () => raw.integrityAt(id, seq, signal)),
        snapshot: async (id, toSeq, signal) => {
          const release = await acquire(signal)
          let lease: ObserverReadSnapshot
          try {
            signal.throwIfAborted()
            lease = raw.snapshot
              ? await raw.snapshot(id, toSeq, signal)
              : {
                  scan: (query, caller) => raw.scan(id, { ...query, toSeq, limit: query.limit }, caller),
                  integrityAt: (seq, caller) => raw.integrityAt(id, seq, caller),
                  close: async () => {},
                }
          } catch (error) {
            release()
            throw error
          }
          let closing: Promise<void> | undefined
          const close = () =>
            (closing ??= Promise.resolve()
              .then(() => lease.close())
              .finally(() => {
                signal.removeEventListener('abort', cancel)
                release()
              }))
          const cancel = () => {
            void close().catch(() => undefined)
          }
          signal.addEventListener('abort', cancel, { once: true })
          if (signal.aborted) {
            await close()
            signal.throwIfAborted()
          }
          return { scan: lease.scan.bind(lease), integrityAt: lease.integrityAt.bind(lease), close }
        },
      }
    },
  }
}
