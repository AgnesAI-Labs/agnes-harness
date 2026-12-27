import { createHash, createPublicKey } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'
import { type VerifiedDistribution, validateDistribution } from '@agnes/cua/distribution'
import { type Manifest, nativeProtocol } from '@agnes/cua-contract/manifest'
import { executable, requireSafe } from './files.js'

export type WindowsSource = { manifest: string; signature: string; archive: string }
export type FileRecord = Record<string, { size: number; sha256: string }>
export type Tree = Map<string, Buffer | null>

export type WindowsPayload = WindowsSource & {
  publicKey: string
  contractSha256: string
} & (
    | { channel?: 'debug'; debugIdentity?: string; debugSequence?: number }
    | {
        channel: 'release'
        keyId: 'release-1'
        helperBuild: string
        publisher: string
        releaseSequence: number
        manifestSha256: string
      }
  )

export function sha(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function windowsArchitecture(): 'x64' {
  const { platform, arch } = process // guards-allow-platform: bind the signed pair to this Windows host
  if (platform !== 'win32' || arch !== 'x64') throw new Error('UNSUPPORTED_PLATFORM')
  return 'x64'
}

export function matchesWindowsCapabilities(
  pin: Manifest,
  build: { channel?: Manifest['channel']; debugIdentity?: string; debugSequence?: number },
) {
  if (pin.channel === 'release') return build.channel === 'release' && pin.capabilitySet === 'windows-uia-v1'
  if (build.channel === 'release' || pin.channel !== 'debug') return false
  if (build.debugIdentity === undefined)
    return (
      build.debugSequence === undefined &&
      pin.capabilitySet === 'diagnostics-v1' &&
      pin.identity.publisher === 'unsigned-debug'
    )
  return (
    typeof build.debugIdentity === 'string' &&
    build.debugIdentity.trim().length > 0 &&
    build.debugIdentity.length <= 128 &&
    typeof build.debugSequence === 'number' &&
    Number.isSafeInteger(build.debugSequence) &&
    build.debugSequence > 0 &&
    pin.keyId === 'debug-local' &&
    pin.identity.kind === 'authenticode' &&
    pin.identity.id === 'AGH Computer Use.debug' &&
    pin.identity.publisher === build.debugIdentity &&
    pin.releaseSequence === build.debugSequence &&
    pin.capabilitySet === 'windows-uia-v1'
  )
}

function decode(value: string) {
  const bytes = Buffer.from(value, 'base64')
  requireSafe(bytes.length && bytes.toString('base64') === value)
  return bytes
}

function unpack({ manifest, archive }: VerifiedDistribution): Tree {
  const end = archive.length - 22
  const count = archive.readUInt16LE(end + 10)
  let central = archive.readUInt32LE(end + 16)
  const files = new Map<string, Buffer>()
  for (let i = 0; i < count; i++) {
    requireSafe(archive.readUInt32LE(central) === 0x02014b50)
    const method = archive.readUInt16LE(central + 10)
    const crc = archive.readUInt32LE(central + 16)
    const compressed = archive.readUInt32LE(central + 20)
    const size = archive.readUInt32LE(central + 24)
    const nameLength = archive.readUInt16LE(central + 28)
    const extraLength = archive.readUInt16LE(central + 30)
    const commentLength = archive.readUInt16LE(central + 32)
    const offset = archive.readUInt32LE(central + 42)
    const name = archive.toString('utf8', central + 46, central + 46 + nameLength)
    central += 46 + nameLength + extraLength + commentLength
    requireSafe(archive.readUInt32LE(offset) === 0x04034b50)
    const localName = archive.readUInt16LE(offset + 26)
    const localExtra = archive.readUInt16LE(offset + 28)
    const start = offset + 30 + localName + localExtra
    const raw = archive.subarray(start, start + compressed)
    const bytes =
      method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: Math.max(1, size) })
    requireSafe(bytes.length === size && crc32(bytes) === crc)
    if (name.endsWith('/')) continue
    requireSafe(!files.has(name))
    files.set(name, bytes)
  }
  requireSafe(files.has(manifest.entry) && (files.get(manifest.entry)?.length ?? 0) > 0)
  const tree: Tree = new Map([['', null]])
  for (const name of files.keys()) {
    const parts = name.split('/')
    let parent = ''
    for (const part of parts.slice(0, -1)) {
      parent = parent ? `${parent}/${part}` : part
      if (!tree.has(parent)) tree.set(parent, null)
    }
  }
  for (const [name, bytes] of files) tree.set(name, bytes)
  return tree
}

function defaultTarget(payload: WindowsPayload) {
  const arch = windowsArchitecture()
  const channel = payload.channel === 'release' ? 'release' : 'debug'
  const debug = payload.channel !== 'release' && payload.debugIdentity !== undefined
  try {
    const manifest = decode(payload.manifest)
    const pem = decode(payload.publicKey)
    const publicKey = createPublicKey(pem)
    requireSafe(channel === 'release' || channel === 'debug')
    if (payload.channel === 'release') {
      requireSafe(
        !('debugIdentity' in payload) &&
          !('debugSequence' in payload) &&
          payload.keyId === 'release-1' &&
          typeof payload.publisher === 'string' &&
          payload.publisher.trim() &&
          pem.toString() === publicKey.export({ format: 'pem', type: 'spki' }),
      )
    } else {
      requireSafe(!('publisher' in payload) && !('manifestSha256' in payload))
      if (!debug) requireSafe(!('debugSequence' in payload) && !('debugIdentity' in payload))
    }
    const bundle = validateDistribution(
      { manifest, signature: decode(payload.signature), archive: decode(payload.archive) },
      {
        channel,
        triple: `win32-${arch}`,
        minimumSequence: payload.channel === 'release' ? payload.releaseSequence : 1,
        identity:
          payload.channel === 'release'
            ? { kind: 'authenticode', id: 'AGH Computer Use', publisher: payload.publisher }
            : {
                kind: 'authenticode',
                id: 'AGH Computer Use.debug',
                publisher: payload.debugIdentity ?? 'unsigned-debug',
              },
        protocol: { min: nativeProtocol, max: nativeProtocol },
        contractSha256: payload.contractSha256,
        pairedManifestSha256: payload.channel === 'release' ? payload.manifestSha256 : sha(manifest),
        keys: new Map([
          [channel === 'release' ? 'release-1' : 'debug-local', { channel, revoked: false, publicKey }],
        ]),
      },
    )
    requireSafe(bundle.manifest.helperBuild.endsWith(`+${channel}`))
    requireSafe(matchesWindowsCapabilities(bundle.manifest, payload))
    if (payload.channel === 'release')
      requireSafe(
        bundle.manifest.releaseSequence === payload.releaseSequence &&
          bundle.manifest.helperBuild === payload.helperBuild,
      )
    const tree = unpack(bundle)
    const files: FileRecord = {}
    if (debug) {
      for (const [key, bytes] of tree) if (bytes) files[key] = { size: bytes.length, sha256: sha(bytes) }
    }
    return {
      tree,
      manifest: bundle.manifest,
      digest: bundle.digest,
      debug: debug ? { identity: bundle.manifest.identity.publisher, files } : undefined,
    }
  } catch {
    throw new Error('UNTRUSTED_DISTRIBUTION')
  }
}

export function paired(payload: WindowsPayload) {
  return defaultTarget(payload)
}

function canonical(path: string) {
  try {
    return readFileSync(path)
  } catch {
    throw new Error('UNVERIFIED_HELPER')
  }
}

export function verifyTree(root: string, { tree }: ReturnType<typeof paired>) {
  const rootInfo = lstatSync(root, { throwIfNoEntry: false })
  requireSafe(rootInfo?.isDirectory() && !rootInfo.isSymbolicLink())
  let count = 0
  const children = new Map<string, string[]>()
  for (const key of tree.keys()) {
    const slash = key.lastIndexOf('/')
    const parent = slash < 0 ? '' : key.slice(0, slash)
    const name = slash < 0 ? key : key.slice(slash + 1)
    if (!key) continue
    children.set(parent, [...(children.get(parent) ?? []), name])
  }
  function visit(key: string) {
    const bytes = tree.get(key)
    requireSafe(bytes !== undefined)
    count++
    const path = key ? join(root, ...key.split('/')) : root
    if (bytes === null) {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      requireSafe(stat?.isDirectory() && !stat.isSymbolicLink())
      const expected = [...(children.get(key) ?? [])].sort()
      const actual = readdirSync(path).sort()
      requireSafe(
        actual.length === expected.length && actual.every((name, index) => name === expected[index]),
      )
      for (const name of expected) visit(key ? `${key}/${name}` : name)
      return
    }
    const stat = lstatSync(path, { throwIfNoEntry: false })
    requireSafe(stat?.isFile() && !stat.isSymbolicLink() && stat.size === bytes.length)
    const data = canonical(path)
    requireSafe(data.equals(bytes))
  }
  visit('')
  requireSafe(count === tree.size)
  return rootInfo
}

export function verifyExecutable(root: string) {
  const path = join(root, executable)
  const bytes = readFileSync(path)
  return { bin: path, executableSha256: sha(bytes) }
}
