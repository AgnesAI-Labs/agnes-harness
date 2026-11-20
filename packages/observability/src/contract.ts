import { defineKind, type ProviderIdentity, type ServicePorts } from '@agnes/extension-api'
import type { EventEnvelope } from '@agnes/protocol'

export type {
  ActivateObserverInput,
  ObserverBackendCommand,
  ObserverBackendOperation,
  ObserverChannel,
  ObserverContinuityPort,
  ObserverOriginSeal,
  ObserverReadPort,
  ObserverReadSnapshot,
  ObserverRecoveryAnchor,
  ObserverRecoveryExecution,
  ObserverRecoveryWitness,
  ObserverRetentionPort,
  ObserverWriterPort,
} from './observer-contract.js'

export interface ObservabilitySession {
  workspace?: string
  generation?: string
  pin?: string
  version?: string
  /**
   * Set by the Host only for a live child session, from its verified child scope: the parent session
   * key. The official provider exports it only as the opaque `session.parent_id`; never send it raw.
   */
  parentSessionKey?: string
  /** Content involving these private roots is always omitted. */
  privateRoots?: readonly string[]
}

export interface ObservabilityHealth {
  status: 'disabled' | 'idle' | 'ok' | 'backoff' | 'rejected' | 'closed'
  queued: number
  dropped: number
  failures: number
  lastExportAt?: string
}

/** Live trusted owner authority. Serialized data never supplies these callbacks. */
export interface ObservabilityExportScope {
  /** Abort this lifetime when destination, grant epoch or content policy is invalidated. */
  readonly signal: AbortSignal
  /** Digest of the actual resolved traces/metrics/logs endpoint tuple. */
  readonly destinationKey: string
  authorizeSend(signal: AbortSignal): Promise<void>
  /** Reusable read-only current-authority predicate at capture and each send attempt.
   * Never consumes a per-request ticket; must synchronously return primitive true.
   */
  beforeSend(): boolean
  /** Reusable read-only current destination content permission. Strict synchronous true only; missing means metadata. */
  contentAllowed?(): boolean
}
export interface ObservabilityObservationContext {
  readonly scope: ObservabilityExportScope
  readonly toolAttributes?: Readonly<{ 'gen_ai.tool.name': string }>
}
export type ObservabilityAttributes = Readonly<Record<string, string | number | boolean>>
export interface ObservabilityCanonicalBatch {
  readonly cutId: string
  readonly sourceCut: number
  readonly turnStartSeq: number
  readonly revision?: Readonly<{
    sourceSeq: number
    changeDigest: string
    originalTurnId: string
    mode: 'replacement'
  }>
  readonly calls: readonly {
    readonly id: string
    readonly seq: number
    /** Unique committed request/sent, never a reused request/header. */
    readonly requestSeq: number | null
    readonly stepStartSeq: number | null
    readonly startedAt: string | null
    readonly endedAt: string | null
    readonly attributes: ObservabilityAttributes
  }[]
}

/** Passive committed-event consumer. Failure must never change execution or authorization. */
export interface ObservabilityProvider extends ProviderIdentity {
  bindSession(key: string, resource?: ObservabilitySession): () => void
  observe(key: string, event: Readonly<EventEnvelope>, context?: ObservabilityObservationContext): void
  observeCanonical?(
    key: string,
    batch: ObservabilityCanonicalBatch,
    context?: ObservabilityObservationContext,
  ): void
  observeCanonicalRevision?(
    key: string,
    batch: ObservabilityCanonicalBatch & { revision: NonNullable<ObservabilityCanonicalBatch['revision']> },
    context?: ObservabilityObservationContext,
  ): void
  drainScope?(scope: ObservabilityExportScope): Promise<void>
  readonly lifetimeDrained?: Promise<void>
  child(parent: string, child: string, phase: 'start' | 'end', failed?: boolean): void
  lifecycle(
    component: 'daemon' | 'worker',
    phase: 'start' | 'stop' | 'restart',
    queueDepth?: number,
    id?: string,
  ): void
  queueDepth(depth: number): void
  correlation(key: string): { traceId: string; spanId: string } | undefined
  health?(): ObservabilityHealth
  flush(): Promise<void>
  dispose(): Promise<void>
}

/**
 * Process-scoped exporter. The shared queue stays inside this package's home refcount.
 * The descriptor grants no ledger, input, or projection ports.
 */
export const observabilityKind = defineKind<ObservabilityProvider, ServicePorts>({
  kind: 'observability',
  bind: { cardinality: 'single', instanceScope: 'process', ports: [] },
  scope: 'process',
})

export { createOriginalObserverTurnAdmission } from './observer-admission.js'
export { revalidateObserverBirthParent, verifyObserverBirthSource } from './observer-birth-source.js'
export {
  isObserverOriginChild,
  isObserverOriginChildQuery,
  isObserverOwnBirth,
  type ObserverOriginChild,
  type ObserverOriginChildQuery,
  type ObserverOwnBirth,
} from './observer-origin-child.js'
/** Read-only source contract verification; no service, store, writer or sender is constructed. */
export {
  discoverObserverChildHead,
  readObserverOriginGap,
  revalidateObserverOriginHead,
  verifyObserverChildBirth,
  verifyObserverOriginSource,
} from './observer-origin-recovery.js'
export { isOtlpScopeDescriptor, type OtlpScopeDescriptor } from './observer-otlp-descriptor.js'
export {
  isObserverOriginSeal,
  isObserverRecoveryAnchor,
  isObserverRecoveryRequest,
  isObserverRecoveryWitness,
} from './observer-recovery-contract.js'
