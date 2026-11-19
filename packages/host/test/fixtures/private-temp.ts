import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPrivateDirectorySync } from '@agnes/system-node'

/**
 * A fresh test home created private, as an admitted home is. POSIX `mkdtemp` is already 0700, but
 * on Windows its directory only inherits the temporary folder's entries, and the exporter identity
 * kept under the home requires a protected owner-only DACL.
 */
export function privateTempRoot(prefix: string): string {
  const root = join(realpathSync.native(tmpdir()), `${prefix}${randomUUID()}`)
  createPrivateDirectorySync(root)
  return root
}
