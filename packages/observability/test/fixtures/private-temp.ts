import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPrivateDirectorySync, createPrivateFileSync } from '@agnes/system-node'

/**
 * A fresh test root created private, as an admitted home is. POSIX `mkdtemp` is already 0700, but
 * on Windows its directory only inherits the temporary folder's entries, and private Observer
 * storage requires a protected owner-only DACL.
 */
export function privateTempRoot(prefix: string): string {
  const root = join(realpathSync.native(tmpdir()), `${prefix}${randomUUID()}`)
  createPrivateDirectorySync(root)
  return root
}

/** Creates a new file private (a protected DACL on Windows, mode 0600 elsewhere), as storage does. */
export function writePrivateFileSync(path: string, bytes: string | Uint8Array): void {
  const fd = createPrivateFileSync(path)
  try {
    writeFileSync(fd, bytes)
  } finally {
    closeSync(fd)
  }
}

/**
 * Replaces a file with an ordinary copy of its bytes that no platform treats as private: mode 0644
 * on POSIX, and on Windows a DACL only inherited from its directory. A mode change cannot express
 * this on Windows, where chmod toggles only the read-only attribute.
 */
export function replaceWithOrdinaryFileSync(path: string): void {
  const bytes = readFileSync(path)
  rmSync(path)
  writeFileSync(path, bytes)
  chmodSync(path, 0o644)
}
