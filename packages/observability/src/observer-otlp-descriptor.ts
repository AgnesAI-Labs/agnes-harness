import { jcs, type ObserverGrant, validateAgainst } from '@agnes/protocol'
import { ObserverGrant as GrantSchema } from '@agnes/protocol/gen/session-v1'
import { isOtlpScopeChild, type OtlpScopeChild } from './observer-otlp-child.js'
export type OtlpScopeDescriptor = {
  grantActorDigest: string
  sessionId: string
  logicalTurnId: string
  policyNamespaceId: string
  destinationKey: string
  configurationDigest: string
  contentDigest: string
  sourceBinding: string
  privacyDigest: string
  routeGeneration: number
  projectionGeneration: string
  captureEpoch: number
  grant: ObserverGrant
  /** Present only for a live resident child's scope: the Host binds it to that same child object. */
  child?: OtlpScopeChild
}

const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const bounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && new TextEncoder().encode(value).byteLength <= max
const integer = (value: unknown, minimum = 0): value is number =>
  Number.isSafeInteger(value) && (value as number) >= minimum
function closed(value: object, keys: string) {
  return Object.keys(value).sort().join() === keys
}
export function isOtlpScopeDescriptor(value: unknown): value is OtlpScopeDescriptor {
  const d = value as OtlpScopeDescriptor
  if (
    !d ||
    !closed(
      d,
      [
        ...(d.child === undefined ? [] : ['child']),
        ...'captureEpoch,configurationDigest,contentDigest,destinationKey,grant,grantActorDigest,logicalTurnId,policyNamespaceId,privacyDigest,projectionGeneration,routeGeneration,sessionId,sourceBinding'.split(
          ',',
        ),
      ]
        .sort()
        .join(),
    ) ||
    (d.child !== undefined && (!isOtlpScopeChild(d.child) || d.child.parentSessionId === d.sessionId)) ||
    !bounded(d.sessionId, 512) ||
    !bounded(d.logicalTurnId, 512) ||
    !bounded(d.projectionGeneration, 128) ||
    !integer(d.captureEpoch, 1) ||
    !integer(d.routeGeneration) ||
    ![
      d.grantActorDigest,
      d.configurationDigest,
      d.contentDigest,
      d.destinationKey,
      d.policyNamespaceId,
      d.privacyDigest,
      d.sourceBinding,
    ].every(hash) ||
    !validateAgainst(GrantSchema, d.grant).ok ||
    d.grant.channel !== 'otlp'
  )
    return false

  return true
}

/** SAME scope funds one original in-flight request, bounded reply/actor and local bookkeeping copies. */
export function otlpAuthorizationBytes(descriptor: OtlpScopeDescriptor) {
  if (!isOtlpScopeDescriptor(descriptor)) throw Error('observerOtlpAuthorityRefused')
  const request = {
    kind: 'request',
    sessionKey: descriptor.sessionId,
    requestId: 'w9007199254740991',
    method: 'observer',
    params: { operation: 'otlp.authorize', input: { descriptor, scopeId: 'f'.repeat(64) } },
  }
  return 2 * new TextEncoder().encode(jcs(request)).byteLength + 4 * 16 * 1024 + 1024
}
