import { isOtlpScopeDescriptor, type OtlpScopeDescriptor } from '@agnes/observability/observer'
import { inspectJsonData, jcs, sha256Hex } from '@agnes/protocol'
import type { OtlpPageJob } from '@agnes/worker-runtime'
export type OtlpIndexedDelivery = {
  job: OtlpPageJob
  lane: 'live' | 'revision'
  descriptor: OtlpScopeDescriptor
  cut: { streamId: string; turnId: string; turnStartSeq: number; sourceCut: number; rulesDigest: string }
  ownerGeneration: string
  workerGeneration: number
  hostIncarnation: string
  ordinal: number
  cursor: string | null
}
const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const integer = (value: unknown, minimum = 0): value is number =>
  Number.isSafeInteger(value) && (value as number) >= minimum
/** Data integrity only; the actual owner still binds original object identities and source proofs. */
export function validOtlpDelivery(value: OtlpIndexedDelivery) {
  if (
    !inspectJsonData(value, 16 * 1024).ok ||
    !value ||
    Object.keys(value).sort().join() !==
      'cursor,cut,descriptor,hostIncarnation,job,lane,ordinal,ownerGeneration,workerGeneration' ||
    !isOtlpScopeDescriptor(value.descriptor) ||
    !['live', 'revision'].includes(value.lane) ||
    typeof value.ownerGeneration !== 'string' ||
    !value.ownerGeneration ||
    Buffer.byteLength(value.ownerGeneration) > 128 ||
    !integer(value.workerGeneration, 1) ||
    !hash(value.hostIncarnation) ||
    !integer(value.ordinal) ||
    (value.cursor !== null && (typeof value.cursor !== 'string' || Buffer.byteLength(value.cursor) > 4096))
  )
    return false
  const job = value.job,
    cut = value.cut,
    descriptor = value.descriptor
  return (
    !!job &&
    Object.keys(job).sort().join() ===
      (job.completion === undefined
        ? 'changeDigest,jobId,projectionGeneration,scopeId,sourceCut,sourceProof,sourceSeq'
        : 'changeDigest,completion,jobId,projectionGeneration,scopeId,sourceCut,sourceProof,sourceSeq') &&
    [job.jobId, job.scopeId, job.changeDigest].every(hash) &&
    integer(job.sourceCut, 1) &&
    integer(job.sourceSeq, job.sourceCut) &&
    (job.completion === undefined || ['turn-end', 'revision'].includes(job.completion)) &&
    (value.lane === 'revision') === (job.completion === 'revision') &&
    job.projectionGeneration === descriptor.projectionGeneration &&
    !!job.sourceProof &&
    Object.keys(job.sourceProof).sort().join() === 'integrityDigest,throughSeq' &&
    integer(job.sourceProof.throughSeq, job.sourceSeq) &&
    hash(job.sourceProof.integrityDigest) &&
    !!cut &&
    Object.keys(cut).sort().join() === 'rulesDigest,sourceCut,streamId,turnId,turnStartSeq' &&
    integer(cut.turnStartSeq, 1) &&
    cut.turnStartSeq <= cut.sourceCut &&
    cut.sourceCut === job.sourceCut &&
    cut.streamId === descriptor.grant.streamId &&
    cut.rulesDigest === descriptor.grant.rulesDigest &&
    cut.turnId === descriptor.logicalTurnId &&
    cut.turnId === sha256Hex(jcs([cut.streamId, cut.turnStartSeq]))
  )
}
export function otlpDeliveryReservation(value: OtlpIndexedDelivery) {
  // Cursor growth is funded before the first actual indexed write/page ACK.
  const maximum = {
    ...value,
    ordinal: Number.MAX_SAFE_INTEGER,
    cursor: 'x'.repeat(4096),
    job: {
      ...value.job,
      sourceCut: Number.MAX_SAFE_INTEGER,
      sourceSeq: Number.MAX_SAFE_INTEGER,
      sourceProof: { ...value.job.sourceProof, throughSeq: Number.MAX_SAFE_INTEGER },
      completion: value.lane === 'revision' ? ('revision' as const) : ('turn-end' as const),
    },
    cut: { ...value.cut, sourceCut: Number.MAX_SAFE_INTEGER },
  }
  if (!validOtlpDelivery(value) || !inspectJsonData(maximum, 16 * 1024).ok)
    throw Error('observerOtlpPageRefused')
  return JSON.parse(jcs(maximum)) as OtlpIndexedDelivery
}

export function sameLiveOtlpBinding(left: OtlpIndexedDelivery, right: OtlpIndexedDelivery) {
  return (
    left.lane === 'live' &&
    right.lane === 'live' &&
    left.job.completion === undefined &&
    left.job.scopeId === right.job.scopeId &&
    left.ownerGeneration === right.ownerGeneration &&
    left.workerGeneration === right.workerGeneration &&
    left.hostIncarnation === right.hostIncarnation &&
    jcs(left.descriptor) === jcs(right.descriptor)
  )
}
