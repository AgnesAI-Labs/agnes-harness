import type { ObserverGrant, ObserverPrepared } from '@agnes/protocol'
import type { TrajectoryExecutionTarget, TrajectoryFrame } from './trajectory-delivery-contract.js'
import type { UsageStorageBudget } from './usage-budget.js'
import type { CatalogPrefix } from './usage-checkpoint-contract.js'

export type TrajectoryHead = Readonly<{
  version: 1
  kind: 'trajectory-head'
  namespace: string
  enrollmentId: string
  continuityId: string
  bindingDigest: string
  generation: number
  catalog: CatalogPrefix
  maxObservedAt: number
  unpreparedCount: number
  intentId: string | null
}>
export type TrajectoryEnrollment = Readonly<{
  version: 1
  enrollmentId: string
  continuityId: string
  bindingDigest: string
  phase: 'intent' | 'ready'
}>
export type TrajectoryStageAdmission = Readonly<{
  sessionId: string
  grant: Readonly<ObserverGrant>
  fromSeq: number
  target: TrajectoryExecutionTarget
  policyContextDigest: string
  retentionReason: string
}>
export type TrajectoryDraft = TrajectoryStageAdmission &
  Readonly<{
    version: 1
    kind: 'draft'
    intentId: string
    grantDigest: string
    firstPreparedAt: string
  }>
export type TrajectoryStored = Readonly<{
  version: 1
  kind: 'batch'
  intentId: string
  sessionId: string
  grant: Readonly<ObserverGrant>
  grantDigest: string
  frame0: Readonly<Extract<ObserverPrepared, { channel: 'trajectory' }>>
  policyContextDigest: string
  retentionReason: string
  sourceCount: number
  payloadBytes: number
  frameDigests: readonly string[]
}>
export interface OwnedBatchProjection {
  frames: AsyncIterable<TrajectoryFrame>
  /** Closes and drains the ORIGINAL source rows/snapshot, including after completion or abort. */
  close(): Promise<void>
}
export type TrajectoryFindCursor = Readonly<{
  version: 1
  namespace: string
  catalogId: string
  grantDigest: string
  after: string
}>
export type TrajectorySeekPosition =
  | Readonly<{ kind: 'before'; fromSeq: number }>
  | Readonly<{ kind: 'after'; qKey: string }>
export interface TrajectorySpoolOwnerSeek {
  seekStart(
    input: Readonly<{
      namespace: string
      catalog: CatalogPrefix
      grant: Readonly<ObserverGrant>
      cursor?: TrajectoryFindCursor
    }>,
    signal: AbortSignal,
  ): Promise<
    Readonly<{ state: 'ready'; position: TrajectorySeekPosition }> | Readonly<{ state: 'seekUnavailable' }>
  >
}
export type RebuildPosition = Readonly<{
  sessionKey: string
  preparedSeq: number
  grantDigest: string
  batchId: string
}>
export type RebuildCursor = Readonly<{
  version: 1
  namespace: string
  enrollmentId: string
  continuityId: string
  catalogId: string
  after: RebuildPosition
}>
export type RebuildPrepared = Readonly<{
  sessionId: string
  grant: Readonly<ObserverGrant>
  frame0: Readonly<Extract<ObserverPrepared, { channel: 'trajectory' }>>
  policyContextDigest: string
  retentionReason: string
  target: TrajectoryExecutionTarget
  preparedSource: Readonly<{ seq: number; digest: string; prefixCut: number; prefixDigest: string }>
}>
export type RebuildPage = Readonly<{
  version: 1
  items: readonly RebuildPrepared[]
  cursor?: RebuildCursor
  complete: boolean
}>
/** Original owning handle: values are detached and each source lease drains before its method returns. */
export interface OriginalReconstructionGate {
  readonly signal: AbortSignal
  assertCurrent(): void
  reconstructionPage(
    input: Readonly<{ head: TrajectoryHead; cursor?: RebuildCursor }>,
    signal: AbortSignal,
  ): Promise<RebuildPage>
  /** Proves original source/witness/context/eligible target AND acquires the actual derivative pin. */
  verifyReconstructionPrepared(item: RebuildPrepared, signal: AbortSignal): Promise<void>
  openReconstructionBatch(item: RebuildPrepared, signal: AbortSignal): Promise<OwnedBatchProjection>
  finishReconstruction(head: TrajectoryHead, signal: AbortSignal): Promise<void>
  close(): Promise<void>
}
/** Trusted construction ports. Structural values or parsed HTTP responses never implement proof. */
export interface TrajectoryHeadOwner {
  read(signal: AbortSignal): Promise<unknown | undefined>
  createExpectedAbsent(next: TrajectoryHead, signal: AbortSignal): Promise<void>
  replaceExpected(expected: TrajectoryHead, next: TrajectoryHead, signal: AbortSignal): Promise<void>
}
export interface TrajectorySpoolOwner extends TrajectorySpoolOwnerSeek, TrajectoryHeadOwner {
  /** Failed begin owns its partial acquisition cleanup; no source/caller JSON is a proof. */
  beginReconstruction(
    input: Readonly<{ head: TrajectoryHead; mode: 'replace-absent' | 'resume-intent' }>,
    signal: AbortSignal,
  ): Promise<OriginalReconstructionGate>
  /** Called after full fixed-account inventory. Caused registry initialization reserves that SAME budget. */
  inspect(signal: AbortSignal): Promise<
    Readonly<{
      namespace: string
      continuityId: string
      bindingDigest: string
      inventory: 'complete'
      firstEver: boolean
    }>
  >
  /** Must establish current receiver/grant/context/fixed cut and the actual own pin BEFORE quota. */
  verifyStage(admission: TrajectoryStageAdmission, signal: AbortSignal): Promise<void>
  /** Fresh original-source/context verification for an intact final selection during recovery. */
  verifyStored(batch: TrajectoryStored, signal: AbortSignal): Promise<void>
  verifyPrepared(batch: TrajectoryStored, proof: unknown, signal: AbortSignal): Promise<void>
  verifyReceipt(batch: TrajectoryStored, proof: unknown, signal: AbortSignal): Promise<void>
  verifyAbandonment(grant: Readonly<ObserverGrant>, proof: unknown, signal: AbortSignal): Promise<void>
  releasePin(selection: TrajectoryDraft | TrajectoryStored, signal: AbortSignal): Promise<void>
}
export type TrajectorySpoolOptions = Readonly<{
  directory: string
  budget: UsageStorageBudget
  /** Full fixed-account inventory, including outside head, unattributed temps and caused registry. */
  outsideFiles: readonly { account: string; path: string; pendingDirectory?: string }[]
  headAccount: string
  registryAccount: string
  owner: TrajectorySpoolOwner
  now(): number
  signal: AbortSignal
}>
export type TrajectorySpoolPage = Readonly<{
  items: readonly Readonly<{ intentId: string; manifestDigest: string; state: 'staged' | 'prepared' }>[]
  cursor?: string
}>
export interface TrajectorySpool {
  stage(
    admission: TrajectoryStageAdmission,
    openBatch: (signal: AbortSignal) => Promise<OwnedBatchProjection>,
    signal: AbortSignal,
  ): Promise<TrajectoryStored>
  find(
    grant: Readonly<ObserverGrant>,
    cursor: string | undefined,
    limit: number,
    signal: AbortSignal,
  ): Promise<TrajectorySpoolPage>
  /** Bounded keyset page of every retained selection (draft or batch): its session and whole grant. */
  retained(
    cursor: string | undefined,
    limit: number,
    signal: AbortSignal,
  ): Promise<
    Readonly<{
      items: readonly Readonly<{ sessionId: string; grant: Readonly<ObserverGrant> }>[]
      cursor?: string
    }>
  >
  readManifest(batchId: string, signal: AbortSignal): Promise<TrajectoryStored>
  readFrame(batchId: string, index: number, signal: AbortSignal): Promise<Uint8Array>
  markPrepared(batch: TrajectoryStored, proof: unknown, signal: AbortSignal): Promise<void>
  reclaim(batch: TrajectoryStored, proof: unknown, signal: AbortSignal): Promise<void>
  abandon(grant: Readonly<ObserverGrant>, proof: unknown, signal: AbortSignal): Promise<void>
  recover(signal: AbortSignal): Promise<Readonly<{ head: TrajectoryHead; draft?: TrajectoryDraft }>>
  close(): Promise<void>
}
