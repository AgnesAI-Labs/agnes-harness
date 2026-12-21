/// <reference lib="es2024.string" />
import type { Seq, SessionKey } from './common.js'

/** Durable child identity, workspace and budget contracts for persistence providers. */
export type ChildCreationPhase = 'creating' | 'deferred' | 'committed' | 'cancelled'

export type DeferredChildFact = Readonly<{
  childKey: SessionKey
  creationId: string
  attemptId: string
  revision: number
  deferredAt: number
}>

export type CancelledChildFact = Readonly<{
  childKey: SessionKey
  creationId: string
  attemptId: string
  revision: number
  reason: 'workspace_closed' | 'open_failed'
  cancelledAt: number
}>

export type ChildExecutionState =
  | 'creating'
  | 'ready'
  | 'idle'
  | 'paused'
  | 'interrupted'
  | 'running'
  | 'waiting_approval'
  | 'disconnected'
  | 'recovery_pending'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type ChildKind = 'fork' | 'spawn'

export type ChildTaskRecord = {
  childKey: SessionKey
  creationId: string
  attemptId: string
  creationPhase: ChildCreationPhase
  creationRevision: number
  attemptStartedAt: number
  deferredFact?: DeferredChildFact
  cancelledFact?: CancelledChildFact
  parentKey: SessionKey
  rootTaskId: string
  runtimeOwnerSessionKey: SessionKey
  kind: ChildKind
  generationDepth: number
  generationLimit: number
  boundarySeq: Seq
  /** Parent ledger head at admission, independent of the history copied into the child. */
  admissionSeq?: Seq
  inputHash: string
  inputText: string
  attendance?: 'attended' | 'unattended' | 'notify' | 'refuse'
  /** Execution directory snapshot at the start of this call (or the explicitly requested operation).
   * May differ from workspaceRoot in a future version; use workspaceRoot for workspace-owned state, policy and config.
   * Session defaults currently equal workspaceRoot; explicit process/child overrides do not change workspace identity.
   */
  cwd: string
  actorId: string
  budgetScopeId: string
  ancestorScopeIds: string[]
  /** Immutable admission reservation in a shared scope. Zero is a valid grant. Legacy records may omit it. */
  readonly unboundedFloorMicro?: bigint
  workspaceId: string | null
  isolation: 'worktree' | 'shared'
  state: ChildExecutionState
  stateRevision: number
  controlFormat: number
}

export type BudgetScopeRecord = {
  scopeId: string
  rootTaskId: string
  childKey: SessionKey | null
  parentScopeId: string | null
  capMicro: bigint
  settledMicro: bigint
  heldMicro: bigint
}

type ReservationOwner = { sessionKey: string; lane: string; writerEpoch: string; incarnation?: string }

export type ReservationRecord = {
  owner?: ReservationOwner
  permitId: string
  rootTaskId: string
  scopeIds: string[]
  qMicro: bigint
  effectId: string
  requestHash: string
  writerGeneration: number
  status: 'held' | 'settled' | 'released' | 'unknown'
}

export type PlannedWorkspace = {
  workspaceId: string
  childKey: SessionKey
  isolation: 'worktree' | 'shared'
  path: string
  root?: string
  branch?: string
  phase:
    | 'planned'
    | 'preparing'
    | 'attached'
    | 'cleanup_eligible'
    | 'inspecting'
    | 'worktree_removed'
    | 'branch_removed'
    | 'kept_dirty'
    | 'kept_unmerged'
    | 'inspection_failed'
    | 'cleanup_failed'
}

export type CreateDelegatedChildInput = {
  /** Fresh ledger; the existing child task still owns lineage and budget. */
  fresh?: boolean
  childKey: SessionKey
  parentKey: SessionKey
  boundarySeq: Seq
  /** Parent ledger head at admission, independent of the history copied into the child. */
  admissionSeq?: Seq
  creationId: string
  attemptId?: string
  attemptStartedAt?: number
  kind: ChildKind
  rootTaskId: string
  runtimeOwnerSessionKey: SessionKey
  generationDepth: number
  generationLimit: number
  maxFanOut: number
  inputHash: string
  inputText: string
  attendance?: 'attended' | 'unattended' | 'notify' | 'refuse'
  /** Execution directory snapshot at the start of this call (or the explicitly requested operation).
   * May differ from workspaceRoot in a future version; use workspaceRoot for workspace-owned state, policy and config.
   * Session defaults currently equal workspaceRoot; explicit process/child overrides do not change workspace identity.
   */
  cwd: string
  actorId: string
  isolation: 'worktree' | 'shared'
  workspaceId: string
  treeCapMicro: bigint
  childCapMicro: bigint | null
  writerRunId: string
}

export type BeginChildAttemptInput = Readonly<{
  childKey: SessionKey
  creationId: string
  previousAttemptId: string
  nextAttemptId: string
  expectedRevision: number
  startedAt: number
}>

export type ChildCreationCasInput = Readonly<{
  childKey: SessionKey
  creationId: string
  attemptId: string
  expectedRevision: number
}>

export type DeferCreatingChildInput = ChildCreationCasInput & Readonly<{ deferredAt: number }>

export type CancelCreatingChildInput = ChildCreationCasInput &
  Readonly<{
    reason: CancelledChildFact['reason']
    cancelledAt: number
  }>

export type CreateDelegatedChildResult =
  | { status: 'created'; record: ChildTaskRecord }
  | { status: 'existing'; record: ChildTaskRecord }
  | { status: 'conflict'; record: ChildTaskRecord }
  | {
      status: 'refused'
      reason: 'generation' | 'fan_out' | 'budget' | 'format' | 'mode'
      message: string
      fanOut?: { limit: number; active: number; activeChildKeys: string[] }
    }

export type ReserveRequest = {
  owner?: ReservationOwner
  rootTaskId: string
  /** Includes the tree root and the enclosing scopes of each charge, once each. */
  scopeIds: string[]
  qMicro: bigint
  effectId: string
  requestHash: string
  writerGeneration: number
}

export type ReserveResult =
  | { ok: true; permitId: string; status: ReservationRecord['status']; existing: boolean }
  | { ok: false; reason: 'cap' | 'unknown_bound' | 'invalid'; message: string }

export type SettleRequest = {
  permitId: string
  /** Required by explicit reservations; absent only for legacy callers during migration. */
  writerGeneration?: number
  originSessionKey: SessionKey
  originCostSeq: Seq
  actualMicro: bigint | null
  complete: boolean
  creditSource: 'gateway' | 'estimated' | 'unknown'
}

export type ReleaseRequest = { permitId: string; writerGeneration: number }

export type CostOriginBinding = {
  permitId: string
  effectId: string
  requestHash: string
  writerGeneration: number
  actualMicro: bigint | null
  scopeIds: string[]
}

export type TreeUsage = {
  settledMicro: bigint
  heldMicro: bigint
  capMicro: bigint
  unknownHeld: boolean
}

export type ChildEventKind =
  | 'status'
  | 'heartbeat'
  | 'text'
  | 'artifact'
  | 'approval_requested'
  | 'approval_resolved'
  | 'lifecycle'
  | 'error'

export type ChildEventEnvelope = Readonly<{
  eventId: string
  childKey: SessionKey
  seq: number
  ts: number
  kind: ChildEventKind
  state?: ChildExecutionState
  status?: import('./child-agent.js').ChildAgentStatus
  leaseUntil?: number
  payload?: Readonly<Record<string, import('@agnes/protocol').JsonValue>>
}>

export type AppendChildEventInput = Omit<ChildEventEnvelope, 'seq'> & Readonly<{ seq?: number }>

export type AppendChildEventResult = Readonly<{
  accepted: boolean
  duplicate?: boolean
  outOfOrder?: boolean
  terminalLocked?: boolean
  envelope: ChildEventEnvelope
}>

export type ChildEventReplayResult = Readonly<{
  events: readonly ChildEventEnvelope[]
  highWaterSeq: number
  droppedOutOfOrder: number
}>

export type ChildLeaseRecord = Readonly<{
  childKey: SessionKey
  parentKey?: SessionKey
  ownerRunId: string
  lastHeartbeatAt: number
  leaseUntil: number
  heartbeatSeq: number
  missedCount: number
  disconnectedAt?: number
}>

export type ChildCheckpointRecord = Readonly<{
  childKey: SessionKey
  pausedAt: number
  pausedAtSeq: Seq
  reason: 'user_pause' | 'parent_pause' | 'budget_pause'
  completedEffectIds: readonly string[]
  artifactPaths: readonly string[]
}>

export type NonInterruptibleStopReceipt = Readonly<{
  childKey: SessionKey
  toolUseId: string
  toolName: string
  cancelRequestedAt: number
  toolReturnedAt: number | null
  terminalConfirmedAt: number | null
  disposition: 'drained_clean' | 'timed_out_unknown'
}>

export type SubtaskArtifactRef = Readonly<{
  path: string
  kind: 'file' | 'patch' | 'report' | 'log' | 'other'
  verified: boolean
  sha256?: string
}>

export type SubtaskFactRecord = Readonly<{
  taskId: string
  label: string
  role?: string
  executionState: ChildExecutionState
  status: import('./child-agent.js').ChildAgentStatus
  summaryText: string
  artifacts: readonly SubtaskArtifactRef[]
  blockerReason?: string
  approvalPending?: Readonly<{
    requestId: string
    toolName?: string
    summary: string
  }>
  resumable?: boolean
  requestCount?: number
  nextStep?: string
  creditsUsed?: number
  updatedAt: number
}>

export type RecapFactSnapshot = Readonly<{
  parentKey: SessionKey
  generatedAt: number
  counts: Readonly<{
    total: number
    completed: number
    running: number
    waitingApproval: number
    paused: number
    disconnected: number
    failed: number
    cancelled: number
  }>
  hasIncompleteWork: boolean
  subtasks: readonly SubtaskFactRecord[]
  allowedArtifactPaths: readonly string[]
}>

export function budgetEffectIdError(id: string): RangeError | undefined {
  if (!id.isWellFormed() || /[\uFFFE\uFFFF]/u.test(id))
    return new RangeError(
      'Budget effect IDs and prefixes must be well-formed Unicode excluding U+FFFE and U+FFFF',
    )
}

/** Budget effect IDs and prefixes must be well-formed Unicode excluding U+FFFE and U+FFFF.
 * reserve returns an invalid refusal for these values. Identity lookup, prefix lookup and nextOrdinal
 * reject them with RangeError. This keeps reservation identities portable across storage providers. */
export interface ChildControlStore {
  childControlFormat(): number
  assertWritableFormat(): void
  /**
   * Admits a child against `maxFanOut` for its parent and for its root tree, counting active children.
   * A store may leave out a child in `running`, `waiting_approval`, `recovery_pending` or `cancelling`
   * whose own session and whose `runtimeOwnerSessionKey` session both hold no live writer lease: a
   * live instance renews its lease, an idle one runs under a live owner, so with neither the process
   * that ran it has exited. Counting every active child stays conformant.
   */
  createDelegatedChild(input: CreateDelegatedChildInput): Promise<CreateDelegatedChildResult>
  lookupByKey(childKey: SessionKey): Promise<ChildTaskRecord | null>
  lookupByCreationId(creationId: string): Promise<ChildTaskRecord | null>
  listByParent(parentKey: SessionKey): Promise<ChildTaskRecord[]>
  listByRoot(rootTaskId: string): Promise<ChildTaskRecord[]>
  listCreatingChildAttempts(): Promise<ChildTaskRecord[]>
  beginChildAttempt(input: BeginChildAttemptInput): Promise<ChildTaskRecord | null>
  deferCreatingChild(input: DeferCreatingChildInput): Promise<DeferredChildFact>
  commitCreatingChild(input: ChildCreationCasInput): Promise<boolean>
  /**
   * Cancels the creation attempt and, in the same write, moves a child still in `creating` out of
   * the active set: `failed` for an open that failed, `cancelled` otherwise. It never ran.
   */
  cancelCreatingChild(input: CancelCreatingChildInput): Promise<CancelledChildFact>
  /**
   * Re-entering execution from idle/interrupted requires atomic parent/root admission. Slots are
   * counted as for `createDelegatedChild`.
   */
  casState(
    childKey: SessionKey,
    expectedRevision: number,
    next: ChildTaskRecord['state'],
    admission?: { maxFanOut: number },
  ): Promise<boolean>
  /**
   * Committed children of `parentKey` in `ready`, `running`, `waiting_approval`, `recovery_pending`
   * or `cancelling` whose own session holds no live writer lease: the candidates of
   * `settleLostChild`. Optional, together with it.
   */
  listLostChildren?(parentKey: SessionKey): Promise<ChildTaskRecord[]>
  /**
   * Settles a child that a process which exited left active. When the record still has
   * `expectedRevision`, is committed, is in `ready`, `running`, `waiting_approval`,
   * `recovery_pending` or `cancelling`, and its session holds no live writer lease, it moves to
   * `cancelled` (from `cancelling`) or `failed` in the same write that checked the lease, and that
   * state is returned. Otherwise nothing changes and the result is null. Optional: without it Core
   * leaves such records alone.
   */
  settleLostChild?(childKey: SessionKey, expectedRevision: number): Promise<'failed' | 'cancelled' | null>
  nextOrdinal(parentKey: SessionKey, effectId: string): Promise<number>
  existsSession(key: SessionKey): Promise<boolean>
  ensureRootScope(rootTaskId: string, capMicro: bigint): Promise<BudgetScopeRecord>
  scopeForChild(childKey: SessionKey): Promise<BudgetScopeRecord | null>
  reserve(req: ReserveRequest): Promise<ReserveResult>
  /** Bind a proven unused historical escrow once. A bound or stale permit cannot be reset. */
  bindUnusedTakeover?(permitId: string, writerGeneration: number, owner: ReservationOwner): boolean
  /** Atomically claim the one physical send for a held permit, at the synchronous transport boundary. */
  claimReservationSend?(permitId: string, writerGeneration: number): boolean
  settleOrigin(req: SettleRequest): Promise<void>
  releaseReservation(request: string | ReleaseRequest): Promise<void>
  projectTree(rootTaskId: string): Promise<TreeUsage | null>
  workspace(workspaceId: string): Promise<PlannedWorkspace | null>
  updateWorkspace?(
    workspaceId: string,
    patch: Partial<Pick<PlannedWorkspace, 'phase' | 'path' | 'root' | 'branch'>>,
  ): Promise<void>
  bumpWriterGeneration?(key: SessionKey): Promise<number>
  takeoverReservation?(permitId: string, expectedWriterGeneration: number): Promise<ReservationRecord>
  writerGeneration?(key: SessionKey): Promise<number>
  peekReservation?(permitId: string): Promise<ReservationRecord | null>
  /** Held identities with this literal budget effect ID prefix, including an empty prefix. */
  listHeldReservations?(effectIdPrefix: string): Promise<Pick<ReservationRecord, 'effectId' | 'permitId'>[]>
  lookupReservationByIdentity?(
    rootTaskId: string,
    effectId: string,
    requestHash: string,
  ): Promise<ReservationRecord | null>
  clearWriterLease?(key: SessionKey): Promise<void>
  appendChildEvent?(event: AppendChildEventInput): Promise<AppendChildEventResult>
  scanChildEvents?(
    childKey: SessionKey,
    opts?: { afterSeq?: number; limit?: number },
  ): Promise<ChildEventReplayResult>
  upsertChildLease?(lease: ChildLeaseRecord): Promise<void>
  lookupChildLease?(childKey: SessionKey): Promise<ChildLeaseRecord | null>
  listChildLeasesByParent?(parentKey: SessionKey): Promise<ChildLeaseRecord[]>
}
