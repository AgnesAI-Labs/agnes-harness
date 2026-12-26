import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import type { Manifest, NativeManifestPin } from '@agnes/cua-contract/manifest'
import {
  type Artifact,
  type ManagementCommand,
  type Mount,
  selectPlatform,
  supportsTarget,
} from './platforms/index.js'
import { validOrigin } from './runtime/origin.js'

function requireSafe(value: unknown): asserts value {
  if (!value) throw Error('UNVERIFIED_HELPER')
}

// Only the build can pin the trust inputs. No installation path or provider
// selection comes from the caller, the model or the environment.
type BuildTrust<T> = T extends Artifact ? Omit<T, 'manifest' | 'signature'> : never
type Binding = { integrity: string; native: NativeManifestPin; trust: BuildTrust<Artifact> }
declare const __AGH_NATIVE_ARTIFACTS__: { '@agnes/computer-use'?: Binding }

function verifiedDirectory(root: string, parts: string[]) {
  let directory = root
  requireSafe(lstatSync(directory).isDirectory())
  for (const part of parts) {
    directory = join(directory, part)
    requireSafe(lstatSync(directory).isDirectory())
  }
  return directory
}

function readPart(
  root: string,
  triple: string,
  name: 'manifest.json' | 'manifest.sig' | 'helper.zip',
  limit: number,
  exact?: number,
) {
  requireSafe(supportsTarget(triple))
  const directory = verifiedDirectory(root, ['native', 'agh-cu', triple])
  const path = join(directory, name)
  // Windows lacks O_NOFOLLOW. Reject links and bind the opened file to the checked entry.
  const entry = lstatSync(path, { bigint: true })
  requireSafe(entry.isFile() && entry.nlink === 1n)
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const file = fstatSync(fd, { bigint: true })
    requireSafe(file.isFile() && file.dev === entry.dev && file.ino === entry.ino && file.nlink === 1n)
    requireSafe(file.size > 0n && file.size <= limit)
    const size = Number(file.size)
    if (exact !== undefined) requireSafe(size === exact)
    const bytes = Buffer.alloc(size)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
      requireSafe(count > 0)
      offset += count
    }
    const after = fstatSync(fd)
    requireSafe(after.size === bytes.length && after.nlink === 1)
    return bytes
  } finally {
    closeSync(fd)
  }
}

export function readNativeArchive(
  root: string,
  pin: Pick<Manifest, 'triple' | 'bundle' | 'sizeBytes' | 'sha256'>,
) {
  try {
    requireSafe(pin.bundle === 'helper.zip' && Number.isSafeInteger(pin.sizeBytes))
    const bytes = readPart(root, pin.triple, pin.bundle, 512 * 1024 ** 2, pin.sizeBytes)
    requireSafe(createHash('sha256').update(bytes).digest('hex') === pin.sha256)
    return bytes.toString('base64')
  } catch {
    throw Error('UNVERIFIED_HELPER')
  }
}

export function readNativeManifest(root: string, pin: NativeManifestPin) {
  try {
    const bytes = readPart(root, pin.triple, 'manifest.json', 65536)
    requireSafe(createHash('sha256').update(bytes).digest('hex') === pin.manifestSha256)
    const signature = readPart(root, pin.triple, 'manifest.sig', 64, 64).toString('base64')
    requireSafe(signature === pin.signature)
    const manifest: Manifest = JSON.parse(bytes.toString('utf8'))
    requireSafe(manifest.triple === pin.triple)
    return { manifest, signature, encoded: bytes.toString('base64') }
  } catch {
    throw Error('UNVERIFIED_HELPER')
  }
}

function binding() {
  const pair =
    typeof __AGH_NATIVE_ARTIFACTS__ === 'undefined'
      ? undefined
      : __AGH_NATIVE_ARTIFACTS__['@agnes/computer-use']
  requireSafe(pair)
  const { platform, arch } = process // guards-allow-platform: match a supported native package before reading
  if (!supportsTarget(`${platform}-${arch}`)) throw Error('UNSUPPORTED_PLATFORM')
  requireSafe(pair.integrity && pair.native && pair.trust)
  return pair
}

function packagedPlatform(pair: Binding) {
  let root: string
  try {
    root = verifiedDirectory(import.meta.dirname, ['bundled-plugins', 'computer-use'])
  } catch {
    throw Error('UNVERIFIED_HELPER')
  }
  const { manifest, signature, encoded } = readNativeManifest(root, pair.native)
  return selectPlatform({ ...pair.trust, manifest: encoded, signature }, manifest, () =>
    readNativeArchive(root, manifest),
  )
}

// Only a current, admitted row may resolve the installed device. A broken
// native installation must not prevent the host from mounting other plugins.
export function packagedNativeAction(profile: string, home: string): Mount {
  let bind: Mount | undefined
  return (origin, authority) => {
    if (!validOrigin(origin) || !authority.integrity || !authority.current()) return
    try {
      const pair = binding()
      if (pair.integrity !== authority.integrity) return
      bind ??= packagedPlatform(pair).mount(profile, home)
    } catch {
      return
    }
    return bind(origin, authority)
  }
}

export function runPackagedCommand(
  command: Parameters<ManagementCommand>[0] | { actions: string },
  io: Parameters<ManagementCommand>[1],
  json: boolean,
) {
  const pair = binding()
  const platform = packagedPlatform(pair)
  if (typeof command !== 'object' || !('actions' in command)) return platform.command(command, io, json)
  return platform.actions(command.actions, io, json, pair.integrity)
}
