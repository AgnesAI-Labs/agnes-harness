import { jcs, sha256Hex } from '@agnes/protocol'
import type { OtlpScopeDescriptor } from '../../src/observer-otlp-context.js'

const hash = (digit: string) => digit.repeat(64)
export const descriptor: OtlpScopeDescriptor = {
  grantActorDigest: hash('a'),
  sessionId: 'root',
  logicalTurnId: sha256Hex(jcs([hash('1'), 10])),
  policyNamespaceId: hash('a'),
  destinationKey: hash('b'),
  configurationDigest: hash('c'),
  contentDigest: hash('d'),
  sourceBinding: hash('e'),
  privacyDigest: hash('f'),
  routeGeneration: 1,
  projectionGeneration: 'projection-1',
  captureEpoch: 1,
  grant: {
    channel: 'otlp',
    destinationId: hash('b'),
    streamId: hash('1'),
    epoch: 1,
    policyRevision: 1,
    rulesDigest: hash('2'),
    grantCut: 1,
    rulesEventSeq: 1,
    continuityId: hash('9'),
  },
}
