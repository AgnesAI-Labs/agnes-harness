import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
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
/** One actual Producer owns the key; only a certified prefix is signed, never current or drain. */
export function createOriginSeals() {
  const secret = randomBytes(32),
    producerIncarnation = randomBytes(32).toString('hex')
  const mac = (fields: Omit<OriginSeal, 'mac'>) =>
    createHmac('sha256', secret).update('agnes/observer-origin-prefix/1\n').update(jcs(fields)).digest('hex')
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
        !timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(mac(fields), 'hex'))
      )
        return
      return Object.freeze({ ...value })
    },
  }
}
