import { defaultIds } from '@agnes/core-common/ids'
import { createSha256, utf8 } from '@agnes/core-common/request/hash'
import { jcs } from '@agnes/protocol'

export type OriginSeal = Readonly<{
  version: 1
  producerIncarnation: string
  sessionId: string
  lane: string
  streamId: string
  continuityId: string
  bindingDigest: string
  coveredSeq: number
  integrityDigest: string
  policyRevision: number
  mac: string
}>
export type OriginSealContext = Omit<OriginSeal, 'version' | 'producerIncarnation' | 'mac'>
export type OriginSealBinding = Pick<
  OriginSealContext,
  'sessionId' | 'lane' | 'streamId' | 'continuityId' | 'bindingDigest'
>
const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0
function bounded(value: unknown): value is OriginSeal {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join() !==
      'bindingDigest,continuityId,coveredSeq,integrityDigest,lane,mac,policyRevision,producerIncarnation,sessionId,streamId,version' ||
    Object.values(Object.getOwnPropertyDescriptors(value)).some((value) => value.get || value.set)
  )
    return false
  const row = value as OriginSeal
  return (
    row.version === 1 &&
    hash(row.producerIncarnation) &&
    hash(row.bindingDigest) &&
    hash(row.integrityDigest) &&
    hash(row.mac) &&
    typeof row.sessionId === 'string' &&
    row.sessionId.length > 0 &&
    Buffer.byteLength(row.sessionId) <= 512 &&
    typeof row.lane === 'string' &&
    row.lane.length > 0 &&
    row.lane.length <= 64 &&
    typeof row.streamId === 'string' &&
    row.streamId.length > 0 &&
    row.streamId.length <= 128 &&
    typeof row.continuityId === 'string' &&
    /^[a-f0-9-]{36}$/.test(row.continuityId) &&
    count(row.coveredSeq) &&
    count(row.policyRevision) &&
    Buffer.byteLength(jcs(row)) <= 4096
  )
}
const hexBytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
/** RFC 2104 HMAC over the host-selected SHA-256 (`#sha256`), for a key of exactly one 64-byte block. */
export function hmacSha256Hex(key: Uint8Array, message: string): string {
  if (key.length !== 64) throw Error('observerOriginSealInvalid')
  const inner = createSha256(),
    outer = createSha256()
  inner.update(key.map((byte) => byte ^ 0x36))
  inner.update(message)
  outer.update(key.map((byte) => byte ^ 0x5c))
  outer.update(hexBytes(inner.digestHex()))
  return outer.digestHex()
}
/** Compares two validated lowercase hex digests without stopping at the first difference. */
function sameDigest(a: string, b: string) {
  let difference = a.length ^ b.length
  for (let i = 0; i < a.length && i < b.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return difference === 0
}
/** One actual Producer owns the key; only a certified prefix is signed, never current or drain. */
export function createOriginSeals() {
  // Four 128-bit draws from the one Core randomness owner: a 64-byte key and a 256-bit incarnation.
  const { nonce } = defaultIds()
  const secret = utf8(nonce() + nonce()),
    producerIncarnation = nonce() + nonce()
  const mac = (fields: Omit<OriginSeal, 'mac'>) =>
    hmacSha256Hex(secret, `agnes/observer-origin-prefix/1\n${jcs(fields)}`)
  return {
    prepare(context: OriginSealContext): OriginSeal {
      const fields = { ...context, version: 1 as const, producerIncarnation }
      if (!bounded({ ...fields, mac: '0'.repeat(64) })) throw Error('observerOriginSealInvalid')
      const result = Object.freeze({ ...fields, mac: mac(fields) })
      if (!bounded(result)) throw Error('observerOriginSealInvalid')
      return result
    },
    verify(value: unknown, binding: OriginSealBinding): OriginSeal | undefined {
      if (!bounded(value) || value.producerIncarnation !== producerIncarnation) return
      const { mac: received, ...fields } = value
      if (
        Object.entries(binding).some(([key, expected]) => fields[key as keyof typeof fields] !== expected) ||
        !sameDigest(received, mac(fields))
      )
        return
      return Object.freeze({ ...value })
    },
  }
}
