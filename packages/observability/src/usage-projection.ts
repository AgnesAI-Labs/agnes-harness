import { AsyncLocalStorage } from 'node:async_hooks'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { UsageStorageBudget } from './usage-budget.js'
import { lockUsageDirectory, usageDirectory, usageFailure, usageNames } from './usage-journal.js'
import { ResidentUsageIndex } from './usage-resident-index.js'
/**
 * Rows the disposable projection keeps in memory; colder pages spill to its private files. Most rows
 * are written once and read again only by an export (cuts, changed views) or never, so 2 MiB holds
 * the pages a fold still touches without keeping the rest resident.
 */
const PROJECTION_RESIDENT_BYTES = 2 * 1024 * 1024
export interface UsageProjection {
  get<T>(key: string): Promise<T | undefined>
  set(key: string, value: unknown | null): Promise<void>
  next<T>(prefix: string, after?: string): Promise<[string, T] | undefined>
  floor<T>(prefix: string, at: string): Promise<[string, T] | undefined>
  transaction<T>(work: () => Promise<T>): Promise<T>
  close(): Promise<void>
}
/**
 * Generic disposable storage; the injecting semantic owner alone chooses keys and values. Every
 * open discards earlier files and the owner rebuilds from verified source, so a transaction only
 * needs in-process atomicity: pages stay resident up to a bound and nothing is published.
 */
export async function openUsageProjection(options: {
  directory: string
  budget: UsageStorageBudget
  signal?: AbortSignal
}): Promise<UsageProjection> {
  const lifetime = new AbortController(),
    signal = options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal
  await usageDirectory(options.directory)
  const account = options.budget.account(options.directory),
    unlock = await lockUsageDirectory(options.directory, account)
  const measure = async () => {
    let bytes = 0
    for await (const name of usageNames(options.directory))
      bytes += lstatSync(join(options.directory, name)).size
    account.replace(bytes)
  }
  const index = new ResidentUsageIndex(
    options.directory,
    (bytes, control) => account.reserve(bytes, control),
    (bytes) => account.release(bytes),
    signal,
    PROJECTION_RESIDENT_BYTES,
  )
  const scope = new AsyncLocalStorage<object>()
  let tail = Promise.resolve(),
    closing = false,
    closeWork: Promise<void> | undefined,
    failed = false,
    operations = 0
  let transaction: object | undefined
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    if (closing) return Promise.reject(usageFailure('usageStoreClosed'))
    const next = tail.then(async () => {
      signal.throwIfAborted()
      if (failed) throw usageFailure('storageBlocked')
      return work()
    })
    tail = next.then(
      () => {},
      () => {},
    )
    return next
  }
  const read = <T>(work: () => Promise<T>) =>
    transaction && scope.getStore() === transaction ? work() : serial(work)
  try {
    await measure()
    await index.reset()
    await measure()
  } catch (error) {
    unlock()
    throw error
  }
  return {
    get: <T>(key: string) => read(async () => index.get<T>(key)),
    next: <T>(prefix: string, after?: string) => read(() => index.next<T>(prefix, after)),
    floor: <T>(prefix: string, at: string) => read(() => index.floor<T>(prefix, at)),
    async set(key, value) {
      if (!transaction || scope.getStore() !== transaction) throw usageFailure('usageIndexTransactionMissing')
      if (++operations > 4096) throw usageFailure('usageIndexTransactionTooLarge')
      await index.set(key, value)
    },
    transaction(work) {
      if (transaction && scope.getStore() === transaction) return work()
      return serial(async () => {
        transaction = {}
        operations = 0
        try {
          await index.begin()
          const result = await scope.run(transaction, work)
          signal.throwIfAborted()
          index.commit()
          return result
        } catch (error) {
          // Readers are fenced before cleanup. This generation cannot silently resume partial state.
          failed = true
          account.quarantine()
          try {
            await index.rollback()
            await measure()
            failed = false
          } catch (cleanup) {
            throw new AggregateError([error, cleanup], 'usageIndexRecoveryFailed', { cause: error })
          }
          throw error
        } finally {
          transaction = undefined
        }
      })
    },
    close() {
      if (closeWork) return closeWork
      closing = true
      lifetime.abort()
      closeWork = (async () => {
        await tail
        try {
          await index.drainCleanup()
        } finally {
          unlock()
        }
      })()
      return closeWork
    },
  }
}
