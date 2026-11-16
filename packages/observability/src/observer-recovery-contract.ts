import { inspectJsonData, jcs } from '@agnes/protocol'
import type { ObserverRecoveryAnchor, ObserverRecoveryWitness } from './observer-contract.js'

const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
function closed(value: unknown, keys: string): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join() === keys &&
    inspectJsonData(value, 65536).ok &&
    new TextEncoder().encode(jcs(value)).byteLength <= 16 * 1024
  )
}
/** Closed data validation only. Neither this predicate nor the digest grants authority. */
export function isObserverRecoveryAnchor(value: unknown): value is ObserverRecoveryAnchor {
  if (
    !closed(
      value,
      'anchorDigest,continuityId,integrityDigest,policyRevision,preparedDigest,seq,streamId,version',
    )
  )
    return false
  return (
    value.version === 1 &&
    typeof value.continuityId === 'string' &&
    /^[a-f0-9-]{36}$/.test(value.continuityId) &&
    typeof value.streamId === 'string' &&
    value.streamId.length > 0 &&
    value.streamId.length <= 128 &&
    integer(value.seq) &&
    integer(value.policyRevision) &&
    hash(value.integrityDigest) &&
    hash(value.preparedDigest) &&
    hash(value.anchorDigest)
  )
}
export function isObserverRecoveryWitness(value: unknown): value is ObserverRecoveryWitness {
  return (
    closed(value, 'anchorDigest,integrityDigest,policyRevision,seq') &&
    hash(value.anchorDigest) &&
    hash(value.integrityDigest) &&
    integer(value.seq) &&
    integer(value.policyRevision)
  )
}
export function isObserverRecoveryRequest(operation: unknown, input: unknown): boolean {
  return operation === 'anchor'
    ? closed(input, '')
    : operation === 'witness' && isObserverRecoveryWitness(input)
}
