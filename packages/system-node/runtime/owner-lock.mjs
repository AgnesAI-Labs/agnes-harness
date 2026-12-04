import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { sep } from 'node:path'

const waiting = new Int32Array(new SharedArrayBuffer(4))
const windows = sep === '\\'
const isTransientBusy = (error) =>
  windows && (error?.code === 'EBUSY' || error?.code === 'EPERM' || error?.code === 'EACCES')

function retryWindowsBusy(action, budgetMs = 100) {
  const deadline = performance.now() + budgetMs
  for (;;) {
    try {
      return action()
    } catch (error) {
      if (!isTransientBusy(error) || performance.now() >= deadline) throw error
      Atomics.wait(waiting, 0, 0, 5)
    }
  }
}

export function pidExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists with higher privilege/isolation; only ESRCH proves it exited.
    return error.code !== 'ESRCH'
  }
}

export function readLockOwner(lock) {
  try {
    const bytes = retryWindowsBusy(() => readFileSync(lock, 'utf8')),
      holder = JSON.parse(bytes),
      token = holder?.token
    return holder && Number.isSafeInteger(holder.pid) && holder.pid > 0 && typeof token === 'string'
      ? {
          pid: holder.pid,
          ...(typeof holder.startId === 'string' && holder.startId ? { startId: holder.startId } : {}),
          token,
        }
      : undefined
  } catch {
    return undefined
  }
}

function removeLockFile(lock) {
  try {
    retryWindowsBusy(() => unlinkSync(lock))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

/** True when this holder created the lock; false only when it already exists. Any other failure is thrown. */
export function acquireOwnerFileLock(lock, owner) {
  const pending = `${lock}.${randomUUID()}.tmp`
  let acquired = false
  try {
    writeFileSync(pending, JSON.stringify(owner), { flag: 'wx', mode: 0o600, flush: true })
    try {
      retryWindowsBusy(() => linkSync(pending, lock))
      acquired = true
    } catch (error) {
      if (error.code !== 'EEXIST' && !(isTransientBusy(error) && existsSync(lock))) throw error
    }
  } catch (error) {
    try {
      removeLockFile(pending)
    } catch {
      // Preserve primary error.
    }
    throw error
  }
  try {
    removeLockFile(pending)
  } catch (cleanup) {
    // Never throw after lock acquisition (would leave `lock` orphaned and self-deadlock).
    if (!acquired) throw cleanup
  }
  return acquired
}

/**
 * Moves a lock whose owner was seen dead out of the way. If the lock found there is not the one that
 * was seen (it was released and re-acquired in between), the live owner's lock is put back.
 */
export function takeOverOwnerFileLock(lock, seenToken) {
  const away = `${lock}.${randomUUID()}.stale`
  try {
    retryWindowsBusy(() => renameSync(lock, away))
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  let removeAway = false
  try {
    if (readLockOwner(away)?.token === seenToken) {
      removeAway = true
      return
    }
    try {
      retryWindowsBusy(() => linkSync(away, lock))
      removeAway = true
    } catch (error) {
      if (error.code === 'EEXIST') removeAway = true
      else throw error
    }
  } finally {
    if (removeAway) {
      try {
        removeLockFile(away)
      } catch {
        // Inert `.stale` leftovers never block lock acquisition.
      }
    }
  }
}

/** Release only the owner observed by this holder; never remove another holder's lock. */
export function releaseOwnerFileLock(lock, token) {
  if (readLockOwner(lock)?.token === token) removeLockFile(lock)
}
