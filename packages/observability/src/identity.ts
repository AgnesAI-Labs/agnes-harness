import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import {
  createPrivateDirectorySync,
  createPrivateFileSync,
  hasPrivateDaclSync,
  openCanonicalFileSync,
  syncDirectorySync,
} from '@agnes/system-node'

/**
 * Publishes the seed durably without replacing one. Its bytes go to a file created private (on
 * Windows a protected owner-only DACL; an ordinary file there only inherits its directory's
 * entries and fails the private check), so the linked name is private too.
 */
function publishSeed(directory: string, path: string, text: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = createPrivateFileSync(temporary)
  try {
    try {
      writeFileSync(fd, text)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    linkSync(temporary, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    rmSync(temporary, { force: true })
  }
  syncDirectorySync(directory)
}

/** Constant private state; no destination/identifier history is retained. */
export function createObservabilityIdentity(home?: string) {
  let seed = randomBytes(32)
  if (home !== undefined) {
    if (!isAbsolute(home)) throw Error('observabilityIdentityUnavailable')
    const root = realpathSync(home)
    if (!hasPrivateDaclSync(root)) throw Error('observabilityIdentityUnavailable')
    const directory = join(root, 'observability')
    try {
      createPrivateDirectorySync(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const stat = lstatSync(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink() || !hasPrivateDaclSync(directory))
      throw Error('observabilityIdentityUnavailable')
    // The admitted parent's new directory entry must survive with the seed inside it.
    syncDirectorySync(root)
    const path = join(directory, 'identity.seed')
    try {
      lstatSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      publishSeed(directory, path, `${seed.toString('hex')}\n`)
    }
    const fd = openCanonicalFileSync(path)
    try {
      const before = fstatSync(fd)
      if (!before.isFile() || before.nlink !== 1 || before.size !== 65 || !hasPrivateDaclSync(path))
        throw Error('observabilityIdentityUnavailable')
      const bytes = Buffer.alloc(66)
      const size = readSync(fd, bytes, 0, bytes.length, 0)
      const after = fstatSync(fd)
      const text = bytes.subarray(0, size).toString('utf8')
      if (
        size !== 65 ||
        !/^[0-9a-f]{64}\n$/.test(text) ||
        after.size !== before.size ||
        after.nlink !== 1 ||
        after.mtimeMs !== before.mtimeMs
      )
        throw Error('observabilityIdentityUnavailable')
      seed = Buffer.from(text.trim(), 'hex')
    } finally {
      closeSync(fd)
    }
  }
  return (destinationKey: string, kind: string, value: string): string => {
    const salt = createHmac('sha256', seed)
      .update(JSON.stringify(['agh.observability.destination.v1', destinationKey]))
      .digest()
    return createHmac('sha256', salt)
      .update(JSON.stringify(['agh.observability.identity.v1', kind, value]))
      .digest('hex')
  }
}
