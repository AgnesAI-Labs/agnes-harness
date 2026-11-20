import type { EventEnvelope, ObserverGrant, ObserverPrepared, ObserverReceipt } from '@agnes/protocol'

export type ObserverChannel = 'otlp' | 'usage' | 'trajectory'
export type ActivateObserverInput = {
  channel: ObserverChannel
  destinationId: string
  expectedPolicyRevision: number
}

/** Reads committed, integrity-verified source facts; implementations enforce limits before decoding. */
/**
 * One immutable cut, serial operations, at most 64 rows and 1 MiB per page (one row may use 4 MiB).
 * The read cursor starts on the first scan; later scans use the previous nextSeq. Integrity may
 * advance independently without moving that cursor; only its current verified cut is queryable.
 * close/abort cancels and drains the lease. Future calls refuse. Returned digests remain exact-cut
 * provenance, never evidence about a later transaction or mutable source. Owners close before
 * visiting another session; cancellation releases the read transaction and its WAL retention.
 */
export interface ObserverReadSnapshot {
  scan(
    query: { fromSeq: number; limit: number; maxBytes: number; maxEventBytes: number },
    signal: AbortSignal,
  ): Promise<{
    events: readonly Readonly<EventEnvelope>[]
    nextSeq: number
    sourceBytes: number
    /** Optional verified chained row digests aligned with events (null: absent proof); never wire data. */
    rowIntegrity?: readonly { seq: number; digest: string | null }[]
  }>
  integrityAt(seq: number, signal: AbortSignal): Promise<string>
  close(): Promise<void>
}
export interface ObserverReadPort {
  snapshot?(sessionId: string, toSeq: number, signal: AbortSignal): Promise<ObserverReadSnapshot>
  list(
    cursor: string | undefined,
    limit: number,
    signal: AbortSignal,
  ): Promise<{ items: readonly { sessionId: string; lastSeq: number }[]; cursor?: string }>
  scan(
    sessionId: string,
    query: { fromSeq: number; toSeq: number; limit: number; maxBytes: number; maxEventBytes: number },
    signal: AbortSignal,
  ): Promise<{ events: readonly Readonly<EventEnvelope>[]; sourceBytes: number; nextSeq: number }>
  integrityAt(sessionId: string, seq: number, signal: AbortSignal): Promise<string>
  privacy(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{ workspace?: string; privateRoots: readonly string[]; memory: boolean }>
}

/** Operations serialized by the owning session writer; no arbitrary append capability. */
export interface ObserverWriterPort {
  installRules(
    sessionId: string,
    input: { rulesVersion: string },
    signal: AbortSignal,
  ): Promise<{ seq: number; rulesDigest: string }>
  setRulesBoundary(
    sessionId: string,
    input: { rulesDigest: string; expectedPolicyRevision: number },
    signal: AbortSignal,
  ): Promise<{ seq: number }>
  bindLocalRebuild(
    sessionId: string,
    input: { rulesDigest: string },
    signal: AbortSignal,
  ): Promise<{ seq: number; fromSeq: number; toSeq: number }>
  enrollContinuation(
    sessionId: string,
    input: { expectedPolicyRevision: number; reason: 'restore' | 'copy' | 'import' | 'fork' },
    signal: AbortSignal,
  ): Promise<{ streamId: string; inheritedThrough: number }>
  activate(sessionId: string, input: ActivateObserverInput, signal: AbortSignal): Promise<ObserverGrant>
  revoke(
    sessionId: string,
    channel: ObserverChannel,
    destinationId: string,
    signal: AbortSignal,
  ): Promise<void>
  prepare(sessionId: string, manifest: ObserverPrepared, signal: AbortSignal): Promise<{ seq: number }>
  acknowledge(sessionId: string, receipt: ObserverReceipt, signal: AbortSignal): Promise<{ seq: number }>
}

export interface ObserverRetentionPort {
  pin(
    input: { sessionId: string; fromSeq: number; toSeq: number; reasonId: string },
    signal: AbortSignal,
  ): Promise<void>
  release(reasonId: string, signal: AbortSignal): Promise<void>
}

/** Original private registry data only; these scalars confer no current or send authority. */
export type ObserverOriginSeal = Readonly<{
  version: 1
  producerIncarnation: string
  sessionId: string
  lane: string
  streamId: string
  continuityId: string
  bindingDigest: string
  coveredSeq: number
  integrityDigest: string
  policyRevision: number
  mac: string
}>
type RecoveryAnchorFields = {
  continuityId: string
  streamId: string
  seq: number
  integrityDigest: string
  policyRevision: number
  preparedDigest: string
  anchorDigest: string
}
export type ObserverRecoveryAnchor = Readonly<
  RecoveryAnchorFields &
    ({ version: 1 } | { version: 2; bindingDigest: string; originSeal: ObserverOriginSeal | null })
>
type RecoveryWitnessFields = {
  anchorDigest: string
  seq: number
  integrityDigest: string
  policyRevision: number
}
export type ObserverRecoveryWitness = Readonly<
  RecoveryWitnessFields & ({ version?: never } | { version: 2; originSeal: ObserverOriginSeal })
>
export type ObserverRecoveryExecution = Readonly<{
  result: Promise<ObserverRecoveryAnchor | undefined>
  drained: Promise<void>
}>

/** Injected by trusted assembly, with no client-controlled paths. */
export interface ObserverContinuityPort {
  anchor?(sessionId: string, signal: AbortSignal): Promise<ObserverRecoveryAnchor | undefined>
  executeRecovery?(
    sessionId: string,
    operation: 'anchor' | 'witness',
    input: Readonly<ObserverRecoveryWitness> | Readonly<Record<never, never>> | Readonly<{ version: 2 }>,
    signal: AbortSignal,
  ): ObserverRecoveryExecution

  inspect(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{
    state: 'continuous' | 'continuationRequired' | 'continuityUnavailable'
    continuityId?: string
  }>
  enroll(sessionId: string, streamId: string, signal: AbortSignal): Promise<void>
  witness(
    sessionId: string,
    input: { seq: number; integrityDigest: string; policyRevision: number },
    signal: AbortSignal,
  ): Promise<void>
}

/** Authenticated internal backend lane; client JSON cannot select a backend or exporter. */
export type ObserverBackendOperation =
  | 'list'
  | 'scan'
  | 'integrityAt'
  | 'privacy'
  | 'ancestry'
  | 'privacyParents'
  | 'deliver'
  | 'head'
  | 'otlp.root'
  | 'otlp.child'
  | 'otlp.prepare'
  | 'otlp.prepare.local'
  | 'usage.delivery-recovery'
  | 'origin.child'
  | 'retention.pin'
  | 'retention.release'
  | 'snapshot.open'
  | 'snapshot.scan'
  | 'snapshot.integrity'
  | 'snapshot.close'
export type ObserverBackendCommand = (
  id: string | undefined,
  operation: ObserverBackendOperation,
  input: unknown,
  signal: AbortSignal,
) => Promise<unknown>
