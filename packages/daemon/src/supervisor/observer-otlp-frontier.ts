import { inspectJsonData, jcs, type ObserverGrant, validateAgainst } from '@agnes/protocol'
import { ObserverGrant as GrantSchema } from '@agnes/protocol/gen/session-v1'
import type { OtlpRootProof } from './observer-otlp-state.js'

/** Disposable indexed DATA ONLY. It cannot restore source/native/grant authority. */
export type OtlpFrontier = {
  sessionId: string
  root: OtlpRootProof
  grant: ObserverGrant
  captureEpoch: number
  ownerGeneration: string
  workerGeneration: number
  hostIncarnation: string
}
const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const bounded = (value: unknown, bytes: number) =>
  typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= bytes
const positive = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1
export function validOtlpFrontier(value: unknown): value is OtlpFrontier {
  if (!inspectJsonData(value, 16 * 1024).ok || !value || typeof value !== 'object') return false
  const metadata = value as OtlpFrontier,
    root = metadata.root
  return (
    Object.keys(metadata).sort().join() ===
      'captureEpoch,grant,hostIncarnation,ownerGeneration,root,sessionId,workerGeneration' &&
    bounded(metadata.sessionId, 512) &&
    bounded(metadata.ownerGeneration, 128) &&
    positive(metadata.captureEpoch) &&
    positive(metadata.workerGeneration) &&
    hash(metadata.hostIncarnation) &&
    validateAgainst(GrantSchema, metadata.grant).ok &&
    metadata.grant.channel === 'otlp' &&
    !!root &&
    Object.keys(root).sort().join() ===
      'grant,grantActorDigest,integrityDigest,otlpGrants,sourceBinding,startDigest,supported,throughSeq' &&
    root.supported === true &&
    positive(root.throughSeq) &&
    positive(root.otlpGrants) &&
    [root.integrityDigest, root.startDigest, root.sourceBinding, root.grantActorDigest].every(hash) &&
    jcs(root.grant) === jcs(metadata.grant) &&
    metadata.grant.grantCut < root.throughSeq
  )
}

/** Additional bytes on the SAME frontier reservation, not another record/account or client cost. */
export function otlpNativeReservation(metadata: OtlpFrontier) {
  if (!validOtlpFrontier(metadata)) throw Error('observerOtlpProgressUnknown')
  const hash = 'f'.repeat(64),
    maximum = Number.MAX_SAFE_INTEGER
  return Buffer.byteLength(
    jcs({
      claim: {
        sessionId: metadata.sessionId,
        grant: jcs(metadata.grant),
        grantActorDigest: hash,
        sourceBinding: hash,
        epoch: maximum,
        references: maximum,
        ready: false,
        failed: false,
      },
      originalQuery: {
        grant: metadata.grant,
        turnStartSeq: maximum,
        turnId: hash,
        sourceProof: { throughSeq: maximum, integrityDigest: hash },
      },
      reply: {
        ...metadata.root,
        throughSeq: maximum,
        otlpGrants: maximum,
        integrityDigest: hash,
        startDigest: hash,
        sourceBinding: hash,
        grantActorDigest: hash,
      },
    }),
  )
}
