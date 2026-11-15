import type { OtlpScopeDescriptor } from '@agnes/observability/observer'
import { jcs, sha256Hex } from '@agnes/protocol'
import type { OtlpIndexedDelivery } from '../../src/supervisor/observer-otlp-job.js'

const hash = 'a'.repeat(64)
export const descriptor: OtlpScopeDescriptor = {
  sessionId: 's',
  logicalTurnId: sha256Hex(jcs([hash, 11])),
  grantActorDigest: hash,
  policyNamespaceId: hash,
  destinationKey: hash,
  configurationDigest: hash,
  contentDigest: hash,
  sourceBinding: hash,
  privacyDigest: hash,
  routeGeneration: 1,
  projectionGeneration: 'generation-1',
  captureEpoch: 1,
  grant: {
    channel: 'otlp',
    destinationId: hash,
    streamId: hash,
    epoch: 1,
    policyRevision: 1,
    rulesDigest: hash,
    grantCut: 1,
    rulesEventSeq: 1,
    continuityId: hash,
  },
}

export function indexedDelivery(sourceSeq: number): OtlpIndexedDelivery {
  return {
    descriptor,
    lane: 'live' as const,
    ownerGeneration: 'owner',
    workerGeneration: 1,
    hostIncarnation: hash,
    ordinal: 0,
    cursor: null,
    cut: {
      streamId: descriptor.grant.streamId,
      turnId: descriptor.logicalTurnId,
      turnStartSeq: 11,
      sourceCut: sourceSeq,
      rulesDigest: descriptor.grant.rulesDigest,
    },
    job: {
      jobId: sourceSeq.toString(16).padStart(64, '0'),
      scopeId: hash,
      sourceCut: sourceSeq,
      sourceSeq,
      projectionGeneration: descriptor.projectionGeneration,
      changeDigest: hash,
      sourceProof: { throughSeq: 1000, integrityDigest: hash },
    },
  }
}
