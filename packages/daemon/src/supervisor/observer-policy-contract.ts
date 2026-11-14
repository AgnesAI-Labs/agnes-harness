import type { UsageStorageAccount, UsageStorageBudget } from '@agnes/observability/observer'
import type {
  ObserverAdminActivateParams,
  ObserverAdminChannel,
  ObserverAdminContinuationParams,
  ObserverAdminRevokeParams,
} from '@agnes/protocol/gen/app-server'

export type ObserverPolicyChannel = 'otlp' | 'usage' | 'trajectory'
export type ObserverPolicySelection = {
  enabled: boolean
  destinationId?: string
  routeGeneration: number
  configurationDigest?: string
}
export type ObserverPolicyDocument = {
  version: 1
  bindingId: string
  policyNamespaceId: string
  revision: number
  minimumGrantRevisionByChannel: Record<ObserverPolicyChannel, number>
  channels: Record<ObserverPolicyChannel, ObserverPolicySelection>
}
export type ObserverPolicyHead = {
  version: 1
  bindingId: string
  policyNamespaceId: string
  operationId: string
  phase: 'intent' | 'target' | 'settled'
  baseDigest: string | null
  baseRevision: number | null
  targetDigest: string | null
  revision: number | null
  kind: 'setup' | 'configure'
  target: ObserverPolicyDocument | null
}
export type ObserverPolicyMarker = {
  version: 1
  operationId: string
  headDigest: string
  phase: 'intent' | 'settled'
}
/** A checkpoint operation retains its original lifetime even when its result rejects early. */
export type ObserverPolicyIO<T> = { result: Promise<T>; drained: Promise<void> }
/** Trusted structural port. Installation requires the owning checkpoint's real absent-only method. */
export interface ObserverPolicyCheckpoint {
  /** Read-only cost plan from the admitted physical inventory, including caused registry bytes. */
  replacementCost(
    next: ObserverPolicyHead,
    previous: ObserverPolicyHead | undefined,
  ): { peakAdditionalBytes: number; settledDeltaBytes: number }
  /** Existing private metadata only (at most 16 KiB); never creates, repairs or starts a Worker. */
  read(): Promise<unknown | undefined>
  compareAndSwap(expectedDigest: string, next: ObserverPolicyHead): ObserverPolicyIO<void>
  writeIfAbsent(next: ObserverPolicyHead): ObserverPolicyIO<void>
}
export interface ObserverPolicyStorage {
  read(): Promise<{
    policy?: ObserverPolicyDocument
    marker?: ObserverPolicyMarker
    head?: ObserverPolicyHead
  }>
  beginSetup(
    bindingId: string,
    namespace: string,
    operationId: string,
    expectedHead?: ObserverPolicyHead,
  ): Promise<ObserverPolicyHead>
  finishSetup(intent: ObserverPolicyHead, target: ObserverPolicyDocument): Promise<void>
  commit(
    target: ObserverPolicyDocument,
    operationId: string,
    kind: 'setup' | 'configure',
    expectedHead?: ObserverPolicyHead,
  ): Promise<void>
}
/** Each promise settles only after its original source work and cleanup actually drain. */
export interface ObserverPolicyInventory {
  begin(bindingId: string): Promise<{ inventoryId: string; genuinelyFresh: boolean }>
  sessions(
    inventoryId: string,
    after: string | undefined,
    limit: 64,
  ): Promise<{ keys: readonly string[]; more: boolean }>
  revisions(
    inventoryId: string,
    sessionId: string,
    after: number,
    limit: 64,
  ): Promise<{ rows: readonly { seq: number; policyRevision: number }[]; more: boolean }>
  /** Final owning writer/inventory barrier; unavailable or incomplete proof rejects. */
  finish(inventoryId: string, bindingId: string): Promise<void>
}
export type ObserverPolicyMetadata = {
  bindingId: string
  fingerprint: string
  evidence: 'fresh' | 'unenrolled' | 'unknown' | 'unsafe' | 'futureFormat'
}
export type { ObserverOwnerAdminPort } from '@agnes/daemon-rpc/local/methods/observer'
export type ObserverPolicySessionSnapshot = {
  sessionId: string
  policyNamespaceId: string
  /** Current policy CAS revision, not the retained grant's issuance revision. */
  policyRevision: number
  channels: Record<
    ObserverPolicyChannel,
    Pick<ObserverAdminChannel, 'state' | 'reason' | 'canActivate' | 'canRevoke'>
  >
  canEnrollContinuation: boolean
}
export interface ObserverPolicyOwnerOptions {
  store: ObserverPolicyStorage
  metadata(): Promise<ObserverPolicyMetadata>
  inventory?: ObserverPolicyInventory
  /** Real backend owner/session/readOnly authorization; never derived from request fields. */
  authorize(context: unknown, write: boolean, sessionId?: string): Promise<{ readOnly: boolean }>
  /** Synchronous daemon fence precedes every mutating attempt, including quota/source failure. */
  fence(channels: readonly ObserverPolicyChannel[], sessionId?: string): void
  fenceAcknowledged(channels: readonly ObserverPolicyChannel[], sessionId?: string): Promise<void>
  session?: {
    /** Existing bounded owning status only; never starts a Worker, source scan, repair or network probe. */
    snapshot?(
      sessionId: string,
      policy: ObserverPolicyDocument,
      context: unknown,
    ): Promise<ObserverPolicySessionSnapshot | undefined>
    activate(
      input: ObserverAdminActivateParams,
      policy: ObserverPolicyDocument,
      context: unknown,
    ): Promise<void>
    revoke(input: ObserverAdminRevokeParams, policy: ObserverPolicyDocument, context: unknown): Promise<void>
    enrollContinuation(
      input: ObserverAdminContinuationParams,
      policy: ObserverPolicyDocument,
      context: unknown,
    ): Promise<void>
  }
  /** Approved current service metadata; no callback accepts approval from client JSON. */
  destination?(
    channel: ObserverPolicyChannel,
    destinationId: string,
  ): { endpointHost: string; approved: boolean; configurationDigest?: string } | undefined
  telemetryDisabled?: boolean
  restartRequired?: boolean
}
export interface ObserverPolicyStoreOptions {
  directory: string
  checkpoint: ObserverPolicyCheckpoint
  budget: UsageStorageBudget
  /** Actual admitted inventory charges all old, temporary and orphan bytes before growth. */
  admit(account: UsageStorageAccount): Promise<void>
}

/** Current-instance legacy configuration owner. These ports are never supplied by RPC JSON. */
export interface ObserverPolicyLegacyPort {
  read(context: unknown): Promise<import('@agnes/protocol/gen/app-server').AdminObservabilityResult>
  /** Resolves only after the original durable configuration write and cleanup drain. */
  save(
    settings: import('@agnes/protocol/gen/app-server').ObservabilitySettings,
    context: unknown,
  ): Promise<import('@agnes/protocol/gen/app-server').AdminObservabilityResult>
  /** Approved synthetic, content-free current-service probe; no draft endpoints or sessions. */
  probe(context: unknown): Promise<import('@agnes/protocol/gen/app-server').AdminObservabilityResult>
  describe(
    settings: import('@agnes/protocol/gen/app-server').ObservabilitySettings,
  ): Promise<{ configurationDigest: string; destinationId?: string }>
}
