import { lstatSync, renameSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const waiting = new Int32Array(new SharedArrayBuffer(4))

export function isWindowsSharingError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = 'code' in error && typeof error.code === 'string' ? error.code : ''
  if (code === 'EBUSY') return true
  if (code && code !== 'UNKNOWN' && code !== 'EIO') return false
  const win32Code = 'win32Code' in error ? error.win32Code : undefined
  return win32Code === 32 || win32Code === 33
}

export function isWindowsBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = 'code' in error && typeof error.code === 'string' ? error.code : ''
  if (['EPERM', 'EACCES', 'EBUSY'].includes(code)) return true
  if (code && code !== 'UNKNOWN' && code !== 'EIO') return false
  const win32Code = 'win32Code' in error ? error.win32Code : undefined
  return [5, 32, 33].includes(win32Code as number)
}

/** Sync callers cannot yield; bound retries for transient Windows sharing violations (never EACCES). */
export function retryWindowsSharingSync<T>(windows: boolean, action: () => T, budgetMs = 50): T {
  const deadline = performance.now() + budgetMs
  for (;;) {
    try {
      return action()
    } catch (error) {
      if (!windows || !isWindowsSharingError(error) || performance.now() >= deadline) throw error
      Atomics.wait(waiting, 0, 0, 5)
    }
  }
}

/** Sync callers cannot yield; bound retries for transient Windows sharing/AV locks to `budgetMs`. */
export function retryWindowsBusySync<T>(windows: boolean, action: () => T, budgetMs = 100): T {
  const deadline = performance.now() + budgetMs
  for (;;) {
    try {
      return action()
    } catch (error) {
      if (!windows || !isWindowsBusyError(error) || performance.now() >= deadline) throw error
      Atomics.wait(waiting, 0, 0, 5)
    }
  }
}

/** Sync publication cannot yield; bound the wait for external Windows readers to 100 ms. The native
 * write-through rename reports a held destination as EACCES (win32 5), so it rides the same bound.
 * Never unlink the destination, retry a successful move, or hide a permanent refusal. */
export function replacePublishedFileSync(
  source: string,
  target: string,
  windows: boolean,
  rename: (source: string, target: string) => void = renameSync,
): void {
  retryWindowsBusySync(windows, () => rename(source, target))
}

/** No-replace directory move with bounded Windows transient-lock retries only when `target` is absent. */
export function renameDirectoryNoReplaceWithRetrySync(
  source: string,
  target: string,
  _rawTarget: string,
  windows: boolean,
  move: (from: string, to: string) => void,
): void {
  retryWindowsBusySync(windows, () => {
    if (windows && lstatSync(target, { throwIfNoEntry: false }) !== undefined)
      throw Object.assign(new Error('Target exists'), { code: 'EEXIST' })
    try {
      move(source, target)
    } catch (error) {
      if (windows && isWindowsBusyError(error) && lstatSync(target, { throwIfNoEntry: false }) !== undefined)
        throw Object.assign(new Error('Target exists'), { code: 'EEXIST' })
      throw error
    }
  })
}

function assertPrivateRealDirectorySync(
  directory: string,
  protect: boolean,
  hasPrivateDacl: (path: string) => boolean,
  protectDirectory: (path: string) => void,
): void {
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw Object.assign(new Error('Expected a real directory'), { code: 'EACCES' })
  if (protect && !retryWindowsSharingSync(true, () => hasPrivateDacl(directory))) protectDirectory(directory)
}

export function ensureWindowsPrivateDirectorySync(
  path: string,
  createPrivateDirectory: (path: string) => void,
  hasPrivateDacl: (path: string) => boolean,
  protectDirectory: (path: string) => void,
): void {
  const missing: string[] = []
  let cursor = resolve(path)
  for (;;) {
    try {
      assertPrivateRealDirectorySync(cursor, missing.length === 0, hasPrivateDacl, protectDirectory)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = dirname(cursor)
      if (parent === cursor) throw error
      missing.push(cursor)
      cursor = parent
    }
  }
  for (const directory of missing.reverse()) {
    try {
      createPrivateDirectory(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      assertPrivateRealDirectorySync(directory, true, hasPrivateDacl, protectDirectory)
    }
  }
}
