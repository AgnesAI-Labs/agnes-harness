import { LEGACY_LOOP } from '@agnes/core-common/loop/registry'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { newOpState, type OpStateObj, opMark, withPhase } from '@agnes/core-common/step/op-state'
import type { PresetView } from '@agnes/core-common/step/preset'
import {
  type Clock,
  CoreError,
  type Event,
  type EventInput,
  type IdMinter,
  type Seq,
} from '@agnes/core-common/types'
import { isPending } from '@agnes/core-effects/effects/approval-answer'
import { EffectRuntime } from '@agnes/core-effects/effects/effect'
import { type ExecuteAttempt, ExecutePermitRegistry } from '@agnes/core-effects/effects/execute-permits'
import { type NestedToolLease, NestedToolScheduler } from '@agnes/core-effects/effects/scheduler'
import type {
  ApprovalAnswer,
  ApprovalRequest,
  Pending,
  Verdict,
  VerifierVerdict,
} from '@agnes/core-effects/effects/seams'
import type { ChildrenFactory, ToolContextDeps } from '@agnes/core-effects/effects/tool-context'
import {
  assertToolDispatchAvailable,
  dispatchTool,
  type HostDispatchObservation,
  type HostToolDispatchPort,
} from '@agnes/core-effects/effects/tool-dispatch'
import { ToolPolicyRegistry, ToolRuntimeRegistry } from '@agnes/core-effects/effects/tool-providers'
import type { SeamRuntime } from '@agnes/core-effects/effects/wrap'
import type { InvariantRegistry } from '@agnes/core-ledger/invariants/registry'
import { scanAll, scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { AppendOptions, SessionLogImpl, Timers } from '@agnes/core-ledger/log/session-log'
import { SCAN_PAGE_MAX, type ScanQuery } from '@agnes/core-ledger/log/storage'
import {
  type ChildTrace,
  type ChildTraceCache,
  embedChildTraces,
} from '@agnes/core-ledger/project/child-trace-cache'
import type { RlafRange } from '@agnes/core-ledger/project/rlaf'
import type { SurfaceCache, SurfaceNode } from '@agnes/core-ledger/project/surface'
import {
  attachChildTraces,
  collectSubagentKeys,
  subagentOwners,
  type TraceOwners,
} from '@agnes/core-ledger/project/trace'
import { turnsForNodes } from '@agnes/core-ledger/project/turns'
import {
  boundedTimelinePage,
  type CoreUIHistoryPage,
  type CoreUIOpeningResult,
  type CoreUIProjectionUpdate,
  type CoreUITimeline,
  projectUI,
  turnCharge,
  type UIOptions,
  type UIProjectionCell,
} from '@agnes/core-ledger/project/ui'
import { fillInlineNodes, fillInlinePage } from '@agnes/core-ledger/project/ui-inline-slots'
import { fillLiveSlots } from '@agnes/core-ledger/project/ui-live-slots'
import { contextTokensAtCut, projectUsage } from '@agnes/core-ledger/project/usage'
import type { Inbox, InboxItem } from '@agnes/core-ledger/reduce/shapes'
import { type EffectTree, effectTree, MAINTENANCE_LANE } from '@agnes/core-ledger/reduce/state'
import { currentOp, type StateTracker } from '@agnes/core-ledger/reduce/tracker'
import type {
  HookPayloadMap,
  HookReturnMap,
  Logger,
  LoopContext,
  LoopDriver,
  LoopEventRegistryPort,
  LoopFactory,
  LoopSelection,
  LoopStepOutcome,
  ToolContext,
  ToolPolicyRegistryPort,
  ToolResult,
  ToolRuntime,
  ToolRuntimeProvider,
  ToolRuntimeRegistryPort,
} from '@agnes/extension-api'
import { ProviderError } from '@agnes/extension-api'
import type {
  Actor,
  ApprovalMode,
  ContentBlock,
  ExecutionDomain,
  InferenceEvent,
  ModelRecord,
  Provider,
  RequestBody,
  RequestMediaHeader,
  SessionStart,
  ThinkingLevel,
  UISpan,
  UITurn,
} from '@agnes/protocol'
import {
  MAX_FRAME_BYTES,
  UI_HISTORY_DEFAULT_LIMIT,
  UI_OPENING_DEFAULT_MAX_NODES,
  UI_PROJECTION_DEFAULT_MAX_BYTES,
  validateAgainst,
} from '@agnes/protocol'
import { SystemInput as SystemInputSchema } from '@agnes/protocol/gen/session-v1'
import { bestEffort, quietly } from '../best-effort.js'
import { forgetIdleChild, idleChildReady } from '../child/idle-retirement.js'
import {
  childLifecycle,
  childLifecycleRevoked,
  persistChildLifecycleStop,
  renewChildLifecycle,
  revokeChildLifecycle,
} from '../child/lifecycle.js'
import { roleAuthority, rolePermissionContext } from '../child/role-authority.js'
import { type ChildRolePort, type RoleDelegation, roleToolSnapshot } from '../child/roles.js'
import { unbindChildFactory } from '../child/sessions.js'
import { runDeferred } from '../execution/turn/deferred.js'
import type { SessionMemoryDeps } from '../execution/turn/memory-approval.js'
import { restoreToolDisclosure } from '../execution/turn/tool-disclosure.js'
import type { CollectedToolResult, ToolGateInput } from '../execution/turn/tool-gate-contract.js'
import { turnWaitEvent } from '../execution/turn-wait.js'
// A type-only import, erased at compile time, so it is not a runtime cycle back to the kernel.
import type { CoreDiagName, SessionOptions } from '../kernel.js'
import { Listeners } from '../listeners.js'
import { LoopChildren } from '../loop/children.js'
import { SessionControls } from '../loop/controls.js'
import { LoopEventRegistry } from '../loop/events.js'
import { drivenOutcome, isAdmissionEnding, publicOutcome, shouldStopLoop } from '../loop/outcome.js'
import { createLoopContext, disposeLoopContext } from '../loop/ports.js'
import { settleSideCalls } from '../loop/side-call-receipts.js'
import { drainMaintenance } from '../maintenance/recovery.js'
import type {
  AuxiliaryVisionAssemblyInput,
  AuxiliaryVisionProductionAdmission,
} from '../orchestrator/auxiliary-vision-assembly.js'
import type { RequestMediaLimits } from '../orchestrator/request-media.js'
import type {
  RequestMediaArtifactReader,
  RequestMediaSurfaceLimits,
} from '../orchestrator/request-media-surface.js'
import { type RefinementDeps, recoverRefinement, refinementAfterTurn } from '../refinement/facade.js'
import type { RefinementTriggerSink } from '../refinement/triggers.js'
import { ResourceRegistry } from '../registry/resources.js'
import { ToolRegistryView } from '../registry/tool-allow.js'
import type { RegistrySnapshot, ToolRegistry, ToolSource } from '../registry/tools.js'
import { commitSessionAttachments, queuedInputSizeFloor } from '../request/attachment-admission.js'
import type { PromptSection } from '../request/contribute.js'
import { mergeContributions } from '../request/contribute.js'
import type { ContractRef, DeriveOutput, RequestHeaderData } from '../request/derive.js'
import { sanitize, UNTRUSTED_RULE_SECTION } from '../request/derive.js'
import { createEnvelopeCache, type EnvelopeCache } from '../request/envelope-cache.js'
import { type EnvelopeEpochs, nonceFor, recordHeader } from '../request/envelope-epochs.js'
import type { RequestBody as MintedRequestBody } from '../request/mint.js'
import { composeSystemPrompt, type PinnedSystemPrompt } from '../request/system-prompt.js'
import { validateQueuedImages } from '../request/user-message-images.js'
import type {
  CurrentRuntimeLookup,
  RuntimePromptPreload,
  RuntimePromptPreloader,
} from '../runtime/current.js'
import type { HumanAnswerCommand, HumanAnswerContext } from './approval-callback.js'
import { restoreSessionGrants } from './approval-grants.js'
import { runCompaction } from './compaction.js'
import {
  type AbortResult,
  abortSession,
  cancelSessionRuntimes,
  collectCloseFailures,
  drainClosingWork,
  finishAborted,
  finishStoppedAdmission,
} from './control.js'
import { askApprovalAnswer } from './decision-delivery.js'
import { DecisionCommands, type DecisionSource } from './decisions.js'
import { claimedInputEvents, claimedTurnState } from './delivery-marker.js'
import { assertCurrentDomainDecisions } from './domain-decision.js'
import { sysEvent } from './events.js'
import { appendExtensionEvent, prepareExtensionEvent } from './ext-events.js'
import { compactionSettingsFor, contextWindowFor } from './gate.js'
import { createChildTraceCache, exportVerifiedRlaf } from './history.js'
import { claimFrom, type EnqueueMsg, inboxEvent, inputTainted, TRIGGER } from './inbox.js'
import { discloseTools, resolveModel, runInference } from './inference.js'
import { LoopScope, stepWithinLoopDeadline } from './loop-deadline.js'
import { resolvedModelInput, supportsComputerUse, toolNamesForModel, toolsForModel } from './model-tools.js'
import type { OperationCommon } from './operation-common.js'
import { operationDecisionPort } from './operation-decisions.js'
import { continueParked } from './parked.js'
import { type PreviewDelta, PreviewHub, type PreviewSnapshot } from './preview.js'
import { type CoreOpName, invokeTool, runCoreReplacement, setModel, setPreset } from './reentry.js'
import { type ResumeMode, type ResumeReport, resumeSession } from './resume.js'
import { assertRetiredReviewSettled } from './retired-review.js'
import {
  abandonTurn,
  FailureReceipts,
  type InferenceFailureSettlement,
  type RunError,
  type RunFailureSink,
  stepFailure,
} from './run-failure.js'
import {
  permissionOperator,
  SessionPermissionAuthority,
  setSessionYolo,
} from './session-permission-authority.js'
import { invalidatePermissionProjection } from './session-permission-projection.js'
import {
  applyTurnCaps,
  inboxOverrideEvents,
  inboxTurnCaps,
  rehydrateTurnCaps,
  turnOverrideEvents,
  validateTurnOverrides,
} from './step-cap.js'
import * as turnClock from './time-limit.js'
import { sessionToolCatalog } from './tool-catalog.js'
import { filteredTools, NO_TOOL_FILTER, type SessionToolFilter, setToolFilter } from './tool-filter.js'
import { effectiveToolPolicy, sessionFloor } from './tool-policy.js'
import { runToolsPhase } from './tools.js'
import { executionSource, linkedTurnStart } from './trace-sources.js'
import { inboxBudget, rehydratedBudget } from './turn-budget.js'
import { notifyCommittedTurnHook, notifyLoopTurnEnd } from './turn-observers.js'
import {
  attend,
  attendRecovered,
  refusesUnanswered,
  rehydratedCallState,
  turnRefusesApproval,
} from './turn-restore.js'

/**
 * One phase edge of a chain committed as a single append. `nextSeq` is the seq this step's first row
 * will be committed at, or the next step's first row when this step has none.
 */
export type ChainStep = {
  events: EventInput[]
  next: (cur: OpStateObj | null, nextSeq: Seq) => OpStateObj | null
}

export type OperationEffectResult = { effects?: EventInput[]; note?: string }

/** An ordinary additive operation; failures are diagnosed and the remaining slot stays runnable. */
export type SlotOperation = OperationCommon & {
  slot: 'core' | 'after-core' | 'before-inference'
}

export type InboxReplacementInput = { inbox: Inbox | undefined; target: 'next-step' }
export type InboxReplacementOutput = { action: 'none' } | { action: 'claim'; itemId: string }
export type BudgetReplacementInput = {
  nextStep: number
  /** null means no cumulative step ceiling; credit checks still apply. */
  maxSteps: number | null
  creditsUsed: number
  creditsCap: number | null
}
export type BudgetReplacementOutput =
  | { action: 'allow' }
  | {
      action: 'end'
      reason: Extract<TurnEndReason, 'budget' | 'max_steps' | 'blocked'>
      error?: { code: string; message: string }
      effects?: EventInput[]
    }
  | { action: 'delegated'; outcome: 'ok' | { reason: TurnEndReason } }
export type InferenceReplacementInput = {
  request: RequestBody
  options: { signal: AbortSignal; toolNames: string[] }
}
export type ApprovalReplacementInput = { request: ApprovalRequest; signal: AbortSignal }
export type ToolExecutionReplacementInput = { name: string; args: unknown; context: ToolContext }
export type StopGateReplacementInput = { turn: number; step: number; proposedReason: 'completed' }
export type StopGateReplacementOutput =
  | { action: 'continue'; note: string; effects?: EventInput[] }
  | {
      action: 'end'
      reason: Extract<TurnEndReason, 'completed' | 'blocked'>
      error?: { code: string; message: string }
      effects?: EventInput[]
    }
  | { action: 'delegated'; outcome: StepOutcome }

export type CoreReplacementInputMap = {
  Inbox: InboxReplacementInput
  Budget: BudgetReplacementInput
  Inference: InferenceReplacementInput
  Approval: ApprovalReplacementInput
  ToolExecution: ToolExecutionReplacementInput
  StopGate: StopGateReplacementInput
}
export type CoreReplacementOutputMap = {
  Inbox: InboxReplacementOutput
  Budget: BudgetReplacementOutput
  Inference: AsyncIterable<InferenceEvent>
  Approval: Verdict | ApprovalAnswer | Pending
  ToolExecution: ToolResult
  StopGate: StopGateReplacementOutput
}
export type ReplacementContext<K extends CoreOpName> = OpContext & {
  readonly segment: K
  readonly input: CoreReplacementInputMap[K]
  /** Runs the built-in segment once. A replacer must return this exact result if it delegates. */
  readonly next: () => Promise<CoreReplacementOutputMap[K]>
}
export type ReplacementOperation<K extends CoreOpName = CoreOpName> = OperationCommon & {
  slot: { replace: K }
  /** Typed replacement entry point; core never mistakes its result for additive `effects`. */
  replace(ctx: ReplacementContext<K>): Promise<CoreReplacementOutputMap[K]>
}

/**
 * A unit of work contributed by the assembly. Replacement operations use a closed, name-indexed
 * input/output contract; ordinary operations retain their existing additive contract unchanged.
 */
export type Operation = SlotOperation | { [K in CoreOpName]: ReplacementOperation<K> }[CoreOpName]
export type OpContext = {
  /** Present on admitted operations; candidate reviews use the public decision contract. */
  decisions?: import('@agnes/extension-api').DecisionReviewPort
  session: SessionImpl
  preset: PresetView
  state: OpStateObj | null
  /** Present for after-core operations, after the verifier has produced this turn's real result. */
  verifier?: VerifierVerdict
  snapshot: RegistrySnapshot
  signal: AbortSignal
  /**
   * The tool names core discloses on this request: the registry snapshot narrowed by the preset's
   * disclosure policy. It is the offer the model is about to be shown, which is not the same set as
   * `snapshot` — a deferred tool is registered and not offered — so an operation describing the
   * model's situation reads this rather than re-deriving it and getting a different answer.
   */
  disclosed: readonly string[]
  /** The slot, route and model id this request resolves to, before it is sent. */
  model: { slot: string; route: string; model: string }
}

/**
 * The in-process hook surface the step machine calls. It is a port, not a seam: the engine behind
 * it is assembled above core, and a session with no extensions runs against `noopHooks`.
 */
export type HookPort = {
  hasToolCall?(): boolean
  /** Resources already authorized by this session's discovery lifecycle. */
  resources?(): ReadonlyArray<import('@agnes/extension-api').ResourceEntry>
  sessionStart?(p: { reason: 'new' | 'resume'; preset: string; cwd: string }): Promise<void>
  shutdown?(): Promise<void>
  /** Passive notification after the terminal transaction; observers cannot change its outcome. */
  turnEnd?(payload: HookPayloadMap['turn_end']): Promise<void>
  resetTurn?(): void
  toolCall(
    p: ToolGateInput,
    onDenied?: (source: string) => void,
    signal?: AbortSignal,
  ): Promise<{ allow: true } | { allow: false; reason: string }>
  turnStopping(p: {
    turn: number
    step: number
    proposedReason: string
    verifier?: VerifierVerdict
  }): Promise<{ action: 'stop' } | { action: 'continue'; note: string }>
  context(
    sections: PromptSection[],
  ): Promise<{ sections: PromptSection[]; additionalContext: string; untrustedContext: string }>
  refreshContext?(
    sections: PromptSection[],
  ): Promise<{ sections: PromptSection[]; additionalContext: string; untrustedContext: string }>
  beforeRequest(out: DeriveOutput, slot: string, attempt: number): Promise<DeriveOutput>
  requestPatch?(payload: HookPayloadMap['before_request']): Promise<HookReturnMap['before_request']>
  beforeStep(p: {
    turn: number
    step: number
    depth: number
  }): Promise<{ block?: boolean; park?: boolean; reason?: string }>
  toolResult?(p: HookPayloadMap['tool_result'], signal?: AbortSignal): Promise<CollectedToolResult>
  /** `rewrittenBy` names the hook sources whose summary or context the answer carries. */
  approvalRequest?(
    p: HookPayloadMap['approval_request'],
  ): Promise<HookReturnMap['approval_request'] & { rewrittenBy?: readonly string[] }>
  requestError?(p: HookPayloadMap['request_error']): Promise<void>
  formatDeviation?(p: HookPayloadMap['format_deviation']): Promise<void>
  beforeCompact?(p: HookPayloadMap['before_compact']): Promise<BeforeCompactHookSelection>
  compact?(p: HookPayloadMap['compact']): Promise<void>
  subagentStart?(p: HookPayloadMap['subagent_start']): Promise<void>
  subagentEnd?(p: HookPayloadMap['subagent_end']): Promise<void>
}
export type BeforeCompactHookSelection =
  | Readonly<{ kind: 'unhandled' }>
  | Readonly<{ kind: 'handled'; plan: HookReturnMap['before_compact'] }>
export const noopHooks: HookPort = {
  toolCall: async () => ({ allow: true }),
  turnStopping: async () => ({ action: 'stop' }),
  context: async (s) => ({ sections: s, additionalContext: '', untrustedContext: '' }),
  beforeRequest: async (o) => o,
  beforeStep: async () => ({}),
}

export type CompactionPort = {
  /** Absent is treated as false so older policy-only adapters cannot accidentally disclose a stub. */
  readonly runnable?: boolean
  /** Whether threshold compaction is held back this turn because the summary route failed outright. */
  suspended?(turn: number): boolean
  shouldCompact(p: {
    contextTokens: number
    contextWindow: number
    reserveTokens: number
    /**
     * The most recent inference's cache-read and input token counts, when known. Absent rather
     * than zeroed when there is nothing to report yet, so an implementation can tell "no signal"
     * from "a real zero-hit request" instead of reading both as equally cold.
     */
    cache?: { cacheRead: number; input: number }
  }): boolean
  onOverflow(): 'compaction' | 'failure'
}
export const noCompaction: CompactionPort = {
  runnable: false,
  shouldCompact: () => false,
  onOverflow: () => 'failure',
}

/** Internal ledger-operation result; public drivers use LoopStepOutcome. */
export type StepOutcome = { phase: string; reason?: TurnEndReason }
export type TurnEndReason =
  | 'completed'
  | 'aborted'
  | 'error'
  | 'parked'
  | 'blocked'
  | 'budget'
  | 'max_steps'
  | 'interrupted'
export type TurnOutcome = { reason: TurnEndReason; lastSeq: Seq; error?: RunError }

export interface SessionDeps
  extends Pick<SessionOptions, 'outwardCommandRules' | 'scopedPermission'>,
    SessionMemoryDeps {
  roleDelegation?: RoleDelegation
  childRoles?: ChildRolePort
  commandPathScope?: import('../command-table/floor.js').CommandPathScope
  systemPrompt?: PinnedSystemPrompt
  bindLoopChildren?: (
    parent: import('@agnes/extension-api').ChildAgentParentScope,
  ) => import('@agnes/extension-api').ChildAgentSessionService
  loopChildToolFilter?: import('@agnes/extension-api').ChildAgentToolFilter
  loopChildren?: import('@agnes/extension-api').ChildAgentSessionService
  toolRuntimes?: ToolRuntimeRegistryPort
  toolPolicies?: ToolPolicyRegistryPort
  loopEvents?: LoopEventRegistryPort
  log: SessionLogImpl
  tracker: StateTracker
  surface: SurfaceCache
  ui: UIProjectionCell
  /** Fresh registry runner for inline tool cards. Explicit dynamic fills override it. */
  slotFills?: () => import('@agnes/core-ledger/project/ui').SlotFillRunner
  lane: string
  runtime: SeamRuntime
  provider: Provider
  loopFactory: LoopFactory
  loopSourcePackage?: string | undefined
  loopResume?: boolean
  withModelSnapshot?: <T>(operation: () => Promise<T>) => Promise<T>
  /**
   * Trusted host boundary for a conservative total-input-token bound when a wire request contains
   * images and the provider cannot count it. Implementations must account for the complete wire,
   * including every user-inline image, and return null unless any persisted media manifest can be
   * aligned exactly with those bytes. Core intentionally supplies no guessed image formula.
   */
  imageInputTokenFallback?: (input: {
    wire: RequestBody
    media?: RequestMediaHeader
    imageCount: number
    signal: AbortSignal
  }) => Promise<{ tokens: number; imageCount: number } | null> | { tokens: number; imageCount: number } | null
  /** Trusted Core media composition. Omission preserves the legacy text-placeholder path. */
  requestMedia?: Readonly<{
    readArtifact: RequestMediaArtifactReader
    surfaceLimits: RequestMediaSurfaceLimits
    mediaLimits: RequestMediaLimits
    auxiliaryVision?: Readonly<{
      productionAdmission?: AuxiliaryVisionProductionAdmission
      timeoutMs: AuxiliaryVisionAssemblyInput['timeoutMs']
      imageLimits: AuxiliaryVisionAssemblyInput['imageLimits']
      maxOutputTokens: number
      transformImage?: AuxiliaryVisionAssemblyInput['transformImage']
    }>
  }>
  registry: ToolRegistry
  /** Legacy fixed resource table used when Host does not supply a current-generation lookup. */
  resources?: ResourceRegistry
  /** Host-owned current generation lookup. Omission preserves the fixed-registry behavior. */
  currentRuntime?: CurrentRuntimeLookup
  sessionOverlay?: import('../runtime/overlay.js').SessionOverlayPort
  operations: Operation[]
  preset: PresetView
  contract: ContractRef
  contractForModel?: (target: { route: string; model: string }) => ContractRef
  children: ChildrenFactory
  /** Safe authority data; raw workspace runtime capabilities are consumed before Session publish. */
  workspaceIdentity?: import('@agnes/core-effects/workspace/runtime').WorkspaceSessionIdentity
  /** Sole invocation lease owner for workspace-bound effects. */
  workspaceInvocation?: import('@agnes/core-effects/workspace/runtime').WorkspaceInvocationPort
  /** Host publication admission used before every workspace invocation acquire. */
  workspacePublication?: import('@agnes/core-effects/workspace/runtime').WorkspacePublicationDispatch
  /** The sole workspace close delegate retained by this session. */
  workspaceLease?: import('@agnes/core-effects/workspace/runtime').SessionWorkspaceLifecycle
  /** Host-owned reservation port inherited by default child factories. */
  childWorkspaceRuntime?: import('@agnes/core-effects/workspace/runtime').ChildWorkspaceRuntimePort
  ids: IdMinter
  clock: Clock
  actor: Actor
  resolvedProfileHash: string | null
  resolvedPresetHash?: string
  policyDigest?: string | null
  /** Carried into a new session/start only; a reopened ledger keeps the one it has. */
  imported?: SessionStart['imported']
  delegation?: SessionStart['delegation']
  cwd: string
  /** Extra directories this session's workspace binding admits (paths only); omitted when none. */
  extraDirectories?: readonly string[]
  netFetch: ToolContextDeps['netFetch']
  publicFetch?: ToolContextDeps['publicFetch']
  /** Trusted resolved profile value. Omission preserves the safe manual default. */
  toolPolicySettings?: (
    basePolicy: string,
    signal: AbortSignal,
  ) => Promise<import('@agnes/extension-api').ToolPolicySelection>
  approvalMode?: ApprovalMode
  /** Host-private attestation boundary for host-computer-use dispatches. */
  hostToolDispatch?: HostToolDispatchPort
  logger: Logger
  onRunFailure?: RunFailureSink
  timers?: Timers
  /** How long one `loopDriver.step` may stay silent, with no progress and no platform-owned wait in flight, before the turn ends as an error. Defaults to 30 minutes, and is never below the model timeout. */
  loopStepTimeoutMs?: number
  /** How long `close()` waits for work in flight to come to rest after cancelling it. Defaults to 30 seconds. */
  closeDrainMs?: number
  hooks?: HookPort
  compaction?: CompactionPort
  /** Host-private request contribution; never exposed through extension hook payloads. */
  runtimePromptPreloader?: RuntimePromptPreloader
  /** Whether refinement experience is delivered to the next request; omitted means off. */
  refinementEnabled?: () => boolean
  /** Takes automatic refinement candidates (compaction, repeated failure); omitted means none. */
  refinementTriggers?: RefinementTriggerSink
  /** Runs refinement plans and applies them between turns; omitted means refinement is unavailable. */
  refinement?: RefinementDeps
  agnesVersion?: string
  /** Host-resolved session owner, asked per tool call; undefined when unknown (never empty). */
  sessionPrincipal?: (sessionKey: string) => string | undefined
  /**
   * Shared across every session the owning Kernel assembles; `@agnes/core`'s own checks are always
   * registered against it (see `Kernel`'s constructor). Not read anywhere in this file yet: wiring
   * the step machine itself to run invariant checks is later work, not part of what this task builds.
   */
  invariants?: InvariantRegistry
  /**
   * The Operation, if any, standing in for each of core's own named step-machine segments
   * (`CORE_OPS`). Populated once by `Kernel.session()` via `replacementFor`; each owning boundary in
   * gate/inference/tools dispatches its typed input/output through this table. Keeping the map on the
   * session makes replacement ownership immutable for the life of a writer lease.
   */
  segments?: Partial<{ [K in CoreOpName]: ReplacementOperation<K> | undefined }>
  /** Shared Kernel coordination port for safe reconciliation boundaries. */
  quiet?: QuietGate
  /** Root-session coordination identity; descendants inherit their parent's group. */
  quietGroup?: string
}

export type QuietGate = {
  enter(groupKey: string): Promise<void> | void
  leave(groupKey: string): void
  yieldPoint(kind: 'step' | 'turn', groupKey: string): Promise<void>
}

/** What one turn holds in memory. It is lost on a kill; everything durable is on the ledger. */
export type TurnMemory = {
  budgetAdmission?: { step: number; cap: number | null; creditsUsed: number }
  snapshot: RegistrySnapshot
  /** Context-hook output is frozen for identical assembly inputs within this turn. */
  prefix?: { key: string; sections: PromptSection[]; additionalContext: string; untrustedContext: string }
  /** A null result means this turn already tried the Host-owned Skill preloader. */
  preload?: RuntimePromptPreload | null
  nonce: string
  /** Prefix of the most recent primary request after all request hooks have run. */
  lastPrefix?: Pick<MintedRequestBody, 'sections' | 'tools' | 'model' | 'samplingParams'> & {
    memoryRevision?: string
  }
  lastHeader: RequestHeaderData | null
  lastHeaderSeq: Seq | null
  ordinal: number
  ledgerFailed: boolean
  compactionRequested: string | null | false
  hardBudgetCap?: number
  budgetCap?: number
  maxStepsCap?: number
  /** Extension rows counted toward this turn's quota so far, through `countedTo`. */
  extEvents?: { triggerSeq: Seq; countedTo: Seq; count: number }
}

const DEFAULT_TIMERS: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as number),
}

const encoder = new TextEncoder()

/**
 * Web turns with child trees embedded under the per-turn budget, each built at most once: paging
 * measures a turn by its embedded form, and the page returns that same copy.
 */
function webTurns(owners: TraceOwners, traces: ReadonlyMap<string, ChildTrace | undefined>) {
  const built = new Map<string, { turn: UITurn; bytes: number }>()
  const build = (turn: UITurn) => {
    let entry = built.get(turn.id)
    if (!entry) {
      const copy = structuredClone(turn)
      embedChildTraces(copy, owners, traces)
      entry = { turn: copy, bytes: encoder.encode(JSON.stringify(copy)).byteLength }
      built.set(turn.id, entry)
    }
    return entry
  }
  return {
    bytes: (turn: UITurn) => build(turn).bytes,
    take: (turn: UITurn) => build(turn).turn,
  }
}

export class SessionImpl {
  /** Identity comes from the Host binding; standalone Core uses its fixed session root. */
  readonly workspaceRoot: string

  readonly decisions: DecisionCommands
  readonly d: SessionDeps
  readonly loop: LoopSelection
  loopEdge = 0
  readonly controls = new SessionControls(this)
  private loopDriver!: LoopDriver
  private loopContext?: LoopContext
  private loopChildren?: LoopChildren
  private fallbackHooks: HookPort
  private readonly fallbackResources: ResourceRegistry
  compaction: CompactionPort
  preset: PresetView
  get yolo(): boolean {
    // A declaring role follows the parent's full access for tool gates only; its sandbox and process
    // ceilings stay those of a role, so it never reads as a full-access session.
    return !this.closing && !this.roleAuthority && this.permissionContext.policy === 'full-access'
  }
  turn: TurnMemory | null = null
  // run/step/resume calls in progress, and the resume they wait behind. `turn` and `op()` cannot say
  // this: both are set while a crashed turn waits to be continued, with nothing running.
  private activeOps = 0
  /** Live activity only; a recoverable persisted turn does not count as running. */
  get isRunning(): boolean {
    return this.activeOps > 0
  }
  private readonly activeWork = new Set<Promise<unknown>>()
  private retirementClaimed = false
  /** Reserves idle admission until its terminal CAS commits or loses; invoked under the writer gate. */
  claimIdleRetirement(): (() => void) | undefined {
    if (!idleChildReady(this, this.activeWork.size > 0)) return
    this.retirementClaimed = true
    return () => {
      this.retirementClaimed = false
    }
  }
  private readonly effectReceipts = new FailureReceipts()
  loopScope = new LoopScope()
  private resuming: Promise<unknown> | undefined
  private running: Promise<TurnOutcome> | undefined
  // The error the last turn/end row carried, for run() to hand back with its outcome. Phases report
  // only a reason; the row is the one place the failure is written, so this repeats it verbatim.
  committedTurnReason: TurnEndReason | undefined
  private turnEndError: { code: string; message: string } | undefined
  readonly effects: EffectRuntime
  private readonly executePermits = new ExecutePermitRegistry()
  private readonly executePermitOwner = Object.freeze({})
  private readonly nestedToolScheduler = new NestedToolScheduler()
  private childTraceCache: ChildTraceCache | undefined
  private projectionTail: Promise<void> = Promise.resolve()
  /**
   * The grants an approver gave for the whole session rather than for one call. It lives on the
   * session, not on the turn: a grant rebuilt by `freshTurn` is an allowed-turn grant wearing an
   * allowed-session name, and every later turn would ask the human the same question again.
   * A fresh instance rebuilds validated session grants from approval and call records before use.
   */
  readonly sessionAllows = new Set<string>()
  /** Scopes (`shell:prefix:[…]`) of the command-prefix grants among `sessionAllows`. */
  readonly sessionPrefixScopes = new Set<string>()
  readonly preview = new PreviewHub()
  /** Wrapping memo is optional; the durable header epochs determine historical envelope ids. */
  readonly envelopeCache: EnvelopeCache = createEnvelopeCache()
  readonly envelopeEpochs: EnvelopeEpochs = []
  private envelopeEpochsReady: Promise<void> | undefined
  async ensureEnvelopeEpochs(): Promise<void> {
    if (!this.envelopeEpochsReady) {
      this.envelopeEpochsReady = (async () => {
        if (this.lastSeq < 1) return
        for await (const page of scanPages((query) => this.d.log.scan(query), {
          fromSeq: 1,
          toSeq: this.lastSeq,
          type: 'request/header',
          lane: this.lane,
        })) {
          for (const row of page) {
            const nonce = (row.data as { envelopeNonce?: unknown }).envelopeNonce
            if (typeof nonce !== 'string')
              throw new CoreError('E_RELATION', 'request header lacks envelope nonce')
            recordHeader(this.envelopeEpochs, row.seq, nonce)
          }
        }
      })()
    }
    await this.envelopeEpochsReady
  }
  envelopeNonceFor(nodeSeq: number): string | undefined {
    return nonceFor(this.envelopeEpochs, nodeSeq)
  }
  recordEnvelopeHeader(headerSeq: number, nonce: string): void {
    recordHeader(this.envelopeEpochs, headerSeq, nonce)
  }
  private grantsRestored = false
  private async restoreGrants(): Promise<void> {
    if (this.grantsRestored) return
    await restoreSessionGrants(this)
    this.grantsRestored = true
  }
  private lock: Promise<void> = Promise.resolve()
  /**
   * The cancellation scope of the work in flight, which is the scope of one `run()`. `run()`
   * replaces it, because "stop this turn" and "this session is over" are different statements and
   * only the second is permanent: one controller serving both is aborted by a single Ctrl-C and
   * then reports `aborted` to every phase of every later run, so the session goes on accepting
   * prompts it can never answer. Replacing it loses no cancellation — `abort()` records the request
   * on the counter before it pulls the signal, and `step()` ends a turn marked cancelled whichever
   * controller is current.
   */
  // A Stop received after run admission survives replacement of the old controller.
  private abortRevision = 0
  ac = new AbortController()
  /** `close()` is final, so a closed session must not be handed a fresh signal by the next `run()`. */
  private closing = false

  get closingOrClosed(): boolean {
    return this.closing || this.retirementClaimed
  }

  private readonly authorization: SessionPermissionAuthority
  get permissionContext(): import('@agnes/protocol').PermissionContext {
    const context = this.authorization.context(this.key, this.preset.permission ?? '')
    return this.roleAuthority && !this.closing ? rolePermissionContext(this.roleAuthority, context) : context
  }
  onPermissionChange(listener: () => void): () => void {
    return this.authorization.subscribe(listener)
  }
  onBeforePermissionChange(listener: () => Promise<void>): () => void {
    return this.authorization.beforeChange(listener)
  }
  preparePermissionRevocation(): Promise<void> {
    return this.authorization.prepare()
  }
  revokeAutomaticPermissions(): Promise<void> {
    const revocation = this.preparePermissionRevocation()
    this.authorization.revoke()
    return revocation
  }

  /** The live parent permission is bound to; `false` until the first binding, which happens at open. */
  private permissionParent: SessionImpl | undefined | false = false

  /** The first binding happens before readers attach; only a later rebind needs a projection notice. */
  inheritAutomaticPermissions(parent: SessionImpl | undefined): Promise<void> {
    const revocation = this.preparePermissionRevocation()
    const rebound = this.permissionParent !== false && this.permissionParent !== parent
    this.permissionParent = parent
    this.authorization.inherit(
      parent ? () => parent.permissionContext : undefined,
      parent
        ? (listener) =>
            parent.onPermissionChange(() => {
              listener()
              invalidatePermissionProjection(this)
            })
        : undefined,
      parent ? (listener) => parent.onBeforePermissionChange(listener) : undefined,
    )
    if (rebound) invalidatePermissionProjection(this)
    return revocation
  }

  constructor(deps: SessionDeps) {
    const ceiling = deps.scopedPermission ? deps.preset.permission : undefined
    const authorization = new SessionPermissionAuthority(deps.actor, ceiling)
    this.authorization = authorization
    deps = {
      ...deps,
      get actor() {
        return authorization.actor
      },
    }
    this.d = deps
    const session = this
    this.decisions = new DecisionCommands({
      key: deps.log.key,
      // Re-evaluate the active trigger after input claims and crash recovery.
      unattendedRefuse: () => turnRefusesApproval(session.turn),
      get lane() {
        return session.lane
      },
      get lastSeq() {
        return session.lastSeq
      },
      get closed() {
        return session.closingOrClosed || deps.log.isClosed
      },
      get cancelled() {
        return session.op()?.control.status === 'cancel_requested' || childLifecycleRevoked(session)
      },
      get actor() {
        return session.authorization.actor
      },
      get permissionContext() {
        return session.permissionContext
      },
      get delegatedToolApprovals() {
        return session.roleAuthority?.humanApprovals !== false
      },
      get refuseApprovals() {
        return session.d.roleDelegation !== undefined
      },
      get refuseUnanswered() {
        return refusesUnanswered(session)
      },
      get delegatedFullAccess() {
        return session.d.roleDelegation?.delegatedFullAccess === true
      },
      get ttlMs() {
        return session.preset.approval.pendingTtlMs
      },
      ...(deps.timers ? { timers: deps.timers } : {}),
      log: deps.log,
      beforeAttestation: () => deps.log.fullVerified(),
      historyVerified: () => deps.log.historyVerified,
      readDecisions: () => session.state.registers.decisionStates,
      clock: () => deps.clock(),
      id: () => deps.ids.ulid(),
      transact: (work) => session.locked(work),
      event: (value) => session.ev('decision/state', value, { register: 'decision/state' }),
    })
    this.workspaceRoot = deps.workspaceIdentity?.canonicalRoot ?? deps.cwd
    this.loopEvents = deps.loopEvents ?? new LoopEventRegistry()
    this.toolRuntimes = deps.toolRuntimes ?? new ToolRuntimeRegistry()
    this.toolPolicies = deps.toolPolicies ?? new ToolPolicyRegistry()
    this.loop = Object.freeze({
      id: deps.loopFactory.id,
      version: deps.loopFactory.version,
    })
    this.fallbackHooks = deps.hooks ?? noopHooks
    this.fallbackResources = deps.resources ?? new ResourceRegistry()
    this.compaction = deps.compaction ?? noCompaction
    this.preset = structuredClone(deps.preset)
    this.effects = new EffectRuntime({
      ev: (type, data) => this.ev(type, data),
      clock: deps.clock,
      effectId: () => deps.ids.effectId(),
    })
  }

  loopDecisionSource(): DecisionSource {
    const scope = this.loopScope
    return this.decisions.bindSource({
      owner: this.loop.id,
      sourcePackage: this.d.loopSourcePackage ?? this.loop.id,
      packageVersion: this.loop.version,
      operationId: `loop:${this.loop.id}`,
      alive: () => {
        scope.assertAlive()
        if (this.closingOrClosed) throw new CoreError('E_CLOSED', 'Session closed')
      },
    })
  }

  /** Resolve the published hook port at the call boundary; assignment only updates legacy fallback. */
  get hooks(): HookPort {
    return this.d.currentRuntime?.current(this.key)?.hooks ?? this.fallbackHooks
  }

  set hooks(hooks: HookPort) {
    this.fallbackHooks = hooks
  }

  get roleAuthority() {
    return this.d.roleDelegation ? roleAuthority(this.d.roleDelegation) : undefined
  }

  /** Current tool registry used only when taking a new lookup/snapshot. */
  currentTools(): ToolRegistry {
    const tools = this.d.currentRuntime?.current(this.key)?.tools ?? this.d.registry
    const allow = this.roleAuthority?.tools.ids ?? this.preset.tools.allow
    let view = tools
    if (allow !== undefined) {
      // One view per registry and list, so repeated lookups in a turn share it.
      if (this.allowedTools?.source !== tools || this.allowedTools.allow !== allow)
        this.allowedTools = { source: tools, allow, view: new ToolRegistryView(tools, allow, allow) }
      view = this.allowedTools.view
    }
    if (this.toolFilter === NO_TOOL_FILTER) return view
    // The session filter sits on top of preset and profile, so it can only take tools away.
    if (this.filteredView?.source !== view || this.filteredView.filter !== this.toolFilter)
      this.filteredView = {
        source: view,
        filter: this.toolFilter,
        view: filteredTools(view, () => this.toolFilter),
      }
    return this.filteredView.view
  }
  private allowedTools?: { source: ToolRegistry; allow: readonly string[]; view: ToolRegistry }
  private filteredView?: { source: ToolRegistry; filter: SessionToolFilter; view: ToolRegistry }
  /** Narrowed only by `setToolFilter`, and rebuilt from the ledger on open. Never widened. */
  toolFilter: SessionToolFilter = NO_TOOL_FILTER
  setToolFilter(request: unknown): Promise<{ seq: Seq; filter: SessionToolFilter }> {
    return this.listeners.settings.after(setToolFilter(this, request))
  }

  /** Read-only catalog from the same model filtering and authorized discovery as this session. */
  toolCatalog(): import('@agnes/protocol').SessionToolsResult {
    return sessionToolCatalog(this)
  }

  /** Current resource registry used by lifecycle discovery and Host adapters. */
  currentResources(): ResourceRegistry {
    return this.d.currentRuntime?.current(this.key)?.resources ?? this.fallbackResources
  }

  /** Current Host-private preloader, resolved immediately before request assembly. */
  currentRuntimePromptPreloader(): RuntimePromptPreloader | undefined {
    if (!this.d.currentRuntime) return this.d.runtimePromptPreloader
    const runtime = this.d.currentRuntime.current(this.key)
    return runtime ? runtime.runtimePromptPreloader : this.d.runtimePromptPreloader
  }

  /** A system row on this session's lane, which is the shape of nearly everything core writes. */
  ev(type: string, data: unknown, extra: Partial<EventInput> = {}): EventInput {
    return sysEvent({ actor: this.d.actor, lane: this.lane }, type, data, {
      ...executionSource(this, type),
      ...extra,
    })
  }

  get key(): string {
    return this.d.log.key
  }
  get writerRunId(): string {
    return this.d.log.writerRunId
  }
  get lastSeq(): Seq {
    return this.d.log.lastSeq
  }
  /** Every committed batch, in commit order, as it is committed. */
  onAppended = (fn: (events: Event[]) => void): (() => void) => this.d.log.observeCommitted('*', fn)
  /** Streamed model text as it arrives. It is never a ledger row and carries no seq. */
  readonly onPreview = (fn: (p: PreviewDelta) => void): (() => void) => this.preview.on(fn)
  private readonly listeners = {
    closed: new Listeners(),
    settings: new Listeners(),
    cancelled: new Listeners(),
    runSettled: new Listeners(),
  }
  /** Called once when `close()` finishes, whether it succeeded or failed. */
  readonly onClosed = this.listeners.closed.on
  /** Explicit cancellation and close, independent of the replaceable foreground turn controller. */
  readonly onCancelled = this.listeners.cancelled.on
  readonly onRunSettled = this.listeners.runSettled.on
  /** Called after `setModel`, `setToolFilter` or `setPreset` resolves; never when one rejects. */
  readonly onSettingsChanged = this.listeners.settings.on
  /** The text every inference still in flight has streamed so far. */
  readonly previewSnapshot = (): PreviewSnapshot[] => this.preview.snapshot()
  /** Called once if this session's log seals itself; see SessionLogImpl.onFault. */
  readonly onFault = (fn: (e: CoreError) => void): (() => void) => this.d.log.onFault(fn)
  get lane(): string {
    return this.d.lane
  }
  get generationDepth(): number {
    const start = this.state.session as { delegation?: { generationDepth?: number } } | null
    return start?.delegation?.generationDepth ?? 0
  }
  get state() {
    return this.d.tracker.state
  }

  readonly inferenceFailureSettlements = new Map<string, InferenceFailureSettlement>()
  readonly loopEvents: LoopEventRegistryPort
  private readonly toolRuntimes: ToolRuntimeRegistryPort
  private readonly toolPolicies: ToolPolicyRegistryPort
  private readonly runtimeInstances: Array<{
    provider: ToolRuntimeProvider
    maxParallel: number
    runtime: ToolRuntime
  }> = []

  async toolRuntime(): Promise<ToolRuntime> {
    const provider = this.toolRuntimes.resolve(this.preset.tools.runtime ?? 'default')
    const maxParallel = this.preset.tools.maxParallel ?? 4
    let instance = this.runtimeInstances.find(
      (entry) => entry.provider === provider && entry.maxParallel === maxParallel,
    )
    if (!instance) {
      instance = { provider, maxParallel, runtime: await provider.create({ maxParallel }, this.ac.signal) }
      this.runtimeInstances.push(instance)
      if (this.ac.signal.aborted) {
        await instance.runtime.cancel()
        this.ac.signal.throwIfAborted()
      }
    }
    // Keep previous instances until close: an in-flight batch may still own one after a preset switch.
    return instance.runtime
  }
  private readonly commandFloor = sessionFloor(this)
  /** The selected policy inside this session's effective command and captured role floors. */
  toolPolicy(selection?: string) {
    return effectiveToolPolicy(this, this.toolPolicies, this.commandFloor, selection)
  }

  loopChildrenPort(): import('@agnes/extension-api').ChildAgentSessionService | undefined {
    if (!this.d.bindLoopChildren && !this.d.loopChildren) return undefined
    this.loopChildren ??= new LoopChildren(this)
    return this.loopChildren.port
  }

  private initialModelSettingsRestored = false

  private async initializeLoop(resumed = false): Promise<void> {
    if (this.loopDriver) return
    const done = this.beginLoopOperation()
    try {
      if (resumed) await assertRetiredReviewSettled(this)
      this.toolPolicy()
      await this.toolRuntime()
      const factory = this.d.loopFactory
      const ctx = await createLoopContext(this, resumed)
      this.loopContext = ctx
      const checkpoint =
        ctx.checkpoints.read() ??
        (resumed && factory.checkpointMode === 'ledger' ? factory.codec.encode(null) : null)
      if (resumed && !checkpoint) throw new Error('Pinned loop checkpoint is missing')
      if (checkpoint) factory.codec.decode(checkpoint)
      const signal = this.ac.signal
      signal.throwIfAborted()
      const driver = await (resumed && checkpoint
        ? factory.resume(ctx, checkpoint, signal)
        : factory.create(ctx, signal))
      if (
        !driver ||
        ['step', 'cancel', 'dispose', 'checkpoint'].some(
          (key) => typeof driver[key as keyof LoopDriver] !== 'function',
        )
      ) {
        if (typeof driver?.dispose === 'function') await driver.dispose()
        throw new ProviderError('E_PROVIDER_INVALID', 'Loop factory returned an invalid driver', {
          kind: 'loop',
          provider: factory.id,
          operation: resumed ? 'resume' : 'create',
        })
      }
      if (signal.aborted) {
        try {
          await driver.cancel()
        } finally {
          await driver.dispose()
        }
        signal.throwIfAborted()
      }
      this.loopDriver = driver
      if (!resumed && factory.checkpointMode !== 'ledger')
        await ctx.checkpoints.write(this.loopDriver.checkpoint())
    } finally {
      done()
    }
  }

  /** Assembly from pinned configuration for owner previews; captures retain actual request content. */
  async systemPromptPreview(): Promise<import('@agnes/protocol').SystemPromptSnapshot> {
    const ctx = this.operationContext()
    const merged = mergeContributions(
      this.d.operations
        .filter((op) => op.contribute)
        .map((op) => ({
          op: op.name,
          ...op.contribute!(ctx),
        })),
      ctx.snapshot,
    )
    const sections = [
      UNTRUSTED_RULE_SECTION,
      ...composeSystemPrompt(this.d.systemPrompt, merged.sections).map((section) => ({
        ...section,
        text: sanitize(section.text),
        id: sanitize(section.id),
        source: sanitize(section.source),
      })),
    ]
    return {
      config: structuredClone(this.d.systemPrompt?.config ?? {}),
      effect: 'new-sessions',
      sections,
      hash: sha256Hex(sections.map((section) => section.text).join('\n\n')),
      preview: 'session-assembled',
    }
  }

  /** Idempotent: a reopened ledger already carries its session/start and must not gain a second. */
  async start(): Promise<void> {
    assertCurrentDomainDecisions(this)
    if (this.state.session) {
      const pinned = this.state.session.loop ?? LEGACY_LOOP
      if (pinned.id !== this.loop.id || pinned.version !== this.loop.version)
        throw new Error('Session loop does not match its persisted identity')
      if (!this.initialModelSettingsRestored)
        this.restoreInitialModelSettings(this.state.session.modelSettings)
      await this.restoreYolo()
      await this.restoreGrants()
      await this.initializeLoop(this.d.loopResume ?? true)
      return
    }
    const modelSettings: NonNullable<SessionStart['modelSettings']> = []
    let records: ModelRecord[] = []
    try {
      records = this.d.provider.models()
    } catch {
      // Match resolveModel's fallback when a provider cannot publish its catalogue.
    }
    for (const slot of Object.keys(this.preset.model.route)) {
      const target = resolveModel(this, slot)
      const record = records.find((m) => m.route === target.route && m.id === target.model)
      if (!record) continue
      const thinking = this.preset.model.thinking[slot] ?? record.defaultSettings?.thinking
      const contextWindow = this.preset.model.contextWindow?.[slot] ?? record.defaultSettings?.contextWindow
      modelSettings.push({
        slot,
        ...target,
        settings: {
          ...(thinking === undefined ? {} : { thinking }),
          ...(contextWindow === undefined ? {} : { contextWindow }),
        },
      })
    }
    await this.d.log.append([
      // The one row that carries no lane: a session opens once, not once per lane.
      {
        type: 'session/start',
        origin: 'system',
        trust: 'trusted',
        actor: this.d.actor,
        data: {
          key: this.key,
          ...(this.d.systemPrompt
            ? {
                systemPrompt: {
                  config: structuredClone(this.d.systemPrompt.config),
                  provider: {
                    id: this.d.systemPrompt.provider.id,
                    version: this.d.systemPrompt.provider.version,
                  },
                  hash: (await this.systemPromptPreview()).hash,
                },
              }
            : {}),
          loop: { ...this.loop },
          resolvedProfileHash: this.d.resolvedProfileHash,
          ...(this.d.resolvedPresetHash ? { resolvedPresetHash: this.d.resolvedPresetHash } : {}),
          preset: this.preset.name,
          ...(this.preset.permission ? { permission: this.preset.permission } : {}),
          agnesVersion: this.d.agnesVersion ?? '0.0.0',
          ...(modelSettings.length ? { modelSettings } : {}),
          ...(this.d.imported ? { imported: this.d.imported } : {}),
          ...(this.d.delegation ? { delegation: this.d.delegation } : {}),
        },
      },
    ])
    this.restoreInitialModelSettings(modelSettings)
    await this.initializeLoop()
  }

  private restoreInitialModelSettings(models: SessionStart['modelSettings']): void {
    this.initialModelSettingsRestored = true
    if (!models) return
    const model = {
      ...this.preset.model,
      route: { ...this.preset.model.route },
      id: { ...this.preset.model.id },
      thinking: { ...this.preset.model.thinking },
      contextWindow: { ...this.preset.model.contextWindow },
    }
    // Absence is part of the initial auxiliary selection, not permission to adopt new defaults.
    for (const slot of ['fast', 'verifier']) {
      delete model.route[slot]
      delete model.id[slot]
      delete model.thinking[slot]
      delete model.contextWindow[slot]
    }
    for (const selection of models) {
      const slot = selection.slot
      model.route[slot] = selection.route
      model.id[slot] = selection.model
      model.thinking[slot] = selection.settings.thinking
      model.contextWindow[slot] = selection.settings.contextWindow
    }
    this.preset = { ...this.preset, model }
    this.d.runtime.preset = this.preset
  }

  /**
   * Rebuild the approval bypass only from the latest complete, owner-bound switch. Legacy and
   * malformed rows deliberately mean disabled: walking back to an older `true` row would turn a
   * corrupt or partially migrated revocation into an authorization grant.
   */
  private async restoreYolo(): Promise<void> {
    try {
      const [row] = await this.d.log.scan({ type: 'x/core/yolo-switch', order: 'desc', limit: 1 })
      this.authorization.restore(row, {
        key: this.key,
        lane: this.lane,
        profileHash: this.d.resolvedProfileHash,
        owner: this.d.actor,
      })
    } catch {
      this.authorization.select(false, this.d.actor)
    }
  }

  op(): OpStateObj | null {
    return currentOp(this.d.log, this.lane)
  }
  opSeq(): Seq | null {
    return this.d.log.registerRow('op.state', this.lane)?.seq ?? null
  }

  /**
   * Whether untrusted content has reached the turn currently open on this lane, read from the fold
   * rather than from the program counter. The counter carries a copy, and a copy is written one
   * transaction behind the row that taints — reading the copy at the moment an approval is decided
   * therefore fails open exactly once per turn, which is the once that matters.
   *
   * False outside an open turn: the fold keeps the last turn's answer after `turn/end`, and a turn
   * that has finished cannot taint the next one.
   */
  laneTaint(): boolean {
    return this.state.openTurn.has(this.lane) && this.state.taint.get(this.lane) === true
  }

  /** Serializes work against every other writer on this session, transitions and inbox alike. */
  appendExtensionEvent(type: string, data: unknown, meta: ToolSource, sourceSeq?: number): Promise<Seq> {
    const event = prepareExtensionEvent(type, data, meta)
    return this.locked(() => appendExtensionEvent(this, event, sourceSeq === undefined ? {} : { sourceSeq }))
  }

  /**
   * Not `private`: `setModel` lives in `reentry.ts` as a standalone function (the same
   * shape `setPreset` already takes), not as a method on this class, so it needs this lock from
   * outside the class body. Still excluded from `index.ts`'s public export surface.
   */
  locked<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.lock.then(fn, fn)
    this.lock = quietly(p)
    return p
  }

  /**
   * A phase edge: the work of the phase and the new program counter land in one append, guarded by
   * a compare-and-set on the op.state cell the phase was read from. Two writers cannot both advance
   * from the same phase, and a crash between them is impossible because there is no between.
   *
   * An event factory runs inside the commit lock with the batch start sequence, so related
   * evidence and inbox changes can be built without racing an enqueue.
   *
   * The CAS seq is captured **before** the queue, not inside it: read inside, it names whatever the
   * cell holds once the lock is free, so a transition built on a phase another transition has
   * already superseded would be written with a fresh, matching seq and would succeed. Read outside,
   * it names the cell the caller actually computed `next` from, and an in-process lost update is
   * refused with `E_CAS` the same way an out-of-process one is.
   *
   * A caller that cannot compute `next` up front — a member of a concurrent batch, which must
   * derive its patch from whatever the lock holder finds — passes a function instead. That form is
   * checked against the cell it reads inside the lock, because that is the cell it read. Its second
   * argument is the sequence number the first row of this batch will be committed at, which is what
   * the two sites that used to predict their own seqs need and could not safely guess outside.
   */
  transition(
    events: EventInput[] | ((nextSeq: Seq) => EventInput[]),
    next: OpStateObj | null | ((cur: OpStateObj | null, nextSeq: Seq) => OpStateObj | null),
    opts: Pick<
      AppendOptions,
      'refineCaller' | 'beforeCommit' | 'commitCheck' | 'reminderSignal' | 'batchParents'
    > = {},
  ): Promise<Seq[]> {
    const expected = this.opSeq()
    const step: ChainStep = {
      events: typeof events === 'function' ? [] : events,
      next: (cur, nextSeq) => {
        if (typeof events === 'function') step.events.push(...events(nextSeq))
        return typeof next === 'function' ? next(cur, nextSeq) : next
      },
    }
    // No extra promise hop: the caller resumes on the same tick it always has.
    return this.commitChain([step], typeof next === 'function' ? undefined : expected, opts, (seqs) => seqs)
  }

  /**
   * Several phase edges committed as one append: each step's `next` is computed under the lock from
   * the value the step before it produced, the rows of every step are committed together, and only
   * the last step's value is written to the cell. The values in between exist only inside the lock,
   * so a caller may chain steps only when nothing outside the process happens between them. Checked
   * like the function form of `transition`. Returns the seqs of each step's own rows; the op-mark a
   * chain with no rows at all writes belongs to its last step.
   */
  transitionChain(
    steps: ChainStep[],
    opts: {
      reminderSignal?: AbortSignal
      refineCaller?: boolean
      beforeCommit?: () => void | Promise<void>
      commitCheck?: () => void
    } = {},
  ): Promise<Seq[][]> {
    return this.commitChain(steps, undefined, opts, (seqs) => {
      let at = 0
      return steps.map((step, index) => {
        const from = at
        at += step.events.length
        return index === steps.length - 1 ? seqs.slice(from) : seqs.slice(from, at)
      })
    })
  }

  /** `expected` is the cell seq read before the queue; undefined reads it inside the lock. */
  private commitChain<T>(
    steps: ChainStep[],
    expected: Seq | null | undefined,
    opts: { refineCaller?: boolean; beforeCommit?: () => void | Promise<void>; commitCheck?: () => void },
    receipt: (seqs: Seq[]) => T,
  ): Promise<T> {
    if (steps.length === 0) throw new CoreError('E_RELATION', 'a transition chain needs at least one step')
    return this.locked(async () => {
      const seq = expected === undefined ? this.opSeq() : expected
      const first = this.op()
      // Taint is carried onto the counter here rather than at each phase edge: it is derived from
      // the fold, and only the lock holder knows which rows have been folded into it. It cannot
      // leak into a turn that has not opened yet, because `laneTaint` reads false while the lane
      // has no open turn — and acceptInput's `turn/start` is still unwritten at this point. Nothing
      // is folded between the steps of a chain, so every step reads the same answer.
      const taint = this.laneTaint()
      let state = first
      const rows: EventInput[] = []
      for (const step of steps) {
        const computed = step.next(state, (this.lastSeq + 1 + rows.length) as Seq)
        state = computed && taint ? { ...computed, taint: true } : computed
        rows.push(...step.events)
      }
      // The counter is a register cell committed with the batch. A commit with no row of its own
      // still writes one, so the head, the cell's seq and the CAS all move on together.
      if (rows.length === 0) rows.push(opMark(first, state, this.lane, this.d.actor))
      if (state?.control.status === 'cancel_requested' && first?.control.status !== 'cancel_requested')
        rows.push(...this.decisions.stoppedEvents())
      const r = await this.d.log.append(rows, {
        beforeFullVerify: 'refuse',
        expectedRegisterSeq: { register: 'op.state', key: this.lane, seq },
        opState: { lane: this.lane, data: state },
        ...opts,
      })
      return receipt(r.seqs)
    })
  }

  async endTurn(
    reason: TurnEndReason,
    extra: {
      error?: { code: string; message: string }
      lastAssistantSeq?: Seq | null
      sideCallsDrained?: boolean
      events?: EventInput[] | ((nextSeq: Seq) => EventInput[])
    } = {},
  ): Promise<Seq> {
    const expected = this.opSeq()
    const turnNumber = this.op()?.meta.turn ?? 0
    if (!extra.sideCallsDrained) await settleSideCalls(this, expected)
    // Serialize completion with pause admission; whichever fact commits first wins.
    const seqs = await this.locked(async () => {
      if (reason === 'completed' && (await this.controls.paused()))
        throw new CoreError('E_LANE_BUSY', 'Turn completion is paused', { reason: 'CONTROL_PAUSED' })
      const controlEnd =
        reason === 'aborted' || reason === 'interrupted' ? await this.controls.ending() : null
      if (controlEnd) reason = controlEnd.reason
      const last = extra.lastAssistantSeq ?? this.op()?.latestAssistantSeq ?? null
      const events = extra.events
      const end = this.ev('turn/end', {
        reason,
        lastAssistantSeq: last,
        ...(extra.error ? { error: extra.error } : {}),
      })
      const seq = this.lastSeq + 1
      const rows = (() => {
        const inbox = this.latest('inbox') as Inbox | undefined
        // A steer arriving after the final boundary remains pending for the next turn.
        const carry =
          reason === 'completed' && inbox?.items.some((item) => item.target === 'next-step')
            ? [
                inboxEvent(this.lane, this.d.actor, {
                  items: inbox.items.map((item) =>
                    item.target === 'next-step' ? { ...item, target: 'next-turn' as const } : item,
                  ),
                }),
              ]
            : []
        return [
          ...(typeof events === 'function' ? events(seq) : (events ?? [])),
          ...carry,
          ...(controlEnd ? [controlEnd.event] : []),
          end,
        ]
      })()
      rows.splice(rows.length - 1, 0, await turnWaitEvent(this, rows))
      const result = await this.d.log.append(rows, {
        expectedRegisterSeq: { register: 'op.state', key: this.lane, seq: expected },
        opState: { lane: this.lane, data: null },
        ...turnClock.endTurnCommitCheck(this, reason, turnNumber),
      })
      this.committedTurnReason = reason
      turnClock.releaseTurnClock(this)
      this.turn = null
      return result.seqs
    }).catch((error: unknown) => finishStoppedAdmission(this, turnNumber, error))
    if (!seqs) return this.lastSeq
    await notifyCommittedTurnHook(this, { turn: turnNumber, reason, endSeq: seqs[seqs.length - 1] as number })
    this.turnEndError = extra.error
    // Between turns: a proposed refinement is applied now, before any queued input opens a turn.
    if (this.d.refinement) await refinementAfterTurn(this)
    await notifyLoopTurnEnd(this, { turn: turnNumber, reason })
    return seqs[seqs.length - 1] as Seq
  }

  /** Diagnostics are advisory rows: they are ignorable, and a failure to write one is swallowed. */
  diag(name: CoreDiagName, data: unknown): Promise<unknown> {
    return this.d.log.append([this.ev(`x/core/${name}`, data, { ignorable: true })]).catch(() => undefined)
  }

  /**
   * Under the same lock as the phase edges. It is a public entry point a channel adapter calls from
   * another task, and it appends to a register cell it read a moment earlier: outside the lock, two
   * enqueues drop one item, and one landing mid-transition shifts the sequence numbers the turn's
   * anchor and its tool arguments are addressed by.
   */
  async enqueue(
    target: 'next-turn' | 'next-step',
    msg: EnqueueMsg,
    options: { dedupeByCommandId?: boolean; skipIf?: () => boolean | Promise<boolean> } = {},
  ): Promise<Seq> {
    let content: ContentBlock[]
    const system = msg.system === undefined ? undefined : structuredClone(msg.system)
    try {
      content = structuredClone(msg.content)
    } catch (error) {
      return Promise.reject(error)
    }
    if (system !== undefined) {
      if (msg.origin !== 'system' || !validateAgainst(SystemInputSchema, system).ok)
        throw new CoreError('E_ENVELOPE', 'structured system input requires platform provenance')
    }
    if (target === 'next-step' || msg.kind === 'steer') await this.controls.require('steer', msg.actor)
    return this.locked(async () => {
      // Backend lifecycle checks must share the inbox writer lock with result collection.
      if (this.closingOrClosed) throw new CoreError('E_CLOSED', 'session closed')
      if (await options.skipIf?.()) return this.lastSeq
      if (options.dedupeByCommandId) {
        if (!msg.commandId) throw new CoreError('E_ENVELOPE', 'input deduplication requires commandId')
        const rows = await scanAll((query) => this.scan(query), {
          type: 'inbox',
          lane: this.lane,
          toSeq: this.lastSeq,
        })
        const original = rows.find(
          (row) =>
            row.origin === 'system' &&
            row.trust === 'trusted' &&
            (row.data as Inbox | null)?.items.some((item) => item.commandId === msg.commandId),
        )
        if (original) return original.seq
      }
      validateTurnOverrides(msg, target)
      const cur = (this.latest('inbox') as Inbox | undefined) ?? { items: [] }
      const oversized = () =>
        new CoreError(
          'E_ENVELOPE',
          'Queued inputs are too large. Wait for a pending message to finish or remove one before sending more attachments.',
        )
      // String lengths are a conservative UTF-8/JSON lower bound. Refuse a known-oversized
      // inbox before decoding large media or allocating its entire serialized frame.
      if (queuedInputSizeFloor([...cur.items, { content }], MAX_FRAME_BYTES - 4096) > MAX_FRAME_BYTES - 4096)
        throw oversized()
      validateQueuedImages(this, content)
      if (msg.ifEmpty && cur.items.length)
        throw new CoreError('E_RELATION', 'continuation input competed with pending input')
      // Completion and admission share this lock. A late steer has the same next-turn
      // destination as one carried by endTurn; stopped or failed turns stay untouched.
      const [end] =
        target === 'next-step' && !this.op()
          ? await this.scan({ type: 'turn/end', order: 'desc', limit: 1, lane: this.lane })
          : []
      const completed = (end?.data as { reason?: TurnEndReason } | undefined)?.reason === 'completed'
      return commitSessionAttachments(this, content, msg.signal, async (content) => {
        const item: InboxItem = {
          itemId: this.d.ids.requestId(),
          target: completed ? 'next-turn' : target,
          content,
          actor: msg.actor,
          enqueuedAt: new Date(this.d.clock()).toISOString(),
          ...(msg.commandId ? { commandId: msg.commandId } : {}),
          ...(msg.admissionId ? { admissionId: msg.admissionId } : {}),
          kind: msg.kind ?? (target === 'next-turn' ? 'prompt' : 'steer'),
          ...(system ? { system } : {}),
          ...(msg.titleLocale ? { titleLocale: msg.titleLocale } : {}),
          trust: msg.origin === 'system' ? 'untrusted' : (msg.trust ?? 'trusted'),
          ...(msg.origin ? { origin: msg.origin } : {}),
        }
        const nextInbox = inboxEvent(this.lane, this.d.actor, { items: [...cur.items, item] })
        if (encoder.encode(JSON.stringify(nextInbox)).byteLength > MAX_FRAME_BYTES - 4096) throw oversized()
        // Queuing input is the one write let through while the history is still being verified.
        const r = await this.d.log.append(
          [
            nextInbox,
            ...(item.kind === 'steer'
              ? [this.controls.fact('steer', 'queued', msg.actor, { itemId: item.itemId })]
              : []),
            ...inboxOverrideEvents(this.d.actor, item.itemId, msg, this.d.clock()),
          ],
          { beforeFullVerify: 'allow' },
        )
        return r.firstSeq
      })
    })
  }

  /** Withdraw unclaimed input under the same lock as enqueue and delivery. */
  removeQueuedInput(itemId: string, by: Actor, admissionId: string): Promise<Seq> {
    return this.locked(async () => {
      const inbox = (this.latest('inbox') as Inbox | undefined) ?? { items: [] }
      if (!inbox.items.some((item) => item.itemId === itemId)) {
        await this.d.log.append([
          this.controls.fact('steer', 'refused', by, {
            itemId,
            admissionId,
            operation: 'withdraw',
            reason: 'QUEUED_INPUT_GONE',
          }),
        ])
        throw new CoreError('E_RELATION', 'queued input is no longer pending', { itemId })
      }
      const written = await this.d.log.append(
        [
          inboxEvent(this.lane, this.d.actor, {
            items: inbox.items.filter((item) => item.itemId !== itemId),
          }),
          this.ev('x/core/queued-input-removed', { itemId, admissionId, by }, { ignorable: true }),
          this.controls.fact('steer', 'withdrawn', by, { itemId, admissionId }),
        ],
        { beforeFullVerify: 'allow' },
      )
      return written.firstSeq
    })
  }

  /** Atomically prioritize existing input and cancel the current turn; wait for its drain before resuming. */
  async sendQueuedNow(itemId: string, by: Actor, admissionId: string): Promise<Seq> {
    await this.controls.require('interrupt', by)
    let draining: Promise<TurnOutcome> | undefined
    const seq = await this.locked(async () => {
      const inbox = (this.latest('inbox') as Inbox | undefined) ?? { items: [] }
      const item = inbox.items.find((item) => item.itemId === itemId)
      if (!item) {
        await this.d.log.append([
          this.controls.fact('interrupt', 'refused', by, {
            itemId,
            admissionId,
            reason: 'QUEUED_INPUT_GONE',
          }),
        ])
        throw new CoreError('E_RELATION', 'queued input is no longer pending', { itemId })
      }
      const op = this.op()
      draining = this.running
      const written = await this.d.log.append(
        [
          inboxEvent(this.lane, this.d.actor, {
            items: [
              { ...item, target: 'next-turn' },
              ...inbox.items.filter((candidate) => candidate.itemId !== itemId),
            ],
          }),
          this.ev('x/core/queued-send-now', { itemId, admissionId }, { ignorable: true }),
          this.ev(
            'x/core/pause-state',
            { paused: false },
            { actor: by, origin: 'principal', ignorable: true },
          ),
          this.controls.fact('interrupt', 'requested', by, { itemId, admissionId }),
          ...(!op ? [this.controls.fact('interrupt', 'applied', by, { itemId, admissionId })] : []),
        ],
        op
          ? {
              expectedRegisterSeq: { register: 'op.state', key: this.lane, seq: this.opSeq() },
              opState: {
                lane: this.lane,
                data: withPhase(op, op.phase, {
                  control: {
                    status: 'cancel_requested',
                    requestedAt: new Date(this.d.clock()).toISOString(),
                    by,
                  },
                }),
              },
            }
          : {},
      )
      this.controls.interrupting = true
      this.ac.abort()
      return written.firstSeq
    })
    try {
      await this.abort(by)
      if (draining) await draining
      if (!this.op() && (await continueParked(this)) === 'opened') await this.abort(by)
      // A parked/recovered turn has no run promise; close its cancelled state before the new run.
      if (this.op()?.control.status === 'cancel_requested')
        await this.run({ until: 'turn-end', signal: new AbortController().signal })
      await this.restartLoopDriver()
      return seq
    } finally {
      this.controls.interrupting = false
    }
  }

  lastTurnNumber(): number {
    return this.state.lastTurn.get(this.lane) ?? 0
  }

  /**
   * Opens a turn from the first queued prompt. The claim, the message it becomes, the turn and the
   * program counter are one transaction: any subset of them on the ledger is a state the resume
   * path cannot read.
   */
  async acceptInput(): Promise<boolean> {
    if (this.op()) return false
    await this.restoreGrants()
    return this.locked(async () => {
      if (this.op()) return false
      const claimed = claimFrom(this.latest('inbox') as Inbox | undefined, 'next-turn')
      if (!claimed) return false
      const { item, rest } = claimed
      const turn = this.lastTurnNumber() + 1
      const budget = await inboxBudget(this, item.itemId)
      const { stepCap, timeLimit } = await inboxTurnCaps(this, item.itemId)
      await this.d.log.append(
        [
          inboxEvent(this.lane, this.d.actor, rest),
          ...(await claimedInputEvents(this, item, this.lane)),
          await linkedTurnStart(this, {
            turn,
            trigger: TRIGGER[item.kind ?? 'prompt'],
            inputTainted: inputTainted(item),
          }),
          ...(item.kind === 'steer'
            ? [this.controls.fact('steer', 'delivered', item.actor, { itemId: item.itemId })]
            : []),
          ...turnOverrideEvents(this.d.actor, turn, budget, stepCap, timeLimit),
        ],
        {
          expectedRegisterSeq: { register: 'op.state', key: this.lane, seq: this.opSeq() },
          opStateAt: (firstSeq) => claimedTurnState(this, turn, firstSeq),
        },
      )
      this.hooks.resetTurn?.()
      this.turn = attend(this.freshTurn(), item)
      if (budget !== undefined) {
        this.turn.budgetCap = budget.creditsCap
        if (budget.hard) this.turn.hardBudgetCap = budget.creditsCap
      }
      applyTurnCaps(this.turn, stepCap, timeLimit)
      turnClock.armClaimedDeadline(this)
      return true
    })
  }

  /**
   * Opens one ledger-bound manual-compaction turn without asking a model to call the compact Tool.
   * The command marker makes daemon journal recovery exact, while the phase itself is the same
   * CompactionRunner path used by requested Tool calls, threshold checks and overflow recovery.
   */
  async requestCompaction(input: { actor: Actor; admissionId: string; instructions?: string }): Promise<Seq> {
    if (this.op()) throw new CoreError('E_RELATION', 'manual compaction requires an idle session')
    if (!input.admissionId) throw new CoreError('E_ENVELOPE', 'manual compaction admissionId is required')
    if (input.instructions !== undefined && input.instructions.length > 4096)
      throw new CoreError('E_ENVELOPE', 'manual compaction instructions are too long')
    await this.restoreGrants()
    const turn = this.lastTurnNumber() + 1
    const command = input.instructions ? `/compact ${input.instructions}` : '/compact'
    const seqs = await this.transition(
      [
        this.ev(
          'user/message',
          { content: [{ type: 'text', text: command }], kind: 'steer' },
          { origin: 'principal', trust: 'trusted', actor: input.actor },
        ),
        await linkedTurnStart(this, { turn, trigger: 'steer' }),
        this.ev(
          'x/core/manual-compaction',
          {
            admissionId: input.admissionId,
            ...(input.instructions ? { instructions: input.instructions } : {}),
          },
          { ignorable: true },
        ),
      ],
      (_cur, nextSeq) => {
        const checkpoint = {
          kind: 'checkpoint' as const,
          continuation: 'may_finish' as const,
          triggerSeq: nextSeq,
        }
        return withPhase(
          newOpState(
            {
              turn,
              lane: this.lane,
              acceptedAt: new Date(this.d.clock()).toISOString(),
              triggerSeq: nextSeq,
              presetName: this.preset.name,
              profileHash: this.d.resolvedProfileHash,
              depthLimit: this.preset.depthLimit,
            },
            nextSeq,
          ),
          {
            kind: 'compaction',
            reason: 'requested',
            resumeAfter: checkpoint,
            ...(input.instructions ? { plan: { customInstructions: input.instructions } } : {}),
          },
        )
      },
    )
    this.hooks.resetTurn?.()
    this.turn = this.freshTurn()
    return seqs[2] as Seq
  }

  /**
   * `asOf` is the seq the tool registry is snapshotted at. A resumed turn passes its own start, not
   * the resume point: a tool registered while the turn was down was never disclosed to the model,
   * and a turn that can suddenly call one it was never shown is a turn whose request no longer
   * describes what it may do.
   */
  freshTurn(ordinal = 0, asOf: Seq = this.lastSeq): TurnMemory {
    return {
      snapshot: roleToolSnapshot(this.currentTools().snapshot(asOf), this.availableRoles, this),
      nonce: this.d.ids.nonce(),
      lastHeader: null,
      lastHeaderSeq: null,
      ordinal,
      ledgerFailed: false,
      compactionRequested: false,
    }
  }

  /** Effective request cap for the open turn. Recovery fills the in-memory value from the durable
   * turn marker; using an open turn before that recovery is refused instead of losing its cap. */
  turnBudgetCap(): number | null {
    const op = this.op()
    if (!op) return this.preset.budget.perRequestCap
    if (!this.turn) throw new CoreError('E_RELATION', 'open turn budget has not been rehydrated')
    if (this.turn.hardBudgetCap !== undefined && this.preset.budget.perRequestCap !== null)
      return Math.min(this.turn.hardBudgetCap, this.preset.budget.perRequestCap)
    return this.turn.budgetCap ?? this.preset.budget.perRequestCap
  }

  /**
   * The one canonical context for a core-segment replacement. Call sites add only their typed
   * segment input; model selection, disclosure and the turn snapshot stay identical everywhere.
   */
  operationContext(owner = 'core/operation'): OpContext {
    const target = resolveModel(this, 'primary')
    const computerUseAllowed = this.computerUseAllowed(target)
    const snapshot = this.turn?.snapshot ?? this.currentTools().snapshot(this.lastSeq)
    return {
      decisions: operationDecisionPort(this, owner),
      session: this,
      preset: this.preset,
      state: this.op(),
      snapshot: toolsForModel(snapshot, computerUseAllowed),
      signal: this.ac.signal,
      disclosed: toolNamesForModel(discloseTools(this), snapshot, computerUseAllowed),
      model: { slot: 'primary', ...target },
    }
  }

  userImageAllowed(): boolean {
    return resolvedModelInput(this.d.provider, resolveModel(this, 'primary')).includes('image')
  }
  computerUseAllowed(target = resolveModel(this, 'primary')): boolean {
    return supportsComputerUse(resolvedModelInput(this.d.provider, target))
  }

  /** The verdict alone, for callers that have no use for the reason behind it. */
  async askApproval(request: ApprovalRequest, signal: AbortSignal): Promise<Verdict | Pending> {
    const answer = await this.askApprovalAnswer(request, signal)
    return isPending(answer) ? answer : answer.verdict
  }

  async askApprovalAnswer(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalAnswer | Pending> {
    return askApprovalAnswer(this, request, signal)
  }

  async executeTool(
    name: string,
    args: unknown,
    context: ToolContext,
    started: { effectId: string; startSeq: Seq },
    builtin: () => Promise<ToolResult>,
    dispatch: { executionDomain: ExecutionDomain; attempt: ExecuteAttempt },
  ): Promise<HostDispatchObservation> {
    // This method is the sole external tool-dispatch choke point. The caller can only reach it with
    // the sequence returned by the append that durably wrote effect/intent; authority itself stays
    // process-local and is consumed before either the built-in or a replacement is entered.
    this.assertToolDispatchAvailable(dispatch.executionDomain)
    const lifecycle = childLifecycle(this)
    const runtime = await this.toolRuntime()
    lifecycle.assertActive()
    this.loopScope.assertAlive()
    const binding = { ...started, owner: this.executePermitOwner, attempt: dispatch.attempt }
    const permit = this.executePermits.issue(binding)
    this.executePermits.consume(permit, binding)
    return dispatchTool({
      name,
      args,
      context,
      executionDomain: dispatch.executionDomain,
      attempt: dispatch.attempt,
      runtime,
      concurrencySafe: this.turn?.snapshot.byName.get(name)?.meta.isConcurrencySafe === true,
      ...(this.d.hostToolDispatch ? { hostPort: this.d.hostToolDispatch } : {}),
      invoke: () => {
        lifecycle.assertActive()
        if (!this.d.segments?.ToolExecution) return builtin()
        return runCoreReplacement(
          this,
          'ToolExecution',
          this.operationContext(),
          { name, args, context },
          builtin,
        )
      },
    })
  }

  /** Caller guard: host-computer-use must prove its private port exists before effect/intent. */
  assertToolDispatchAvailable(executionDomain: ExecutionDomain): void {
    assertToolDispatchAvailable(executionDomain, this.d.hostToolDispatch)
  }

  /** Restores only the durable attempt counter; the recovery path owns every replay decision. */
  restoreToolDispatchAttempt(effectId: string, startSeq: Seq, attempt: ExecuteAttempt): void {
    this.executePermits.restoreConsumed({ effectId, startSeq, attempt, owner: this.executePermitOwner })
  }

  runInference(): Promise<StepOutcome> {
    return runInference(this)
  }

  /**
   * Rebuilds the turn's in-memory state after a kill. The nonce is read back off the last
   * `request/header` of this turn rather than minted afresh: every untrusted region in the request
   * embeds it, so a new one changes `derived_hash` and makes a resumed turn look like a different
   * request than the one it is continuing. Excluding the envelope text from the hash instead would
   * take the injected content out of the integrity check, which is the thing the hash is for.
   */
  async rehydrateTurn(op: OpStateObj): Promise<void> {
    await this.restoreGrants()
    await restoreToolDisclosure(this)
    const { lastRow, last, ordinal } = await rehydratedCallState(this, op)
    const turn = await attendRecovered(this, op, this.freshTurn(ordinal, op.meta.triggerSeq))
    const budget = await rehydratedBudget(this, op)
    if (budget !== undefined) {
      turn.budgetCap = budget.creditsCap
      if (budget.hard) turn.hardBudgetCap = budget.creditsCap
    }
    await rehydrateTurnCaps(this, op, turn)
    if (last?.envelopeNonce) {
      turn.nonce = last.envelopeNonce
      turn.lastHeader = last
      turn.lastHeaderSeq = lastRow?.seq ?? null
    }
    if (!this.turn) this.hooks.resetTurn?.()
    this.turn = turn
  }

  runToolsPhase(): Promise<StepOutcome> {
    return runToolsPhase(this)
  }

  /**
   * Picks up whatever the last process left in flight. It is the first call a fresh writer makes on
   * a ledger that may not have been closed cleanly, and it is separate from `step()` on purpose:
   * `step()` advances a turn whose state is sound, and this is what makes it sound again.
   */
  resume(o: { mode?: ResumeMode } = {}): Promise<ResumeReport> {
    if (this.activeOps > 0)
      return Promise.reject(
        new CoreError('E_LANE_BUSY', 'the session is running; there is nothing to resume'),
      )
    const op = this.op()
    // Already restored and not running: restoring it again would replace the live turn.
    if (o.mode !== 'close' && op && this.turn)
      return Promise.resolve({ state: 'resumed', phase: op.phase.kind, actions: [] })
    const resuming = this.active(async () => {
      // Opening settles the maintenance calls a dead process left, whether or not a turn was open,
      // then the refinement runs they belonged to.
      await recoverRefinement(this, o.mode)
      return o.mode !== 'close' && (await this.controls.paused())
        ? { state: 'resumed' as const, phase: this.op()?.phase.kind ?? 'paused', actions: [] }
        : resumeSession(this, o)
    }, false)
    const settled = quietly(resuming)
    this.resuming = settled
    void settled.then(() => {
      if (this.resuming === settled) this.resuming = undefined
    })
    return resuming
  }

  /**
   * Counts one run/step/resume in progress for as long as `fn` runs. A run or step waits for a
   * resume in progress first, and counts while it waits, so no second resume can start before it.
   */
  /** Public-port invocation ownership: close waits even when a driver forgets to await a call. */
  trackEffectReceipt(work: Promise<void>, freeze?: () => void): boolean {
    return this.effectReceipts.track(work, this.activeWork, freeze)
  }

  /** Revoke detached producers without waiting on this run itself. */
  drainFailureReceipts(freezeOnly = false): Promise<void> {
    return this.effectReceipts.drain(this, freezeOnly)
  }

  beginLoopOperation(): () => void {
    this.loopScope.assertAlive()
    if (this.closingOrClosed) throw new CoreError('E_CLOSED', 'session closed')
    let done!: () => void
    const work = new Promise<void>((resolve) => {
      done = resolve
    })
    this.activeWork.add(work)
    return this.loopScope.own(() => {
      this.activeWork.delete(work)
      done()
    })
  }

  private active<T>(fn: () => Promise<T>, afterResume = true): Promise<T> {
    if (this.closingOrClosed) return Promise.reject(new CoreError('E_CLOSED', 'session closed'))
    this.activeOps++
    const work = (async () => {
      while (afterResume && this.resuming) await this.resuming
      return fn()
    })()
    this.activeWork.add(work)
    return work.finally(() => {
      this.activeWork.delete(work)
      this.activeOps--
    })
  }

  /** Dispatches on the phase the ledger says the lane is in, and advances it by exactly one edge. */
  async step(): Promise<LoopStepOutcome> {
    this.d.log.sealCheck()
    return this.active(() =>
      this.d.withModelSnapshot
        ? this.d.withModelSnapshot(() => this.stepWithModelSnapshot())
        : this.stepWithModelSnapshot(),
    )
  }

  private async stepWithModelSnapshot(): Promise<LoopStepOutcome> {
    const op = this.op()
    if (op?.control.status === 'cancel_requested') return publicOutcome(await finishAborted(this))
    if (await this.controls.boundary()) return { outcome: 'parked', phase: 'paused', reason: 'parked' }
    if (op && !this.turn) await this.rehydrateTurn(op)
    this.loopEdge++
    try {
      return drivenOutcome(await stepWithinLoopDeadline(this, this.loopDriver), this.op()?.phase.kind)
    } catch (error) {
      if (error instanceof CoreError && error.detail?.reason === 'CONTROL_PAUSED')
        return { outcome: 'parked', phase: 'paused', reason: 'parked' }
      throw error
    }
  }

  async drainCancelledTurn(): Promise<void> {
    if (this.running) await this.running
    if (this.op()?.control.status === 'cancel_requested')
      await this.run({ until: 'turn-end', signal: new AbortController().signal })
  }

  /** An interrupt ends the old execution scope; construct the pinned driver from its durable checkpoint. */
  async restartLoopDriver(): Promise<void> {
    const ctx = this.loopContext
    if (!ctx) throw new CoreError('E_RELATION', 'Loop context is missing')
    renewChildLifecycle(this)
    const checkpoint = ctx.checkpoints.read() ?? this.loopDriver.checkpoint()
    await this.loopDriver.dispose()
    this.ac = new AbortController()
    disposeLoopContext(ctx)
    this.decisions.renewScope()
    this.loopScope = new LoopScope()
    this.effectReceipts.reset()
    const fresh = await createLoopContext(this, true)
    this.loopContext = fresh
    this.loopDriver = await this.d.loopFactory.resume(fresh, checkpoint, this.ac.signal)
  }

  /** Runs the configured compaction mechanism or records an unavailable-runner failure. */
  async runCompaction(): Promise<StepOutcome> {
    return runCompaction(this)
  }

  /** Polls external artifact jobs through the default loop operation. */
  async runDeferred(): Promise<StepOutcome> {
    return runDeferred(this)
  }

  /**
   * Asks for the work in flight to stop, and says who asked. The record lands before the signal so
   * that a cancellation outlives the controller that delivered it.
   */
  abort(by: Actor = this.d.actor, expectedTurn?: number): Promise<AbortResult> {
    this.listeners.cancelled.emit()
    this.abortRevision++
    const controller = this.ac
    return abortSession(this, by, expectedTurn).finally(() => {
      if (this.ac !== controller) return
      cancelSessionRuntimes(this, [
        () => this.loopDriver?.cancel(),
        ...this.runtimeInstances.map((instance) => () => instance.runtime.cancel()),
      ])
    })
  }

  run(opts: { until: 'turn-end' | 'idle'; signal: AbortSignal }): Promise<TurnOutcome> {
    const abortRevision = this.abortRevision
    const previous = this.running
    const work = this.active(async () => {
      if (previous) {
        const outcome = await previous
        // A queued cancellation must not reset the active run's signal or claim its next input.
        if (opts.signal.aborted) return { reason: 'aborted' as const, lastSeq: this.lastSeq }
        // Concurrent admissions share a stop/failure boundary; a later explicit run can resume.
        if (
          outcome.reason !== 'completed' &&
          !(outcome.reason === 'parked' && this.op() && !(await this.controls.paused()))
        )
          return outcome
      }
      if (!opts.signal.aborted && this.abortRevision === abortRevision) {
        renewChildLifecycle(this)
        await this.d.children.recover?.()
      }
      this.availableRoles = (await this.d.childRoles?.list(this).catch(() => [])) ?? []
      return this.runTurns(opts, abortRevision)
    })
    this.running = work
    return work.finally(() => {
      if (this.running === work) {
        this.running = undefined
        this.listeners.runSettled.emit()
      }
    })
  }

  private turnOutcome(reason: TurnEndReason): TurnOutcome {
    return {
      reason: this.turnEndError?.code === 'TIMEOUT' && this.ac.signal.aborted ? 'aborted' : reason,
      lastSeq: this.lastSeq,
      ...(this.turnEndError ? { error: this.turnEndError } : {}),
    }
  }

  private availableRoles: readonly import('@agnes/extension-api').ChildRole[] = []

  private async runTurns(
    opts: { until: 'turn-end' | 'idle'; signal: AbortSignal },
    abortRevision: number,
  ): Promise<TurnOutcome> {
    // Fresh work gets a fresh scope, unless the session is closed, in which case there is no work.
    if (!this.closing) {
      // A run already overtaken by Stop only drains its cancelled turn; it admits no fresh scope.
      if (this.decisions.scopeRevoked && !opts.signal.aborted && this.abortRevision === abortRevision)
        await this.restartLoopDriver()
      this.ac = new AbortController()
    }
    this.committedTurnReason = undefined
    this.turnEndError = undefined
    const cancelled = () => opts.signal.aborted || this.abortRevision !== abortRevision
    const onAbort = () => {
      if (opts.signal.reason !== 'closed') void this.abort().catch(bestEffort(this.d.logger, 'session-abort'))
    }
    opts.signal.addEventListener('abort', onAbort, { once: true })
    // A phase edge that reports where it went without writing where it went leaves step() reading
    // the same phase forever. Bound consecutive edges without a committed program-counter change,
    // independently of the optional step budget. Real tool dispatch and model steps advance the
    // counter, so long tasks and large tool batches do not consume this livelock allowance.
    const maxEdges = 64
    let edges = 0
    let cursor = this.lastSeq
    try {
      // A caller whose signal was already aborted never fires the listener. Claim a queued prompt
      // before the first step: a fitted deferred queue throws on that signal before it can claim,
      // and the turn would otherwise come back aborted with the prompt still queued.
      if (cancelled() && !this.op() && (await this.acceptInput())) {
        await this.abort()
        const stopped = await finishAborted(this)
        return this.turnOutcome(stopped.reason ?? 'aborted')
      }
      // Nothing was queued. Pull the signal so the cancelled run does not start work.
      if (cancelled()) onAbort()
      for (;;) {
        const nextCursor = this.lastSeq
        if (nextCursor !== cursor) edges = 0
        cursor = nextCursor
        if (++edges > maxEdges) {
          // A bound that throws hands the caller an exception off the declared outcome contract and
          // leaves the turn open with no `turn/end`, which is a state no resume can read. The turn
          // ends on the ledger instead and the invariant row says why it was ended.
          const phase = this.op()?.phase.kind ?? null
          const error = { code: 'E_RELATION', message: `run loop made no progress at phase ${phase}` }
          await this.diag('invariant', { kind: 'run-no-progress', edges, phase })
          if (this.op()) await abandonTurn(this, 'run-no-progress', error)
          return { reason: 'error', lastSeq: this.lastSeq, error }
        }
        // A cancel that arrived while no turn was open (a Stop sent right behind a Send) could only
        // pull the signal: there was no row to mark. The turn exists now, so put the request on the
        // ledger before anything runs under it; step() ends a marked turn without starting more work.
        const open = this.op()
        if (open && this.ac.signal.aborted && !this.closing && open.control.status !== 'cancel_requested')
          await this.abort()
        let out: LoopStepOutcome
        const entered = await turnClock.quietAdmission(this, 'enter')
        if (!entered)
          return this.turnOutcome(this.op() ? ((await finishAborted(this)).reason ?? 'aborted') : 'aborted')
        try {
          out = await this.step()
        } catch (err) {
          if (err instanceof CoreError && err.code === 'E_BUDGET' && !this.op()) {
            const reason = err.detail?.reason
            if (isAdmissionEnding(reason)) return this.turnOutcome(reason)
          }
          if (!this.op() && (err as { code?: string })?.code === 'PARKED')
            return { reason: 'parked', lastSeq: this.lastSeq }
          // `run()` promises an outcome. An exception out of a phase — an extension hook that throws
          // is the reachable case — would otherwise reject and leave the turn and its step open, a
          // state only a resume can clear. The turn ends on the ledger with the failure that ended
          // it, and the diagnostic row keeps the original findable. A direct `step()` call still
          // throws, so a bug is not hidden from whoever is debugging one.
          const phase = this.op()?.phase.kind ?? null
          const error = stepFailure(err)
          // A fail-closed hook or request stage that the cancel cut off throws like a failure, but
          // the user asked for the stop. End the turn as the stop it was, with no invariant row for
          // what the cancel itself caused; if even that cannot be written, the failure path below
          // still records and closes the turn.
          const expired = this.loopScope.takeExpired()
          if (this.ac.signal.aborted && !expired) {
            try {
              await this.abort()
              const stopped = await finishAborted(this)
              if (stopped.phase === 'terminal') return this.turnOutcome(stopped.reason ?? 'aborted')
            } catch {
              /* fall through to the failure close */
            }
          }
          await this.diag('invariant', { kind: 'step-threw', phase, message: error.message })
          await abandonTurn(this, 'step-threw', error)
          return { reason: 'error', lastSeq: this.lastSeq, error }
        } finally {
          this.d.quiet?.leave(this.d.quietGroup ?? this.key)
        }
        if (shouldStopLoop(out, opts.until) && out.outcome !== 'idle')
          return this.turnOutcome(out.reason ?? 'completed')
        // Idle means no open turn and nothing queued to open one. Looping on would only spin:
        // acceptInput answers false every time, and new input arrives by enqueue then run().
        if (out.outcome === 'idle') return { reason: 'completed', lastSeq: this.lastSeq }
        const op = this.op()
        // Reconciliation gets the boundary before a deferred poll or retry backoff can put this run
        // to sleep. The Host decides whether this point means immediate, step, or turn policy.
        await turnClock.quietAdmission(this, 'step')
        if (out.outcome === 'running' && op?.phase.kind === 'deferred') {
          // A queued/running external job is expected waiting, not an in-process phase livelock.
          // Do not spend the edge guard while the configured delay is pacing real polls; the run's
          // AbortSignal remains the bound for a job that never completes.
          edges--
          await turnClock.waitWithinTurnClock(this, this.preset.deferred.pollMs)
        }
        if (op?.phase.kind === 'inference' && op.phase.gen.status === 'retry_wait') {
          const wait = Date.parse(op.phase.gen.notBefore) - this.d.clock()
          if (wait > 0) await turnClock.waitWithinTurnClock(this, wait)
        }
      }
    } finally {
      opts.signal.removeEventListener('abort', onAbort)
      await turnClock.quietAdmission(this, 'turn')
    }
  }

  /**
   * The retry backoff. It races the session's abort, so an interrupt cuts the wait rather than
   * being noticed only once the delay is over — and a fitted `Timers` that never fires cannot hold
   * the loop past a cancellation.
   */
  sleep(ms: number): Promise<void> {
    const timers = this.d.timers ?? DEFAULT_TIMERS
    return new Promise<void>((res) => {
      if (this.ac.signal.aborted) {
        res()
        return
      }
      let handle: unknown
      const onAbort = (): void => {
        timers.clearTimeout(handle)
        res()
      }
      this.ac.signal.addEventListener('abort', onAbort, { once: true })
      handle = timers.setTimeout(() => {
        this.ac.signal.removeEventListener('abort', onAbort)
        res()
      }, ms)
    })
  }

  decideApproval(input: { command: HumanAnswerCommand; context: HumanAnswerContext }) {
    return this.decisions.answer(input.command, input.context)
  }

  async expireApprovals(): Promise<number> {
    const before = this.lastSeq
    await this.decisions.list()
    const expired = this.lastSeq - before
    return expired
  }

  invokeTool(
    name: string,
    args: unknown,
    o: {
      signal?: AbortSignal
      depth: number
      parentEffectId?: string
      invocationId?: string
      nestedLease?: NestedToolLease
      onPark?: (event: EventInput, toolUseId: string) => void
      onAttachmentRead?: () => void
    },
  ): Promise<ToolResult> {
    return invokeTool(this, name, args, o)
  }

  runNestedTool<T>(
    concurrencySafe: boolean,
    run: (lease: NestedToolLease) => Promise<T>,
    parent?: NestedToolLease,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.nestedToolScheduler.run(concurrencySafe, run, parent, signal)
  }

  setPreset(view: PresetView): Promise<Seq> {
    return this.listeners.settings.after(setPreset(this, view))
  }

  setModel(sel: {
    slot: string
    route: string
    model: string
    thinking?: ThinkingLevel | null
    contextWindow?: number | null
  }): Promise<Seq> {
    return this.listeners.settings.after(setModel(this, sel))
  }

  async setYolo(enabled: boolean, operator: Actor): Promise<Seq> {
    if (typeof enabled !== 'boolean') throw new CoreError('E_ENVELOPE', 'invalid yolo state')
    if (enabled && this.preset.permission === 'read-only')
      throw new CoreError('E_ENVELOPE', 'full access requires a new session outside read-only isolation')
    const actor = permissionOperator(operator)
    const seq = await this.exclusively(() => setSessionYolo(this, this.authorization, enabled, actor))
    await this.decisions.list()
    return seq
  }

  append(tx: EventInput[]) {
    return this.d.log.append(tx)
  }
  discardNewSession(): Promise<void> {
    return this.d.log.discardNewSession()
  }
  verifyHistory = (...args: Parameters<SessionLogImpl['verifyHistory']>) => this.d.log.verifyHistory(...args)

  auditHistory = (signal?: AbortSignal) => this.d.log.auditHistory(signal)
  integrityStatus = () => this.d.log.integrityStatus()
  requireVerifiedHistory = () => this.d.log.fullVerified()

  scan(q: ScanQuery): Promise<Event[]> {
    return this.d.log.scan(q)
  }
  latest(register: string, key?: string): unknown {
    return this.d.log.latest(
      register,
      key ?? (register === 'artifact/job' || register === 'harness/entry' ? '' : this.lane),
    )
  }
  surface(): readonly SurfaceNode[] {
    return this.d.surface.nodes()
  }
  private withSlots<T extends Omit<UIOptions, 'sessionKey' | 'upto' | 'lane'>>(opts: T): T {
    return opts.fills || !this.d.slotFills
      ? opts
      : { ...opts, inlineFills: this.d.slotFills(), liveFills: this.d.slotFills() }
  }

  projectUI(upto?: Seq, opts: Omit<UIOptions, 'sessionKey' | 'upto' | 'lane'> = {}): Promise<CoreUITimeline> {
    opts = this.withSlots(opts)
    if (upto !== undefined && (!Number.isSafeInteger(upto) || upto < 0))
      return Promise.reject(
        new CoreError('E_ENVELOPE', 'UI upper bound must be a nonnegative safe sequence number'),
      )
    return this.exclusively(async () => ({ ...(await this.projectFull(upto, opts)), yolo: this.yolo }))
  }

  private async projectFull(
    upto: Seq | undefined,
    opts: Omit<UIOptions, 'sessionKey' | 'upto' | 'lane'>,
  ): Promise<CoreUITimeline> {
    this.guardProjection()
    const head = this.lastSeq
    if (this.d.ui.complete && this.d.ui.upto === head && (upto === undefined || upto >= head)) {
      const usage = this.headProjectionUsage()
      return this.withChildTraces(await this.d.ui.view({ ...opts, usage }))
    }
    return this.projectHistoricalUI(Math.min(upto ?? head, head), opts)
  }

  projectUIPatch(
    after: Seq,
    upto?: Seq,
    opts: Omit<UIOptions, 'sessionKey' | 'upto' | 'lane'> = {},
  ): Promise<CoreUIProjectionUpdate> {
    opts = this.withSlots(opts)
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      (upto !== undefined && (!Number.isSafeInteger(upto) || upto < after))
    )
      return Promise.reject(new CoreError('E_ENVELOPE', 'invalid UI projection patch bounds'))
    return this.exclusively<CoreUIProjectionUpdate>(async () => {
      this.guardProjection()
      const filledPatch = async (
        patch: import('@agnes/core-ledger/project/ui').CoreUITimelinePatch,
      ): Promise<CoreUIProjectionUpdate> => {
        await fillInlineNodes(
          patch.changes.flatMap((change) => (change.op === 'upsert' ? [change.node] : [])),
          opts,
        )
        const slots = await fillLiveSlots(opts)
        return { kind: 'patch', patch: { ...patch, ...(slots ? { slots } : {}) } }
      }
      // Explicit dynamic fills may synthesize nodes. Registry inline cards decorate only the
      // journal changes, so production calls retain the incremental path.
      const live = () =>
        this.d.ui.complete && this.d.ui.upto === this.lastSeq && (upto === undefined || upto >= this.lastSeq)
      if (!live() || opts.fills) return { kind: 'replace', timeline: await this.projectFull(upto, opts) }
      if (opts.surface !== 'web') {
        const usage = this.headProjectionUsage()
        const patch = this.d.ui.journalPatch(after, usage)
        if (!patch) return { kind: 'replace', timeline: await this.d.ui.view({ ...opts, usage }) }
        return filledPatch(patch)
      }
      const traces = await this.probeChildren(this.d.ui.turnList)
      if (!live()) return { kind: 'replace', timeline: await this.projectFull(upto, opts) }
      const turns = this.d.ui.turnList
      const owners = subagentOwners(turns)
      const usage = this.headProjectionUsage()
      const patch = this.d.ui.journalPatch(after, usage)
      const replace = async (): Promise<CoreUIProjectionUpdate> => {
        const timeline = await this.d.ui.view({ ...opts, usage })
        for (const turn of timeline.turns) embedChildTraces(turn, owners, traces)
        return { kind: 'replace', timeline }
      }
      if (!patch) return replace()
      // A child's rows are not parent events, so its owner turn is sent again to every baseline
      // that may predate the last change seen, in addition to the turns the journal changed.
      const listed = new Set(
        patch.turnChanges.map((change) => (change.op === 'remove' ? change.id : change.turn.id)),
      )
      const stale = new Set<string>()
      for (const [key, trace] of traces) {
        const owner = owners.get(key)
        if (trace && owner && after <= trace.changedAtParentSeq && !listed.has(owner.turnId))
          stale.add(owner.turnId)
      }
      const removals = patch.turnChanges.filter((change) => change.op === 'remove')
      const upserts = patch.turnChanges.filter((change) => change.op === 'upsert')
      for (const change of upserts) embedChildTraces(change.turn, owners, traces)
      // Past one projection page of re-sent turns (e.g. right after an opening folded many children
      // at its own head), a replacement lets the client reopen within a budget instead.
      let resent = 0
      for (const [index, turn] of turns.entries()) {
        if (!stale.has(turn.id)) continue
        const copy = structuredClone(turn)
        embedChildTraces(copy, owners, traces)
        resent += encoder.encode(JSON.stringify(copy)).byteLength
        if (resent > UI_PROJECTION_DEFAULT_MAX_BYTES) return replace()
        upserts.push({ op: 'upsert', index, turn: copy })
      }
      upserts.sort((a, b) => a.index - b.index)
      return filledPatch({ ...patch, turnChanges: [...removals, ...upserts] })
    }).then((update) =>
      update.kind === 'patch'
        ? { ...update, patch: { ...update.patch, yolo: this.yolo } }
        : { ...update, timeline: { ...update.timeline, yolo: this.yolo } },
    )
  }

  projectUIOpening(
    opts: Omit<UIOptions, 'sessionKey' | 'upto' | 'lane'> & {
      maxNodes?: number
      maxBytes?: number
    } = {},
  ): Promise<CoreUIOpeningResult> {
    opts = this.withSlots(opts)
    const maxNodes = opts.maxNodes ?? UI_OPENING_DEFAULT_MAX_NODES
    const maxBytes = opts.maxBytes ?? UI_PROJECTION_DEFAULT_MAX_BYTES
    if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1)
      return Promise.reject(new CoreError('E_ENVELOPE', 'invalid UI opening bounds'))
    return this.exclusively(async () => {
      this.guardProjection()
      const web = opts.surface === 'web'
      if (this.d.ui.complete && this.d.ui.upto === this.lastSeq) {
        const usage = this.headProjectionUsage()
        if (!web) return this.d.ui.opening({ ...opts, maxNodes, maxBytes, usage })
        const traces = await this.probeChildren(this.d.ui.turnList)
        const embed = webTurns(subagentOwners(this.d.ui.turnList), traces)
        const opening = await this.d.ui.opening({
          ...opts,
          maxNodes,
          maxBytes,
          usage,
          turnBytes: embed.bytes,
        })
        return {
          ...opening,
          timeline: { ...opening.timeline, turns: opening.timeline.turns.map(embed.take) },
        }
      }

      const head = this.lastSeq
      const full = await this.projectHistoricalUI(head, opts, !web)
      const embed = web
        ? webTurns(subagentOwners(full.turns), await this.probeChildren(full.turns))
        : undefined
      const page = boundedTimelinePage(
        full.nodes,
        full.nodes.length,
        maxNodes,
        maxBytes,
        embed && turnCharge(full.turns, embed.bytes),
      )
      const turns = turnsForNodes(full.turns, page.nodes)
      return {
        timeline: { ...full, nodes: page.nodes, turns: embed ? turns.map(embed.take) : turns },
        hasEarlier: page.hasEarlier,
        startIndex: page.startIndex,
        totalNodes: page.totalNodes,
      }
    }).then((opening) => ({ ...opening, timeline: { ...opening.timeline, yolo: this.yolo } }))
  }

  projectUIHistory(
    cut: Seq,
    beforeIndex: number,
    opts: Omit<UIOptions, 'sessionKey' | 'upto' | 'lane'> & {
      limit?: number
      maxBytes?: number
    } = {},
  ): Promise<CoreUIHistoryPage> {
    opts = this.withSlots(opts)
    const limit = opts.limit ?? UI_HISTORY_DEFAULT_LIMIT
    const maxBytes = opts.maxBytes ?? UI_PROJECTION_DEFAULT_MAX_BYTES
    if (
      !Number.isSafeInteger(cut) ||
      cut < 0 ||
      cut > this.lastSeq ||
      !Number.isSafeInteger(beforeIndex) ||
      beforeIndex < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1
    )
      return Promise.reject(new CoreError('E_ENVELOPE', 'invalid UI history bounds'))
    return this.exclusively(async () => {
      this.guardProjection()
      const web = opts.surface === 'web'
      const live = () => this.d.ui.complete && cut === this.lastSeq && this.d.ui.upto === cut
      if (live()) {
        const traces = web ? await this.probeChildren(this.d.ui.turnList) : undefined
        if (live()) {
          const embed = traces && webTurns(subagentOwners(this.d.ui.turnList), traces)
          const page = await fillInlinePage(
            this.d.ui.history(cut, beforeIndex, limit, maxBytes, embed?.bytes),
            opts,
            limit,
            maxBytes,
            embed && turnCharge(this.d.ui.turnList, embed.bytes),
          )
          if (beforeIndex > page.totalNodes)
            throw new CoreError('E_ENVELOPE', 'UI history cursor is outside the captured timeline')
          const turns = turnsForNodes(page.turns, page.nodes, false)
          return { ...page, turns: embed ? turns.map(embed.take) : turns }
        }
      }

      const full = await this.projectHistoricalUI(cut, opts, !web)
      if (beforeIndex > full.nodes.length)
        throw new CoreError('E_ENVELOPE', 'UI history cursor is outside the captured timeline')
      const embed = web
        ? webTurns(subagentOwners(full.turns), await this.probeChildren(full.turns))
        : undefined
      const page = boundedTimelinePage(
        full.nodes,
        beforeIndex,
        limit,
        maxBytes,
        embed && turnCharge(full.turns, embed.bytes),
      )
      const turns = turnsForNodes(full.turns, page.nodes, false)
      return {
        sessionId: this.key,
        cut,
        ...page,
        turns: embed ? turns.map(embed.take) : turns,
      }
    })
  }

  /**
   * Every projection of this session runs alone: a child probe and the result it feeds are one
   * step, so a change one call observes is either in another call's result or recorded before that
   * call's baseline could pass it. There is no deadline: a storage read that never settles holds
   * every later projection of this session, as it would hold the call itself.
   */
  private exclusively<T>(run: () => Promise<T>): Promise<T> {
    const result = this.projectionTail.then(run)
    this.projectionTail = quietly(result)
    return result
  }

  /** Resolves every child the turns name through the cache; each call records the parent head. */
  private async probeChildren(turns: readonly UITurn[]): Promise<Map<string, ChildTrace | undefined>> {
    const cache = this.childTraces()
    const keys = [...subagentOwners(turns).keys()]
    const found = await Promise.all(keys.map((key) => cache?.resolve(key, this.lastSeq)))
    return new Map(keys.map((key, index) => [key, found[index]]))
  }

  private guardProjection(): void {
    // A history that failed verification is refused as such, so a client can say why.
    this.d.log.sealCheck()
    if (this.closingOrClosed || this.d.log.isClosed) throw new CoreError('E_CLOSED', 'session closed')
  }

  private primaryModelSettings() {
    const thinking = this.preset.model.thinking.primary
    const contextWindow = this.preset.model.contextWindow?.primary
    return {
      ...(thinking === undefined ? {} : { thinking }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
    }
  }

  private headProjectionUsage() {
    const target = resolveModel(this, 'primary')
    const model = this.d.provider
      .models()
      .find((entry) => entry.route === target.route && entry.id === target.model)
    return this.d.ui.usage({
      route: target.route,
      model: {
        ...model,
        id: target.model,
        contextWindow: contextWindowFor(this, target.route, target.model),
      },
      settings: this.primaryModelSettings(),
      thinking: this.preset.model.thinking.primary ?? 'off',
      autoCompact: this.preset.compaction.enabled,
      ...this.compactAt(contextWindowFor(this, target.route, target.model)),
    })
  }

  /** Where threshold compaction fires (compaction.ts's `window - reserve`), for the usage gauge. */
  private compactAt(contextWindow: number): { compactAt?: number } {
    if (!this.preset.compaction.enabled) return {}
    return { compactAt: contextWindow - compactionSettingsFor(this, contextWindow).reserveTokens }
  }

  private async projectHistoricalUI(
    cut: Seq,
    opts: Omit<UIOptions, 'sessionKey' | 'upto' | 'lane'>,
    children = true,
  ): Promise<CoreUITimeline> {
    const events: Event[] = []
    let fromSeq = 1
    while (fromSeq <= cut) {
      const page = await this.d.log.scan({ fromSeq, toSeq: cut, limit: SCAN_PAGE_MAX })
      if (page.length === 0)
        throw new CoreError('E_STORAGE_FAULT', 'UI projection scan ended before its captured cut', {
          fromSeq,
          cut,
        })
      for (const event of page) {
        if (event.seq !== fromSeq)
          throw new CoreError('E_STORAGE_FAULT', 'UI projection scan returned a non-contiguous ledger', {
            expectedSeq: fromSeq,
            actualSeq: event.seq,
            cut,
          })
        events.push(event)
        fromSeq += 1
      }
    }
    // The register holds only the head's program counter, so it speaks for the cut only while no
    // commit has moved the head past it; any earlier cut shows the running operation coarsely.
    const op = cut === this.d.log.lastSeq ? currentOp(this.d.log, this.lane) : undefined
    const target = resolveModel(this, 'primary')
    const model = this.d.provider
      .models()
      .find((entry) => entry.route === target.route && entry.id === target.model)
    const usage = projectUsage({
      events,
      upto: cut,
      lane: this.lane,
      lanes: [MAINTENANCE_LANE],
      route: target.route,
      model: {
        ...model,
        id: target.model,
        contextWindow: contextWindowFor(this, target.route, target.model),
      },
      settings: this.primaryModelSettings(),
      thinking: this.preset.model.thinking.primary ?? 'off',
      contextTokens: contextTokensAtCut(events, this.lane, cut),
      autoCompact: this.preset.compaction.enabled,
      ...this.compactAt(contextWindowFor(this, target.route, target.model)),
    })
    const timeline = await projectUI(events, {
      sessionKey: this.key,
      lane: this.lane,
      upto: cut,
      ...opts,
      usage,
      ...(op === undefined ? {} : { op }),
    })
    return children ? this.withChildTraces(timeline) : timeline
  }

  private async withChildTraces(timeline: CoreUITimeline): Promise<CoreUITimeline> {
    if (collectSubagentKeys(timeline.turns).length === 0) return timeline
    const totals = timeline.turns[0]?.usage.totals ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    }
    const cache = this.childTraces()
    const head = this.lastSeq
    const load = async (childKey: string) => {
      const found = await cache?.resolve(childKey, head)
      return found ? structuredClone(found.spans as UISpan[]) : undefined
    }
    await attachChildTraces(timeline.turns, load, totals)
    return timeline
  }

  private childTraces(): ChildTraceCache | undefined {
    this.childTraceCache ??= createChildTraceCache(this.key, this.d.log.storage)
    return this.childTraceCache
  }
  exportRlaf = (range: RlafRange = {}) => exportVerifiedRlaf(this.d.log, range)
  pendingEffects(): EffectTree {
    return effectTree(this.state, this.lane)
  }
  private closePromise: Promise<void> | undefined

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    revokeChildLifecycle(this, 'closed')
    this.d.log.cancelHistoryVerification()
    const revocation = this.preparePermissionRevocation()
    void revocation.catch(() => undefined)
    this.authorization.detach()
    this.decisions.detach()
    const draining = this.activeWork.size > 0
    unbindChildFactory(this.key)
    this.listeners.cancelled.emit()
    this.executePermits.close()
    this.ac.abort()
    this.loopChildren?.cancel()
    this.closePromise = Promise.resolve().then(async () => {
      const failures: unknown[] = []
      const attempt = collectCloseFailures(failures)
      await attempt(() => revocation)
      await attempt(() => persistChildLifecycleStop(this, { preserveRetained: true }))
      await attempt(() => this.loopDriver?.cancel())
      await Promise.all(this.runtimeInstances.map((instance) => attempt(() => instance.runtime.cancel())))
      await attempt(() => this.loopChildren?.close())
      await attempt(() => this.d.children.dispose?.())
      // Keep hooks, log and lease alive while producers settle effects and final checkpoints. Work
      // that ignores its cancellation is left behind: it must not hold the log and the lease open.
      // Maintenance calls run outside any turn and have their own drain, within the same bound.
      await Promise.all([attempt(() => drainMaintenance(this)), drainClosingWork(this, this.activeWork)])
      await attempt(() => this.loopDriver?.dispose())
      await Promise.all(this.runtimeInstances.map((instance) => attempt(() => instance.runtime.dispose())))
      if (this.loopContext) disposeLoopContext(this.loopContext)
      // An inactive ledger continuation remains resumable after releasing its writer.
      if (draining && this.op())
        await attempt(async () => {
          if (!(await this.controls.paused())) await finishAborted(this)
        })
      await attempt(() => this.hooks.shutdown?.())
      await attempt(() => this.d.memory?.close?.())
      await attempt(() => this.d.log.close())
      await this.d.workspaceLease?.close().catch((error: unknown) => failures.push(error))
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'session close failed')
      forgetIdleChild(this)
    })
    this.closePromise = this.closePromise.finally(() => this.listeners.closed.emit())
    return this.closePromise
  }
}
