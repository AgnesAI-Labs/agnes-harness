import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { InstalledInventory } from './inventory.js'

// Small policy/lock files are change sentinels for pending and settled reuse. A verifying read
// checks current policy and the installed trees itself.
export const readBoundary = (
  directory: string,
  files = ['agnes-lock.json', 'plugin-capabilities.json', 'package-sources.json'],
): string =>
  files
    .map((file) => {
      try {
        const stat = statSync(join(directory, file), { bigint: true })
        return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
        throw error
      }
    })
    .join('|')

type ReadOptions = Readonly<{ fresh?: boolean; purpose?: 'asset-delivery' }>
type Read = {
  boundary: string
  directory: string
  promise: Promise<InstalledInventory>
  verification: object | undefined
  queued?: { purpose: ReadOptions['purpose'] }
}

/** A scan can share an in-flight result within its verification scope. Fresh readers must join before locking. */
export function createInventoryReads() {
  const pending = new Map<string, Read>()
  const latest = new Map<string, Read>()
  const settled = new Map<string, { boundary: string; inventory: InstalledInventory }>()
  // Only settled callers can reuse a completed scan. Never publish one across an invalidation.
  let epoch = 0
  function forget(key: string) {
    pending.delete(key)
    latest.delete(key)
    settled.delete(key)
    epoch++
  }
  return {
    forget,
    cut: (key: string) => pending.delete(key),
    settled(key: string, directory: string) {
      const kept = settled.get(key)
      return kept && kept.boundary === readBoundary(directory) ? kept.inventory : undefined
    },
    read(
      key: string,
      directory: string,
      opts: ReadOptions,
      verification: object | undefined,
      start: (onLock: () => void, clear: () => void) => Promise<InstalledInventory>,
    ) {
      const prior = pending.get(key)
      const boundary = readBoundary(directory)
      if (
        prior?.boundary === boundary &&
        prior.directory === directory &&
        prior.verification === verification &&
        (!opts.fresh || (prior.queued && prior.queued.purpose === opts.purpose))
      )
        return prior.promise
      if (opts.fresh) forget(key)
      const atStart = epoch
      // withLock may enter before start returns. Close only this scan's fresh admission.
      let started = false
      let read: Read | undefined
      const onLock = () => {
        started = true
        if (read) delete read.queued
      }
      const clear = () => {
        if (pending.get(key) === read) pending.delete(key)
      }
      const reading = start(onLock, clear).finally(clear)
      read = { directory, boundary, promise: reading, verification }
      if (opts.fresh && !started) read.queued = { purpose: opts.purpose }
      pending.set(key, read)
      latest.set(key, read)
      // An older scan can finish after a replacement even when the admission boundary matches again.
      const maySettle = () => {
        if (latest.get(key) !== read) return false
        latest.delete(key)
        return atStart === epoch
      }
      reading.then(
        (inventory) => {
          try {
            if (maySettle() && boundary === readBoundary(directory)) settled.set(key, { boundary, inventory })
          } catch {
            // An unreadable boundary leaves nothing to reuse.
          }
        },
        () => {
          maySettle()
          if (atStart === epoch) settled.delete(key)
        },
      )
      return reading
    },
  }
}
