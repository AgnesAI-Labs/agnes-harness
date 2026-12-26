import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { type VerifiedDistribution, validateDistribution } from '@agnes/cua/distribution'
import { type Manifest, nativeProtocol } from '@agnes/cua-contract/manifest'
import { compare, executable, type FileRecord, requireSafe, type Tree } from './files.js'
import type { Source } from './registry.js'

export type MacPayload = Source & {
  publicKey: string
  contractSha256: string
} & (
    | { channel?: 'debug'; debugIdentity?: string; debugSequence?: number }
    | {
        channel: 'local'
        keyId: 'local-1'
        helperBuild: string
        certificate: string
        releaseSequence: number
        manifestSha256: string
      }
    | {
        channel: 'release'
        keyId: 'release-1'
        helperBuild: string
        teamId: string
        releaseSequence: number
        manifestSha256: string
      }
  )

// Match the declaration to the immutable build inputs before opening an
// archive, then check the same rule against the authenticated manifest.
export function matchesMacCapabilities(
  pin: Manifest,
  build: { channel?: Manifest['channel']; debugIdentity?: string; debugSequence?: number },
) {
  if (pin.channel === 'local')
    return (
      build.channel === 'local' &&
      pin.capabilitySet === 'macos-ax-v1' &&
      pin.keyId === 'local-1' &&
      pin.identity.id === 'ai.agnes.computer-use.local' &&
      /^[A-F0-9]{40}$/.test(pin.identity.publisher) &&
      !build.debugIdentity
    )
  if (pin.channel === 'release') return build.channel === 'release' && pin.capabilitySet === 'macos-ax-v1'
  if (build.channel === 'local' || build.channel === 'release' || pin.channel !== 'debug') return false
  const { debugIdentity, debugSequence } = build
  if (debugIdentity === undefined)
    return (
      debugSequence === undefined &&
      pin.capabilitySet === 'diagnostics-v1' &&
      pin.identity.publisher === 'adhoc'
    )
  return (
    typeof debugIdentity === 'string' &&
    /^[A-F0-9]{40}$/.test(debugIdentity) &&
    typeof debugSequence === 'number' &&
    Number.isSafeInteger(debugSequence) &&
    debugSequence > 0 &&
    debugSequence <= 999999999 &&
    pin.keyId === 'debug-local' &&
    pin.identity.id === 'ai.agnes.computer-use.debug' &&
    pin.identity.publisher === debugIdentity &&
    pin.releaseSequence === debugSequence &&
    pin.capabilitySet === 'macos-ax-v1'
  )
}

export const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function decode(value: string) {
  const bytes = Buffer.from(value, 'base64')
  requireSafe(bytes.length && bytes.toString('base64') === value)
  return bytes
}

// validateDistribution already checked paths, local/central agreement, methods,
// expanded sizes and CRCs. Read only the signed layout produced by native.mjs.
// Map insertion order is also the creation order for exclusive staging.
function unpack({ manifest, archive }: VerifiedDistribution) {
  const files = [
    executable,
    'Contents/Info.plist',
    'Contents/Resources/Control.icns',
    'Contents/_CodeSignature/CodeResources',
  ]
  if (manifest.channel === 'release') files.push('Contents/CodeResources')
  const dirs = ['', 'Contents', 'Contents/MacOS', 'Contents/Resources', 'Contents/_CodeSignature']
  const tree: Tree = new Map(dirs.map((dir) => [dir, null]))
  const end = archive.length - 22
  let offset = archive.readUInt32LE(end + 16)
  const seen = new Set<string>()
  while (offset < end) {
    const header = archive.subarray(offset)
    const length = header.readUInt16LE(28)
    const path = header.toString('utf8', 46, 46 + length).slice(manifest.entry.length + 1)
    offset += 46 + length + header.readUInt16LE(30)
    seen.add(path)
    if (!path || path.endsWith('/')) {
      requireSafe(dirs.includes(path.slice(0, -1)))
      continue
    }
    requireSafe(files.includes(path))
    const local = archive.subarray(header.readUInt32LE(42))
    const start = 30 + length + local.readUInt16LE(28)
    const data = local.subarray(start, start + header.readUInt32LE(20))
    const size = header.readUInt32LE(24)
    requireSafe(size > 0)
    tree.set(path, header.readUInt16LE(10) === 0 ? data : inflateRawSync(data, { maxOutputLength: size }))
  }
  requireSafe(seen.size === dirs.length + files.length && files.every((file) => tree.get(file)))
  return tree
}

export function macArchitecture(): 'arm64' | 'x64' {
  const { platform, arch } = process // guards-allow-platform: bind the signed pair to this Mac
  if (platform !== 'darwin' || (arch !== 'arm64' && arch !== 'x64')) throw new Error('UNSUPPORTED_PLATFORM')
  return arch
}

// Only the compiled-in payload supplies trust. Historical bytes are untrusted
// inputs, never a source of keys, Team ID, channel or protocol policy.
export function paired(payload: MacPayload, previous?: { source: Source; digest: string }) {
  const arch = macArchitecture()
  try {
    const source = previous?.source ?? payload
    const manifest = decode(source.manifest)
    const pem = decode(payload.publicKey)
    const publicKey = createPublicKey(pem)
    const channel = payload.channel === undefined ? 'debug' : payload.channel
    requireSafe(channel === 'release' || channel === 'local' || channel === 'debug')
    const debug =
      payload.channel !== 'release' && payload.channel !== 'local' && payload.debugIdentity !== undefined
    if (payload.channel === 'local') {
      requireSafe(
        !('debugIdentity' in payload) &&
          !('debugSequence' in payload) &&
          !('teamId' in payload) &&
          payload.keyId === 'local-1' &&
          /^[A-F0-9]{40}$/.test(payload.certificate),
      )
    } else if (payload.channel === 'release') {
      requireSafe(
        !('debugIdentity' in payload) &&
          !('debugSequence' in payload) &&
          payload.keyId === 'release-1' &&
          /^[A-Z0-9]{10}$/.test(payload.teamId) &&
          pem.toString() === publicKey.export({ format: 'pem', type: 'spki' }),
      )
    } else {
      requireSafe(!previous && !('teamId' in payload) && !('manifestSha256' in payload))
      if (!debug) requireSafe(!('debugSequence' in payload) && !('debugIdentity' in payload))
    }
    // An installed tree is evidence for replacement or rollback only. Its pinned,
    // signed manifest can predate the current tool contract. Launch and incoming
    // installs always use the contract compiled into this runtime.
    let contractSha256 = payload.contractSha256
    if (previous) {
      requireSafe(manifest.byteLength <= 64 * 1024 && sha(manifest) === previous.digest)
      contractSha256 = (JSON.parse(manifest.toString('utf8')) as Manifest).contractSha256
    }
    const bundle = validateDistribution(
      { manifest, signature: decode(source.signature), archive: decode(source.archive) },
      {
        channel,
        triple: `darwin-${arch}`,
        minimumSequence:
          !previous && (payload.channel === 'release' || payload.channel === 'local')
            ? payload.releaseSequence
            : 1,
        identity:
          payload.channel === 'local'
            ? { kind: 'apple', id: 'ai.agnes.computer-use.local', publisher: payload.certificate }
            : payload.channel === 'release'
              ? { kind: 'apple', id: 'ai.agnes.computer-use', publisher: payload.teamId }
              : {
                  kind: 'apple',
                  id: 'ai.agnes.computer-use.debug',
                  publisher: payload.debugIdentity ?? 'adhoc',
                },
        protocol: { min: nativeProtocol, max: nativeProtocol },
        contractSha256,
        pairedManifestSha256:
          previous?.digest ??
          (payload.channel === 'release' || payload.channel === 'local'
            ? payload.manifestSha256
            : sha(manifest)),
        keys: new Map([
          [
            channel === 'local' ? 'local-1' : channel === 'release' ? 'release-1' : 'debug-local',
            { channel, revoked: false, publicKey },
          ],
        ]),
      },
    )
    requireSafe(bundle.manifest.helperBuild.endsWith(`+${channel}`))
    requireSafe(matchesMacCapabilities(bundle.manifest, payload))
    if ((payload.channel === 'release' || payload.channel === 'local') && !previous)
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

export function verifyApp(
  path: string,
  { tree, manifest }: ReturnType<typeof paired>,
  historical?: FileRecord,
) {
  const root = compare(path, tree, historical)
  const { id, publisher } = manifest.identity
  const requirement =
    manifest.channel === 'local'
      ? '=identifier "' + id + '" and certificate leaf = H"' + publisher + '"'
      : manifest.channel === 'debug'
        ? `=identifier "${id}"` + (publisher === 'adhoc' ? '' : ` and certificate leaf = H"${publisher}"`)
        : [
            `=anchor apple generic and identifier "${id}"`,
            'certificate 1[field.1.2.840.113635.100.6.2.6] exists',
            'certificate leaf[field.1.2.840.113635.100.6.1.13] exists',
            `certificate leaf[subject.OU] = "${publisher}"`,
          ].join(' and ')
  const options = { env: {}, timeout: 5000, stdio: 'ignore' } as const
  requireSafe(
    spawnSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', '-R', requirement, path], options)
      .status === 0,
  )
  if (manifest.channel === 'debug' && publisher === 'adhoc') {
    const result = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', path], {
      env: {},
      timeout: 5000,
    })
    requireSafe(result.status === 0 && /^Signature=adhoc$/m.test(result.stderr.toString()))
  }
  if (manifest.channel === 'release') {
    requireSafe(spawnSync('/usr/sbin/spctl', ['--assess', '--type', 'execute', path], options).status === 0)
  }
  return `${root.dev}:${root.ino}`
}
