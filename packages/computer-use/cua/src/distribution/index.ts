import { createHash, type KeyObject, verify } from 'node:crypto'
import type { Manifest } from '@agnes/cua-contract'
import { checkArchive } from './archive.js'

export type Distribution = Readonly<{
  manifest: Uint8Array
  signature: Uint8Array
  archive: Uint8Array
}>

// Supplied by the Host's verified package pairing, never from client parameters.
export type DistributionTrust = Readonly<{
  triple: Manifest['triple']
  channel: Manifest['channel']
  identity: Manifest['identity']
  protocol: Manifest['protocol']
  contractSha256: string
  pairedManifestSha256: string
  minimumSequence: number
  keys: ReadonlyMap<string, { publicKey: KeyObject; channel: Manifest['channel']; revoked: boolean }>
}>

export type VerifiedDistribution = Readonly<{ manifest: Manifest; digest: string; archive: Buffer }>

const targets = {
  'darwin-arm64': ['@agnes/cua-macos', 'apple', 'AGH Computer Use.app'],
  'darwin-x64': ['@agnes/cua-macos', 'apple', 'AGH Computer Use.app'],
  'linux-arm64': ['@agnes/cua-linux', 'linux', 'agh-computer-use'],
  'linux-x64': ['@agnes/cua-linux', 'linux', 'agh-computer-use'],
  'win32-x64': ['@agnes/cua-windows', 'authenticode', 'AGH Computer Use.exe'],
} as const
const fields =
  'schema product provider triple channel helperBuild releaseSequence protocol contractSha256 bundle entry sha256 sizeBytes expandedBytes identity capabilitySet keyId'
function exact(value: unknown, keys: string) {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.split(' ').length &&
    keys.split(' ').every((key) => Object.hasOwn(value, key))
  )
}
function hash(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}
function positive(n: number) {
  return Number.isSafeInteger(n) && n > 0
}
function range({ min, max }: Manifest['protocol']) {
  return positive(min) && positive(max) && min <= max
}
function token(value: string) {
  return (
    typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/u.test(value) && !value.endsWith('.')
  )
}
function requireValid(value: unknown): asserts value {
  if (!value) throw new Error('Invalid distribution')
}

export function validateDistribution(input: Distribution, trust: DistributionTrust): VerifiedDistribution {
  requireValid(input.manifest.byteLength <= 64 * 1024 && input.signature.byteLength === 64)
  const raw = Buffer.from(input.manifest)
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
  const m: Manifest = JSON.parse(text)
  // JSON.parse silently collapses duplicate keys. This closed schema has exactly
  // the root fields, two protocol members and three identity members.
  const structure = text.replace(/"(?:[^"\\]|\\.)*"/gu, '')
  requireValid(structure.split(':').length - 1 === fields.split(' ').length + 5)
  requireValid(exact(m, fields) && token(m.keyId))
  const key = trust.keys.get(m.keyId)
  requireValid(
    key &&
      key.revoked === false &&
      key.channel === trust.channel &&
      key.publicKey.type === 'public' &&
      key.publicKey.asymmetricKeyType === 'ed25519' &&
      verify(null, raw, key.publicKey, input.signature),
  )
  const digest = hash(raw)
  requireValid(
    digest === trust.pairedManifestSha256 &&
      m.schema === 1 &&
      m.product === 'AGH Computer Use' &&
      m.triple === trust.triple &&
      Object.hasOwn(targets, m.triple) &&
      m.channel === trust.channel &&
      (m.channel === 'release' ||
        m.channel === 'debug' ||
        (m.channel === 'local' && m.triple.startsWith('darwin-'))),
  )
  const [provider, kind, entry] = targets[m.triple]
  requireValid(
    m.provider === provider &&
      m.entry === entry &&
      m.bundle === 'helper.zip' &&
      exact(m.identity, 'kind id publisher') &&
      m.identity.kind === kind &&
      kind === trust.identity.kind &&
      m.identity.id === trust.identity.id &&
      m.identity.publisher === trust.identity.publisher &&
      typeof m.identity.id === 'string' &&
      m.identity.id.trim() &&
      typeof m.identity.publisher === 'string' &&
      m.identity.publisher.trim(),
  )
  requireValid(
    token(m.helperBuild) &&
      !/^(con|aux|prn|nul|com\d|lpt\d)(\.|$)/iu.test(m.helperBuild) &&
      token(m.capabilitySet),
  )
  requireValid(
    positive(m.releaseSequence) &&
      positive(trust.minimumSequence) &&
      m.releaseSequence >= trust.minimumSequence &&
      exact(m.protocol, 'min max') &&
      range(m.protocol) &&
      range(trust.protocol) &&
      m.protocol.min <= trust.protocol.max &&
      m.protocol.max >= trust.protocol.min &&
      typeof m.contractSha256 === 'string' &&
      /^[0-9a-f]{64}$/u.test(m.contractSha256) &&
      m.contractSha256 === trust.contractSha256,
  )
  requireValid(
    positive(m.expandedBytes) &&
      m.expandedBytes <= 1024 ** 3 &&
      positive(m.sizeBytes) &&
      m.sizeBytes <= 512 * 1024 ** 2 &&
      input.archive.byteLength === m.sizeBytes,
  )
  const archive = Buffer.from(input.archive)
  requireValid(hash(archive) === m.sha256)
  checkArchive(archive, m)
  Object.freeze(m.identity)
  Object.freeze(m.protocol)
  return { manifest: Object.freeze(m), digest, archive }
}
