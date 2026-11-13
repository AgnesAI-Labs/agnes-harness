import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'

export async function resolveObserverRoot(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error('observerContinuityRootInvalid')
  try {
    return await realpath(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error
    return join(await resolveObserverRoot(dirname(path)), basename(path))
  }
}
