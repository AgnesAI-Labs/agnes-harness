import { observabilityConfig, observabilityDestinationKey } from '@agnes/observability'
import { jcs, type ObserverGrant, sha256Hex } from '@agnes/protocol'
import type { ObserverPolicyDocument } from './observer-policy-contract.js'
/** A live child's scope binding (contract §11 `ScopeChild`). */
export type OtlpChildBinding = Readonly<{ parentSessionId: string; childIncarnation: string }>
export type OtlpConfiguration = {
  destinationId: string
  configurationDigest: string
  contentDigest: string
  endpointHost: string
}
/** Actual home metadata only. No grant, capability, actor or content permission comes from settings. */
export function readOtlpConfiguration(home: string): OtlpConfiguration | undefined {
  try {
    const config = observabilityConfig({}, { ...process.env, AGH_HOME: home })
    if (!config.enabled) return
    const endpoint =
      config.tracesEndpoint ??
      (config.endpoint ? `${config.endpoint.replace(/\/$/, '')}/v1/traces` : undefined)
    if (!endpoint) return
    return {
      destinationId: observabilityDestinationKey(config),
      configurationDigest: sha256Hex(jcs(config)),
      contentDigest: sha256Hex(jcs({ redaction: config.redaction ?? 'metadata' })),
      endpointHost: new URL(endpoint).host,
    }
  } catch {
    return
  }
}
/** Private actual manager ports; absence leaves the default legacy/OTLP route denied. */
export type ObserverOtlpPolicyPort = {
  priority<T>(work: () => Promise<T>): Promise<T>
  configuration(): OtlpConfiguration | undefined
  prepareConfiguration(): Promise<void>
  /** `child` names the same live child object for a child's own root admission and scopes. */
  beforeActivate(id: string, child?: OtlpChildBinding): Promise<void>
  activate(
    id: string,
    grant: ObserverGrant,
    policy: ObserverPolicyDocument,
    child?: OtlpChildBinding,
  ): Promise<void>
  current(id: string, grant: ObserverGrant): boolean
  fence(id?: string): void
  /** Ends a child's OTLP session for good once its original work drains; ordinary sessions are kept. */
  drop(id: string): Promise<void>
  ownerChanged(): void
}
