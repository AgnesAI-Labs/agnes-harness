import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { UsageStorageBudget } from './usage-budget.js'
import {
  lockUsageDirectory,
  UsageSegments,
  usageDirectory,
  usageFailure,
  usageNames,
} from './usage-journal.js'
import { ResidentUsageIndex } from './usage-resident-index.js'

export { openCheckpointedControl } from './usage-checkpoint-control.js'
/**
 * Private owner decisions, not source accounting, grants, preparation or acknowledgement authority.
 * The synced journal is the authority; every open rebuilds its resident index from it.
 */
export async function openUsageControl(options: {
  directory: string
  budget: UsageStorageBudget
  signal: AbortSignal
}) {
  await usageDirectory(options.directory)
  const account = options.budget.account(options.directory),
    unlock = await lockUsageDirectory(options.directory, account)
  const measure = async () => {
    let size = 0
    for await (const name of usageNames(options.directory))
      size += lstatSync(join(options.directory, name)).size
    account.replace(size)
  }
  const reserve = (bytes: number, control: boolean) => account.reserve(bytes, control)
  const index = new ResidentUsageIndex(
    options.directory,
    reserve,
    (bytes) => account.release(bytes),
    options.signal,
  )
  const journal = new UsageSegments(options.directory, 'control', 32 * 1024, reserve, true, options.signal)
  let tail = Promise.resolve(),
    failed = false,
    closed = false
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(() => {
      options.signal.throwIfAborted()
      if (closed || failed) throw usageFailure('usageControlUnavailable')
      return work()
    })
    tail = next.then(
      () => {},
      () => {},
    )
    return next
  }
  try {
    await measure()
    await index.reset()
    await journal.recover(async (bytes) => {
      const row = JSON.parse(bytes.toString('utf8')) as { key: string; value: unknown }
      if (
        !row ||
        Object.keys(row).sort().join() !== 'key,value' ||
        typeof row.key !== 'string' ||
        row.key.length > 2048
      )
        throw usageFailure('usageControlCorrupt')
      try {
        await index.begin(true)
        await index.set(row.key, row.value)
        index.commit()
      } catch (error) {
        await index.rollback()
        throw error
      }
    })
    await measure()
  } catch (error) {
    try {
      journal.close()
    } finally {
      unlock()
    }
    throw error
  }
  return {
    get: <T>(key: string) => serial(async () => index.get<T>(key)),
    next: <T>(prefix: string, after?: string) => serial(() => index.next<T>(prefix, after)),
    set: (key: string, value: unknown) =>
      serial(async () => {
        if (key.length > 2048) throw usageFailure('usageControlInvalid')
        // The index takes a value only after its row was synced, and recovery keeps the last row
        // per key. A row repeating the current value text therefore changes nothing durable.
        const text = JSON.stringify(value)
        if (text !== undefined && index.holds(key, text)) return
        const bytes = Buffer.from(JSON.stringify({ key, value }) + '\n')
        if (bytes.length > 32 * 1024) throw usageFailure('usageControlInvalid')
        // Once the journal bytes may have reached the file, the index cannot prove what it holds.
        let written = false
        try {
          await index.begin(true)
          await index.set(key, value)
          await journal.append(bytes, () => {
            written = true
          })
          index.commit()
        } catch (error) {
          failed = written
          account.quarantine()
          try {
            await index.rollback()
            await measure()
          } catch (cleanup) {
            failed = true
            throw new AggregateError([error, cleanup], 'usageControlUnavailable')
          }
          throw error
        }
      }),
    async close() {
      closed = true
      await tail
      try {
        await index.drainCleanup()
      } finally {
        try {
          journal.close()
        } finally {
          unlock()
        }
      }
    },
  }
}
