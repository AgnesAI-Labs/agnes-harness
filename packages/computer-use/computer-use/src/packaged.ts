import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import type { Manifest } from '@agnes/cua-contract/manifest'
import { macNativeAction, runMacCommand } from './runtime/mac.js'
import { requireSafe } from './runtime/mac-files.js'
import { type MacPayload, sha } from './runtime/mac-pair.js'

// Build-time trust comes from the verified manifest, never a user path or an
// environment variable. The native archive is shipped once outside the JS bundles.
type Artifact<T> = T extends MacPayload ? Omit<T, 'archive'> : never
declare const __AGH_NATIVE_ARTIFACTS__: { '@agnes/computer-use'?: Artifact<MacPayload> }

export function readNativeArchive(root: string, manifest: string) {
  try {
    const pin: Manifest = JSON.parse(Buffer.from(manifest, 'base64').toString('utf8'))
    requireSafe(pin.triple === 'darwin-arm64' || pin.triple === 'darwin-x64')
    requireSafe(
      pin.bundle === 'helper.zip' &&
        Number.isSafeInteger(pin.sizeBytes) &&
        pin.sizeBytes > 0 &&
        pin.sizeBytes <= 512 * 1024 ** 2,
    )
    let directory = root
    for (const part of ['native', 'agh-cu', pin.triple]) {
      directory = join(directory, part)
      requireSafe(lstatSync(directory).isDirectory())
    }
    const fd = openSync(
      join(directory, pin.bundle),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const file = fstatSync(fd)
      requireSafe(file.isFile() && file.nlink === 1 && file.size === pin.sizeBytes)
      const bytes = Buffer.alloc(file.size)
      let offset = 0
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
        requireSafe(count > 0)
        offset += count
      }
      requireSafe(fstatSync(fd).size === bytes.length && sha(bytes) === pin.sha256)
      return bytes.toString('base64')
    } finally {
      closeSync(fd)
    }
  } catch {
    throw Error('UNVERIFIED_HELPER')
  }
}

function payload(): MacPayload {
  const pair =
    typeof __AGH_NATIVE_ARTIFACTS__ === 'undefined'
      ? undefined
      : __AGH_NATIVE_ARTIFACTS__['@agnes/computer-use']
  requireSafe(pair)
  return { ...pair, archive: readNativeArchive(import.meta.dirname, pair.manifest) }
}

// Hosts can be assembled without loading a device. Only the current admitted
// plugin row may request its binding. A missing archive leaves other rows usable.
export function packagedNativeAction(profile: string, home: string): ReturnType<typeof macNativeAction> {
  let bind: ReturnType<typeof macNativeAction> | undefined
  return (origin, authority) => {
    if (origin.packageId !== '@agnes/computer-use' || !authority.current()) return
    try {
      bind ??= macNativeAction(payload(), profile, home, 'session')
    } catch {
      return
    }
    return bind(origin, authority)
  }
}

export function runPackagedCommand(
  command: Parameters<typeof runMacCommand>[0],
  io: Parameters<typeof runMacCommand>[2],
  json: boolean,
) {
  return runMacCommand(command, payload(), io, json)
}
