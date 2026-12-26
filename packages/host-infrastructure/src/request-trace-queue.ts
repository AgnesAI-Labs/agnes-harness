import { mkdir } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { withConfigurationLock } from '@agnes/host-common/configuration-lock'

type BatchableWrite = { owner: object; reusable: () => boolean }
type Operation = {
  reconcile: () => Promise<void>
  batch?: BatchableWrite
  run: () => Promise<() => void>
  reject: (error: unknown) => void
}

const queues = new Map<string, Operation[]>()
const maxBatchSize = 2
const batchWindowMs = 5

async function drain(dir: string, pending: Operation[]): Promise<void> {
  let firstLock = true
  for (;;) {
    const head = pending.shift()
    if (!head) break
    const attempted = [head]
    const completed: (() => void)[] = []
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      // The process lock protects the directory from other workers' writes and collectors.
      await withConfigurationLock(`${dir}.lock.sqlite`, async () => {
        const deadline = performance.now() + batchWindowMs
        // Release the idle queue's first operation promptly. Each later lock can only reuse
        // the reconciliation for consecutive writes already waiting at acquisition.
        const batch = head.batch
        const size = firstLock || !batch ? 1 : Math.min(maxBatchSize, pending.length + 1)
        await head.reconcile()
        let current = head
        for (;;) {
          try {
            completed.push(await current.run())
          } catch (error) {
            const failed = current
            completed.push(() => failed.reject(error))
            break
          }
          const next = pending[0]
          if (
            attempted.length >= size ||
            !batch ||
            !next?.batch ||
            next.batch.owner !== batch.owner ||
            performance.now() >= deadline ||
            !batch.reusable()
          )
            break
          pending.shift()
          attempted.push(next)
          current = next
        }
      })
      // Operation results may be observed only once the lock transaction has closed.
      for (const complete of completed) complete()
    } catch (error) {
      // SQLite owns only the lock. Files already written cannot be rolled back or replayed.
      for (const operation of attempted) operation.reject(error)
    }
    firstLock = false
  }
  queues.delete(dir)
}

export function queueTraceOperation<T>(
  dir: string,
  reconcile: () => Promise<void>,
  action: () => Promise<T>,
  batch?: BatchableWrite,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const operation: Operation = {
      reconcile,
      ...(batch && { batch }),
      async run() {
        const value = await action()
        return () => resolve(value)
      },
      reject,
    }
    const pending = queues.get(dir)
    if (pending) pending.push(operation)
    else {
      const queue = [operation]
      queues.set(dir, queue)
      void drain(dir, queue)
    }
  })
}
