import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { resolve } from 'node:path'
import { UsageError } from '../errors.js'

/**
 * The text of a file named by a flag. It is read here, on the client's own machine, must be a
 * regular file and is never read through a symlink. `tooLong` is thrown for a file over `maxBytes`.
 */
export async function readFlagFile(
  flag: string,
  value: string,
  cwd: string,
  limit?: { maxBytes: number; tooLong: string },
): Promise<string> {
  const file = resolve(cwd, value)
  const info = await lstat(file).catch(() => undefined)
  if (!info) throw new UsageError(`${flag} ${value} cannot be read`)
  if (info.isSymbolicLink() || !info.isFile())
    throw new UsageError(`${flag} must name a regular file, not a symlink`)
  if (limit && info.size > limit.maxBytes) throw new UsageError(limit.tooLong)
  // O_NOFOLLOW closes the window between the lstat above and this open.
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => undefined)
  if (!handle) throw new UsageError(`${flag} ${value} cannot be read`)
  try {
    return await handle.readFile({ encoding: 'utf8' })
  } finally {
    await handle.close()
  }
}
