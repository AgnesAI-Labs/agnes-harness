import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { privateDirectory } from './bundled-app.js'

/**
 * Private directory of one plugin package in one profile: the same for every version of the package.
 * The hex name keeps `@` and `/` out of the path and is safe on case-insensitive file systems. Pure, no I/O.
 */
export function pluginStateDirectory(stateRoot: string, profile: string, packageId: string): string {
  return join(stateRoot, createHash('sha256').update(`${profile}\0${packageId}`).digest('hex').slice(0, 32))
}

/** Returns the directory, creating the root and the directory owner-only on the first call that succeeds. */
export function lazyPluginStateDirectory(
  stateRoot: string,
  profile: string,
  packageId: string,
): () => string {
  const directory = pluginStateDirectory(stateRoot, profile, packageId)
  let created = false
  return () => {
    if (!created) {
      privateDirectory(stateRoot)
      privateDirectory(directory)
      created = true
    }
    return directory
  }
}
