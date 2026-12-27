import { constants, fstatSync, lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

export function desktopFilesAvailable() {
  return typeof process.getuid === 'function' && Number.isInteger(constants.O_NOFOLLOW)
}

export function ownerFilesAvailable() {
  return desktopFilesAvailable() || typeof process.getuid !== 'function'
}

export function requireSafe(ok: unknown, error = 'UNVERIFIED_HELPER'): asserts ok {
  if (!ok) throw new Error(error)
}

// The POSIX store retains its original on-disk names across upgrades. Hosts
// without owner and no-follow checks cannot open it or use it as a fallback.
export function storePath(home: string, name: 'history' | 'handoffs') {
  return join(home, 'mac-' + name)
}

export function present(path: string) {
  requireSafe(desktopFilesAvailable())
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}

export function directory(path: string) {
  requireSafe(desktopFilesAvailable())
  const stat = lstatSync(path, { bigint: true })
  requireSafe(
    stat.isDirectory() &&
      stat.uid === BigInt(process.getuid?.() ?? -1) &&
      !(stat.mode & 0o7022n) &&
      realpathSync.native(path) === path,
  )
  return stat
}

export function privateFile(path: string | number, error = 'UNVERIFIED_HELPER') {
  requireSafe(desktopFilesAvailable())
  const file = typeof path === 'number' ? fstatSync(path) : lstatSync(path)
  requireSafe(
    file.isFile() && file.nlink === 1 && file.uid === process.getuid?.() && !(file.mode & 0o7077),
    error,
  )
  return file
}

// Windows has no POSIX owner/mode bits. Require a regular single-link file;
// the AGH home directory is already restricted to the current Windows user.
export function ownerFile(path: string | number, error = 'INVALID_DESKTOP') {
  const file = typeof path === 'number' ? fstatSync(path) : lstatSync(path)
  requireSafe(
    file.isFile() &&
      file.nlink === 1 &&
      (desktopFilesAvailable()
        ? file.uid === process.getuid?.() && !(file.mode & 0o7077)
        : typeof process.getuid !== 'function'),
    error,
  )
  return file
}
