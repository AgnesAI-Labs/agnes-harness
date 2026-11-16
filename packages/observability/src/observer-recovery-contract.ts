import { inspectJsonData } from '@agnes/protocol'
import type {
  ObserverOriginSeal,
  ObserverRecoveryAnchor,
  ObserverRecoveryWitness,
} from './observer-contract.js'

const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
function closed(value: unknown, keys: string, maxBytes = 16 * 1024): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join() === keys &&
    inspectJsonData(value, maxBytes).ok
  )
}
export function isObserverOriginSeal(value: unknown): value is ObserverOriginSeal {
  if (
    !closed(
      value,
      'bindingDigest,continuityId,coveredSeq,integrityDigest,lane,mac,policyRevision,producerIncarnation,sessionId,streamId,version',
      4096,
    )
  )
    return false
  return (
    value.version === 1 &&
    hash(value.producerIncarnation) &&
    hash(value.bindingDigest) &&
    hash(value.integrityDigest) &&
    hash(value.mac) &&
    typeof value.sessionId === 'string' &&
    value.sessionId.length > 0 &&
    new TextEncoder().encode(value.sessionId).byteLength <= 512 &&
    typeof value.lane === 'string' &&
    value.lane.length > 0 &&
    value.lane.length <= 64 &&
    typeof value.streamId === 'string' &&
    value.streamId.length > 0 &&
    value.streamId.length <= 128 &&
    typeof value.continuityId === 'string' &&
    /^[a-f0-9-]{36}$/.test(value.continuityId) &&
    integer(value.coveredSeq) &&
    integer(value.policyRevision)
  )
}
/** Closed data only. A matching shape never validates the original producer's MAC. */
export function isObserverRecoveryAnchor(value: unknown): value is ObserverRecoveryAnchor {
  const v2 = !!value && typeof value === 'object' && 'version' in value && value.version === 2
  if (
    !closed(
      value,
      v2
        ? 'anchorDigest,bindingDigest,continuityId,integrityDigest,originSeal,policyRevision,preparedDigest,seq,streamId,version'
        : 'anchorDigest,continuityId,integrityDigest,policyRevision,preparedDigest,seq,streamId,version',
    )
  )
    return false
  return (
    (value.version === 1 ||
      (value.version === 2 &&
        hash(value.bindingDigest) &&
        (value.originSeal === null || isObserverOriginSeal(value.originSeal)))) &&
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
  const v2 = !!value && typeof value === 'object' && 'version' in value && value.version === 2
  return (
    closed(
      value,
      v2
        ? 'anchorDigest,integrityDigest,originSeal,policyRevision,seq,version'
        : 'anchorDigest,integrityDigest,policyRevision,seq',
    ) &&
    (!v2 || isObserverOriginSeal(value.originSeal)) &&
    hash(value.anchorDigest) &&
    hash(value.integrityDigest) &&
    integer(value.seq) &&
    integer(value.policyRevision)
  )
}
export function isObserverRecoveryRequest(operation: unknown, input: unknown): boolean {
  return operation === 'anchor'
    ? closed(input, '') || (closed(input, 'version') && input.version === 2)
    : operation === 'witness' && isObserverRecoveryWitness(input)
}
