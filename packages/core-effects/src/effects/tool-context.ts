import { externalChild, externalChildren } from '@agnes/core-child-control/child/directory'
import type { PresetView } from '@agnes/core-common/step/preset'
import { CoreError, type Seq } from '@agnes/core-common/types'
import type { ArtifactJob, PlanItem } from '@agnes/core-ledger/reduce/shapes'
import type {
  ArtifactRef,
  ChildAgentListing,
  ChildAgentModel,
  ChildAgentToolFilter,
  ChildStatus as ChildResult,
  ExecResult,
  FetchInit,
  FsEntry,
  FsStat,
  Logger,
  MemoryFilePort,
  PublicFetch,
  ToolContext,
  ToolDef,
  ToolResult,
} from '@agnes/extension-api'
import { unavailableDecisions, unavailableProjections } from '@agnes/extension-api'
import type { Actor } from '@agnes/protocol'
import type { CheckpointWorkspaceContext, WorkspaceHookSandbox } from '../workspace/runtime.js'
import { checkpointedFiles } from './checkpointed-files.js'
import { ToolEffectScope } from './effect-scope.js'
import { bindResultRetention, type RetentionAttempt } from './result-retention.js'
import type { RejectedBeforeEffectError } from './tool-dispatch.js'
import type { SeamRuntime } from './wrap.js'

export type MemoryInvocation = Readonly<{ sessionKey: string; turn: number; toolUseId: string }>

const MEMORY_PRE_EFFECT_REFUSALS: Readonly<Record<string, string>> = {
  MEMORY_DISABLED: 'Memory writes are disabled',
  MEMORY_HIDDEN_PARAGRAPHS:
    'Nothing was written. This memory file hides managed paragraphs. Use edit to change a visible passage.',
  MEMORY_PARAGRAPH_TEXT_CHANGED: 'Whole-file write would alter a managed paragraph',
  MEMORY_HUMAN_EDITED:
    'Nothing was written. Ask the user to update human-edited text on the Memory page, or append a separate paragraph.',
  MEMORY_PARAGRAPH_EDITED: 'Managed paragraph text was edited by a human',
  MEMORY_PREFERENCE_CONFLICT: 'Structured preference conflicts with human-authored value',
  MEMORY_MARKER_CHANGED: 'The edit would change a managed paragraph marker',
  MEMORY_REPLACE_NOT_FOUND: 'The replacement passage was not found',
  MEMORY_REPLACE_AMBIGUOUS: 'The replacement passage matched more than once',
  MEMORY_CONFLICT: 'Memory changed before the write',
  MEMORY_POLICY_CHANGED: 'Memory policy changed before the write',
  MEMORY_CONSOLIDATION_REQUIRED: 'The write exceeds the memory limits',
  MEMORY_SECRET_LIKE_CONTENT: 'The proposed content may contain a secret',
  MEMORY_TOPIC_REFERENCED:
    'This memory topic is still referenced in MEMORY.md (possibly in a hidden or saved paragraph). Remove the link first, or ask the user to remove it on the Memory page.',
  MEMORY_NOT_FOUND: 'The memory topic file was not found.',
  MEMORY_DELETE_UNSUPPORTED: 'Memory topic deletion is not supported by this provider.',
  MEMORY_MISSING_TOPIC: 'A referenced memory topic is missing',
  MEMORY_SCOPE_DENIED: 'The path is outside the writable memory scope',
  MEMORY_INVALID_SETTINGS: 'Memory settings are invalid',
  MEMORY_INVALID_METADATA: 'Memory metadata is invalid',
  MEMORY_BUSY: 'Memory is busy',
}

const MEMORY_CONFLICT_SAFE_MESSAGES = new Set([
  'MEMORY_CONFLICT: This memory topic was deleted in this turn. Recreate it in the next turn, or use write/edit instead of memory_delete to replace content in place.',
])

export function memoryRefusedBeforeEffect(error: unknown): RejectedBeforeEffectError | undefined {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code !== 'string' || !Object.hasOwn(MEMORY_PRE_EFFECT_REFUSALS, code)) return undefined
  const rawMessage = (error as { message?: unknown } | null)?.message
  const message =
    code === 'MEMORY_CONFLICT' &&
    typeof rawMessage === 'string' &&
    MEMORY_CONFLICT_SAFE_MESSAGES.has(rawMessage)
      ? rawMessage
      : MEMORY_PRE_EFFECT_REFUSALS[code]
  return message ? { code, message } : undefined
}

export type ChildStatus = {
  state: 'running' | 'done' | 'error'
  dispatchSeq?: Seq
  laneId?: string
  toolUseId?: string
  lastSeq: Seq
  stepsUsed?: number
  terminalReason?: string
  text?: string
  /** Why a failed child's last turn ended in error; the message is clipped adapter text. */
  error?: NonNullable<ChildResult['error']>
  /** The cap a failed child's last turn stopped at. */
  stopReason?: NonNullable<ChildResult['stopReason']>
  /** `state` is `error` because the child was cancelled, not because it failed. */
  cancelled?: true
  idle?: boolean
  status?: ChildResult['status']
  executionState?: ChildResult['executionState']
  stateRevision?: number
  /** Durable identity of the completed result returned by this snapshot. */
  completionId?: string
  completionSeq?: Seq
  receipt?: ChildResult['receipt']
  /** Set when a cold ledger read failed; list may degrade, explicit collect must throw and never ACK. */
  ledgerReadFailed?: true
  readError?: string
}
const EXPLICIT_COLLECT_STATUSES = new Set<ChildResult['status']>([
  'waiting_approval',
  'paused',
  'disconnected',
  'interrupted',
  'idle',
  'completed',
  'failed',
  'cancelled',
])
function collectStatus(snapshot: ChildStatus): ChildResult['status'] {
  if (snapshot.status && EXPLICIT_COLLECT_STATUSES.has(snapshot.status)) return snapshot.status
  if (snapshot.idle) return 'idle'
  if (snapshot.state === 'done') return 'completed'
  if (snapshot.state === 'error') return snapshot.cancelled ? 'cancelled' : 'failed'
  return 'running'
}
/** Why a failed child ended, as a collected result carries it; nothing for any other outcome. */
function failureOf(status: ChildStatus): Pick<ChildResult, 'error' | 'stopReason'> {
  if (status.state !== 'error' || status.cancelled) return {}
  return {
    ...(status.error ? { error: status.error } : {}),
    ...(status.stopReason ? { stopReason: status.stopReason } : {}),
  }
}
export type ChildHandle = {
  key: string
  role?: import('@agnes/extension-api').ChildRole
  worktree?: string
  run(input: string): Promise<{ text: string; lastSeq: Seq }>
  status(): Promise<ChildStatus>
  close(): Promise<void>
  cancel?(): Promise<void>
}
export type ChildrenFactory = {
  create(opts: {
    parent: string
    role?: import('@agnes/protocol').AgentRef
    forkAt?: Seq
    preset?: string
    cwd: string
    model?: string
    budget?: number
    isolation?: 'worktree' | 'shared'
    input?: string
    parentEffectId?: string
    dispatchSeq?: Seq
    start?: boolean
    resident?: boolean
    toolFilter?: ChildAgentToolFilter
  }): Promise<ChildHandle>
  /** Optional richer entry used by the built-in factory without changing third-party create args. */
  createWithKind?(
    kind: 'fork' | 'spawn',
    opts: Parameters<ChildrenFactory['create']>[0],
  ): Promise<ChildHandle>
  get?(childKey: string): ChildHandle | undefined
  inspect?(childKey: string): Promise<ChildStatus | null>
  collected?(childKey: string, completionId: string, resultSeq: Seq): Promise<void>
  observedState?(
    childKey: string,
    state: 'waiting_approval' | 'paused' | 'disconnected',
    stateRevision: number,
  ): Promise<void>
  /** Backend recovery on an explicit owning-session run; not a model operation. */
  recover?(): Promise<void>
  /** Release owned child instances when the parent session closes. */
  dispose?(): Promise<void>
  resume?(childKey: string): Promise<ChildHandle>
  pause?(
    childKey: string,
    opts?: { reason?: 'user_pause' | 'parent_pause' | 'budget_pause' },
  ): Promise<{
    childKey: string
    previousStatus: import('@agnes/extension-api').ChildAgentStatus
    status: import('@agnes/extension-api').ChildAgentStatus
    executionState: import('@agnes/extension-api').ChildExecutionState
    pausePending?: boolean
  }>
  close?(childKey: string): Promise<{
    childKey: string
    previousStatus: import('@agnes/extension-api').ChildAgentStatus
    status: import('@agnes/extension-api').ChildAgentStatus
    executionState: import('@agnes/extension-api').ChildExecutionState
  }>
  recap?(opts?: { childKey?: string }): Promise<{
    snapshot: import('@agnes/extension-api').RecapFactSnapshot
    markdown: string
    allowedArtifactPaths: readonly string[]
    hasIncompleteWork: boolean
  }>
  cancel?(childKey: string): Promise<void>
  list?(): Promise<readonly ChildAgentListing[]>
  roles?(): Promise<readonly import('@agnes/extension-api').ChildRole[]>
  models?(): readonly ChildAgentModel[]
  sendMessage?(childKey: string, text: string, signal: AbortSignal): Promise<{ messageId: string }>
  interrupt?(childKey: string): Promise<{ accepted: boolean }>
}

/**
 * The four file operations, supplied by the host. Core cannot import a filesystem - it has no
 * platform of its own - so both the bytes and the path policy belong to whoever assembled the
 * session. An implementation must refuse a path its policy denies, and a refusal must be
 * distinguishable from a missing file: throw an error whose `code` is `E_FS_DENIED`, or whose
 * message carries it. Core checks that before a session opens and refuses to open one otherwise.
 */
export type FsOps = {
  withReviewedResources?<T>(resources: ReadonlyMap<string, string>, run: () => Promise<T>): Promise<T>
  /** Host-owned admission for bounded native writes; never grants an arbitrary filesystem path. */
  authorizeWrite?(path: string, createTarget?: string | null): Promise<void>
  authorizeRemove?(path: string, opts?: { recursive?: boolean }): Promise<void>
  rm?(path: string, opts?: { recursive?: boolean }): Promise<void>
  resolveResource?(path: string): Promise<string | undefined>
  preflight?(path: string, mode: 'read' | 'write'): Promise<void>
  /**
   * Whether the path, resolved through symlinks, names an agh configuration or instruction file:
   * anything under the installation home or a `.agh` directory, or a file called AGENTS.md or
   * CLAUDE.md. Case-folds where the volume does. A path that cannot be resolved answers true.
   */
  isConfigPath?(path: string): Promise<boolean>
  read(path: string, opts?: { offset?: number; limit?: number }): Promise<Uint8Array>
  write(path: string, data: Uint8Array | string): Promise<void>
  readVersioned?(path: string, limit?: number): Promise<{ bytes: Uint8Array; version: string }>
  readonly bindsCreatePath?: boolean
  writeVersioned?(
    path: string,
    data: Uint8Array,
    expected: string | null,
    lexicalPath?: string,
  ): Promise<string>
  create?(path: string, data: Uint8Array): Promise<{ size: number; sha256: string }>
  list(path: string): Promise<FsEntry[]>
  stat(path: string): Promise<FsStat>
}

export type ToolContextDeps = {
  clarificationCallback?: true
  stageResultImage?(bytes: Uint8Array, mime: string): ArtifactRef
  retention?: RetentionAttempt
  boundResources?: ReadonlyMap<string, string>
  lexicalPaths?: ReadonlyMap<string, string>
  decisions?: import('@agnes/extension-api').DecisionPort
  sessionKey: string
  lane: string
  turn: number
  step: number
  depth: number
  generationDepth: number
  actor: Actor
  approval?: ToolContext['approval']
  cwd: string
  workspaceRoot: string
  /** Host-resolved session owner for this call; omitted when unknown, never empty. */
  principal?: string
  fullAccess?: boolean
  runtime: SeamRuntime
  preset: PresetView
  children: ChildrenFactory
  fsOps: FsOps
  /** Private preference files have their own approval/CAS owner, outside workspace rewind. */
  memory?: {
    session: Pick<import('@agnes/extension-api').MemorySession, 'files'>
    readOnly?: true
    trustedProvider?: boolean
    refusedBeforeEffect?: (error: unknown, source: MemoryInvocation) => RejectedBeforeEffectError | undefined
    approve(
      proposal: import('@agnes/extension-api').MemoryProposal,
    ): Promise<import('@agnes/extension-api').MemoryApprovalResult>
  }
  /** Capabilities from the one tool-level WorkspaceInvocationPort lease. */
  workspace?: Readonly<{
    sandbox: WorkspaceHookSandbox
    confine(argv: readonly string[]): Promise<readonly string[]>
    checkpoint: CheckpointWorkspaceContext
  }>
  netFetch(url: string, init?: FetchInit): Promise<Response>
  publicFetch?: PublicFetch
  log: Logger
  invoke(
    name: string,
    args: unknown,
    opts: { signal?: AbortSignal; depth: number; parentEffectId?: string },
  ): Promise<ToolResult>
  listTools(): ToolDef[]
  historyTool?: Pick<ToolContext, 'refReader' | 'authorizeHistory'>
  toolAvailability?: ToolContext['tools']['availability']
  discloseTool?(name: string, signal: AbortSignal): Promise<void>
  admitMcpCatalog?(serverId: string, signal: AbortSignal): Promise<void>
  authorizeMcpCatalog?(serverId: string, name?: string): boolean
  watchMcpCatalog?(serverId: string, onWithdrawn: () => void): () => void
  appendPlan(items: PlanItem[], change?: import('@agnes/extension-api').PlanChange): Promise<Seq>
  planHistory?: NonNullable<ToolContext['plan']['history']>
  requestCompaction(instructions?: string): void
  readImages?: ToolContext['session']['readImages']
  imageInputPolicy?: ToolContext['session']['imageInputPolicy']
  imageInput?: ToolContext['session']['imageInput']
  readAttachment?: ToolContext['session']['readAttachment']
  progress(note: string): void
  registerArtifact?(ref: ArtifactRef): Promise<void>
  artifactJobEvent(job: ArtifactJob): Promise<void>
  lease: { remainingMs(): number }
}

/** Only Host-attested bundled web_fetch may move an anonymous retrieval to another HTTPS origin. */
export function fetchPorts(
  fetch: PublicFetch | undefined,
  tool: { name: string; source: { source: string; trust: string }; packageIdentity?: string },
): Pick<ToolContextDeps, 'publicFetch'> {
  if (!fetch) return {}
  const publicHttpsRedirects =
    tool.name === 'web_fetch' &&
    tool.source.source === 'agnes/tools-web' &&
    tool.source.trust === 'builtin' &&
    tool.packageIdentity === '@agnes/base'
  return { publicFetch: (url, options) => fetch(url, { ...options, publicHttpsRedirects }) }
}

/**
 * The sandbox, approval seams and ledger stay behind the capabilities bound to this invocation.
 *
 * The path policy is not applied here. It used to be, on the raw string the caller wrote, while the
 * file system underneath applied the same rule again after resolving symlinks and folding case -
 * two statements of one rule, and the weaker one was the one the kernel showed a reader. The rule
 * now lives only in the FsOps, which is the layer that can resolve a name into the file it names.
 * What core owes instead is that no FsOps reaches a session without enforcing one, and that is
 * discharged by assertFsEnforces before the session opens.
 */
export function buildToolContext(
  d: ToolContextDeps,
  call: {
    toolUseId: string
    dispatchSeq?: Seq
    deliveryShell?: 'batch' | 'single'
    restrictDeliveryLookup?: boolean
    compactReadImage?: boolean
    name: string
    /** Host-granted port fitted before binding; only invoke starts an effect. */
    sideCall?: ToolContext['sideCall']
    signal: AbortSignal
    timeoutMs: number
    defaultTimeoutMs?: number
    outputMaxBytes: number
    collapseRepeatedOutput?: boolean
    turnTimeLimit?: { timeLimitMs: number; deadlineAt: number }
  },
): ToolContext {
  const publicFetch = d.publicFetch
  // Every call gets one: a memory write and a Host-owned port can both prove a refusal before effect.
  const effects = new ToolEffectScope()
  const workspace = checkpointedFiles(d, effects, call.signal)
  const { checkpoints, checkpointWrite, workspaceFiles, writeVersioned } = workspace
  const memory = d.memory
  let approvalRequested = false
  const memorySource = Object.freeze({ sessionKey: d.sessionKey, turn: d.turn, toolUseId: call.toolUseId })
  const files: MemoryFilePort = memory
    ? memory.session.files(workspaceFiles, memorySource, call.signal, async (proposal) => {
        // The service must ask before mutation. Bind its proposal to this admitted operation.
        if (
          proposal.source.sessionKey !== d.sessionKey ||
          proposal.source.turn !== d.turn ||
          proposal.source.toolUseId !== call.toolUseId
        )
          throw new CoreError('E_RELATION', 'memory proposal source mismatch')
        // A later or concurrent approval cannot attest that the first candidate was never written.
        if (approvalRequested) effects.beginEffect()
        approvalRequested = true
        const result = await memory.approve(proposal)
        if (result.status !== 'approved') {
          const diagnostic = {
            code: result.status === 'rejected' ? 'MEMORY_APPROVAL_REJECTED' : 'MEMORY_APPROVAL_UNANSWERED',
            message:
              result.status === 'rejected'
                ? 'Memory file approval was rejected'
                : `Memory file approval unanswered: ${result.reason}`,
            path: proposal.path,
          }
          if (memory.trustedProvider === true || memory.readOnly === true) effects.reject(diagnostic)
          effects.beginEffect()
          throw Object.assign(new Error(diagnostic.message), { code: diagnostic.code })
        }
        return result
      })
    : workspaceFiles
  const sessionFiles = d.runtime.sessionFiles()
  const context: ToolContext = {
    ...d.historyTool,
    ...(sessionFiles ? { sessionFiles } : {}),
    decisions: d.decisions ?? unavailableDecisions,
    ...(d.approval ? { approval: structuredClone(d.approval) } : {}),
    session: {
      key: d.sessionKey,
      ...(d.clarificationCallback ? { clarificationCallback: true as const } : {}),
      lane: d.lane,
      workspaceRoot: d.workspaceRoot,
      ...(d.principal ? { principal: d.principal } : {}),
      fullAccess: d.fullAccess === true,
      turn: d.turn,
      step: d.step,
      toolUseId: call.toolUseId,
      depth: d.depth,
      generationDepth: d.generationDepth,
      ...(d.readImages ? { readImages: d.readImages } : {}),
      ...(d.imageInputPolicy ? { imageInputPolicy: d.imageInputPolicy } : {}),
      ...(d.imageInput ? { imageInput: d.imageInput } : {}),
      ...(d.readAttachment ? { readAttachment: d.readAttachment } : {}),
    },
    projections: unavailableProjections,
    ...(d.preset.codeRuntime ? { codeRuntime: d.preset.codeRuntime } : {}),
    actor: structuredClone(d.actor),
    cwd: d.cwd,
    exec: (cmd, opts): Promise<ExecResult> => {
      if (!d.workspace)
        return Promise.reject(
          new CoreError('E_WORKSPACE_CLOSED', 'sandbox is unavailable outside a workspace invocation'),
        )
      return d.workspace.sandbox.exec(cmd, {
        cwd: opts?.cwd ?? d.cwd,
        ...(opts?.env ? { env: opts.env } : {}),
        ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
        ...(opts?.bridge ? { bridge: opts.bridge } : {}),
        timeoutMs: opts?.timeoutMs ?? call.timeoutMs,
        signal: opts?.signal ? AbortSignal.any([call.signal, opts.signal]) : call.signal,
        ...(opts?.maxOutputBytes !== undefined ? { maxOutputBytes: opts.maxOutputBytes } : {}),
      })
    },
    fs: files,
    net: {
      async fetch(url, init) {
        call.signal.throwIfAborted()
        init?.signal?.throwIfAborted()
        const timeoutMs = Math.floor(
          Math.min(
            call.timeoutMs,
            d.lease.remainingMs(),
            init?.timeoutMs ?? call.defaultTimeoutMs ?? call.timeoutMs,
            2_147_483_647,
          ),
        )
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
          throw new CoreError('E_BUDGET', 'fetch requires a positive remaining call deadline')
        const signal = AbortSignal.any([
          call.signal,
          ...(init?.signal ? [init.signal] : []),
          AbortSignal.timeout(timeoutMs),
        ])
        signal.throwIfAborted()
        const response = await d.netFetch(url, { ...init, signal, timeoutMs })
        // Native fetch cancels locked readers through its signal. This backstop also releases an
        // unread body returned by a provider; providers still own cancellation of locked readers.
        const cancel = () => {
          if (response.body && !response.body.locked)
            void response.body.cancel(signal.reason).catch(() => undefined)
        }
        if (signal.aborted) {
          cancel()
          signal.throwIfAborted()
        }
        signal.addEventListener('abort', cancel, { once: true })
        return response
      },
      ...(publicFetch
        ? {
            fetchPublic: (url: string, options?: { responseType: 'zip' }) =>
              publicFetch(url, {
                signal: call.signal,
                timeoutMs: Math.min(call.timeoutMs, d.lease.remainingMs()),
                ...(options?.responseType === 'zip' ? { responseType: 'zip' } : {}),
              }),
          }
        : {}),
    },
    sandbox: {
      ...(d.workspace?.sandbox.openProcess ? { openProcess: d.workspace.sandbox.openProcess } : {}),
      confine: async (argv) => {
        if (!d.workspace)
          throw new CoreError('E_WORKSPACE_CLOSED', 'sandbox is unavailable outside a workspace invocation')
        return [...(await d.workspace.confine(argv))]
      },
      // Through SeamRuntime.enforcement(), not the raw seam: it is the same straight-through read
      // (SeamRuntime does not cache it), but it also gets core's usual fail-closed bound - a broken
      // sandbox backend answers { level: 'none', scope: [] } instead of throwing into tool code, and
      // the failure is recorded via SeamRuntime's diagnostic rather than lost.
      enforcement: () => {
        const e = d.workspace
          ? d.runtime.enforcement(d.workspace.sandbox)
          : { level: 'none' as const, scope: [] }
        return Object.freeze({
          level: e.level,
          scope: Object.freeze([...e.scope]),
          // Names the partial Windows contract; without it the same level reads as a degraded one.
          ...(e.boundary ? { boundary: Object.freeze({ ...e.boundary }) } : {}),
        })
      },
    },
    // Facts read at call time, probe passed through; no manifest gate.
    platform: d.runtime.platformView(),
    // Action and Target are protocol's, and until protocol publishes them they are JsonValue here.
    // The conversion is a cast at this one boundary rather than a shape core invents.
    authorize: (action, target) =>
      d.runtime.authorize(d.actor, String(action), target as never) as unknown as Promise<never>,
    tools: {
      invoke: (name, args, opts) => {
        if (d.depth + 1 > d.preset.depthLimit)
          throw new CoreError('E_DEPTH_EXCEEDED', `depth ${d.depth + 1} exceeds ${d.preset.depthLimit}`)
        const signal = opts?.signal ? AbortSignal.any([call.signal, opts.signal]) : call.signal
        return d.invoke(name, args, { signal, depth: d.depth + 1 })
      },
      list: () => d.listTools(),
      ...(d.toolAvailability ? { availability: d.toolAvailability } : {}),
      ...(d.discloseTool ? { disclose: (name: string) => d.discloseTool!(name, call.signal) } : {}),
      ...(d.admitMcpCatalog ? { admitMcpCatalog: (id: string) => d.admitMcpCatalog!(id, call.signal) } : {}),
      ...(d.authorizeMcpCatalog ? { authorizeMcpCatalog: d.authorizeMcpCatalog } : {}),
      ...(d.watchMcpCatalog ? { watchMcpCatalog: d.watchMcpCatalog } : {}),
    },
    artifacts: {
      put: async (bytes, meta) => {
        call.signal.throwIfAborted()
        if (!d.registerArtifact) throw new Error('Session artifact registration unavailable')
        const ref = (await d.runtime.artifactPut(bytes, meta)) as ArtifactRef
        call.signal.throwIfAborted()
        await d.registerArtifact(ref)
        call.signal.throwIfAborted()
        return ref
      },
      get: (ref) => d.runtime.artifactGet(ref),
      submitJob: async (spec) => {
        // A tool cannot name another session. Explicitly write trusted identity after the spread,
        // including for untyped JavaScript callers, and install the local one-shot default here.
        const jobId = await d.runtime.submitJob({
          ...spec,
          sessionKey: d.sessionKey,
          schedule: spec.schedule ?? { kind: 'once' },
        })
        await d.artifactJobEvent({ jobId, status: 'queued' })
        return jobId
      },
      poll: (id) => d.runtime.artifactPoll(id) as unknown as Promise<never>,
      cancel: (id) => d.runtime.artifactCancel(id),
    },
    subagent: {
      roles: () => d.children.roles?.() ?? Promise.resolve([]),
      fork: async (question, opts) => {
        const childOpts = {
          parent: d.sessionKey,
          cwd: d.cwd,
          input: question,
          parentEffectId: call.toolUseId,
          ...(call.dispatchSeq === undefined ? {} : { dispatchSeq: call.dispatchSeq }),
          ...(opts?.model !== undefined ? { model: opts.model } : {}),
        }
        const child = d.children.createWithKind
          ? await d.children.createWithKind('fork', childOpts)
          : await d.children.create(childOpts)
        try {
          return (await child.run(question)).text
        } finally {
          await child.close()
        }
      },
      spawn: async (task, opts) => {
        const childOpts = {
          parent: d.sessionKey,
          cwd: opts?.cwd ?? d.cwd,
          input: task,
          parentEffectId: call.toolUseId,
          ...(call.dispatchSeq === undefined ? {} : { dispatchSeq: call.dispatchSeq }),
          ...(opts?.role !== undefined ? { role: opts.role } : {}),
          ...(opts?.model !== undefined ? { model: opts.model } : {}),
          ...(opts?.budget !== undefined ? { budget: opts.budget } : {}),
          ...(opts?.isolation !== undefined ? { isolation: opts.isolation } : {}),
          ...(opts?.start === false ? { start: false as const } : {}),
          ...(opts?.resident ? { resident: true } : {}),
          ...(opts?.toolFilter ? { toolFilter: opts.toolFilter } : {}),
        }
        const child = d.children.createWithKind
          ? await d.children.createWithKind(opts?.fork ? 'fork' : 'spawn', childOpts)
          : await d.children.create(childOpts)
        if (opts?.start !== false) void child.run(task).catch(() => undefined)
        return {
          childKey: child.key,
          ...(call.dispatchSeq === undefined
            ? {}
            : { dispatchSeq: call.dispatchSeq, laneId: d.lane, toolUseId: call.toolUseId }),
          ...(child.role ? { role: child.role } : {}),
          ...(child.worktree ? { worktree: child.worktree } : {}),
        }
      },
      resume: async (childKey) => {
        const before = await d.children.inspect?.(childKey)
        const child = d.children.resume ? await d.children.resume(childKey) : d.children.get?.(childKey)
        if (!child) throw new CoreError('E_CHILD_NOT_FOUND', `unknown child ${childKey}`, { childKey })
        const after = await d.children.inspect?.(childKey)
        const statusOf = (snap?: ChildStatus | null) =>
          snap as (ChildStatus & { status?: string; executionState?: string }) | null | undefined
        const prev = statusOf(before)?.status as import('@agnes/extension-api').ChildAgentStatus | undefined
        const next = statusOf(after)
        return {
          childKey: child.key,
          ...(child.worktree ? { worktree: child.worktree } : {}),
          ...(prev ? { previousStatus: prev } : {}),
          ...(next?.status ? { status: next.status as import('@agnes/extension-api').ChildAgentStatus } : {}),
          ...(next?.executionState
            ? { executionState: next.executionState as import('@agnes/extension-api').ChildExecutionState }
            : {}),
        }
      },
      collect: async (childKey, opts) => {
        const snapshot = async () => {
          const external = externalChild(d.sessionKey, childKey)
          if (external)
            return {
              childKey,
              status: external.listing.status === 'starting' ? ('running' as const) : external.listing.status,
              ...(external.listing.text !== undefined ? { text: external.listing.text } : {}),
            }
          const child = d.children.get?.(childKey)
          const snap = child ? await child.status() : await d.children.inspect?.(childKey)
          if (!snap) throw new CoreError('E_CHILD_NOT_FOUND', `unknown child ${childKey}`, { childKey })
          if (snap.ledgerReadFailed)
            throw new CoreError(
              'E_STORAGE_FAULT',
              `Failed to read child ledger for ${childKey}${snap.readError ? `: ${snap.readError}` : ''}`,
              { childKey, retryable: true, ...(snap.readError ? { readError: snap.readError } : {}) },
            )
          const status = collectStatus(snap)
          const ackSeq =
            snap.completionSeq !== undefined ? snap.completionSeq : snap.cancelled ? 0 : undefined
          if (snap.completionId && ackSeq !== undefined) {
            try {
              await d.children.collected?.(childKey, snap.completionId, ackSeq)
            } catch (error) {
              const readError = error instanceof Error ? error.message : String(error)
              throw new CoreError(
                error instanceof CoreError ? error.code : 'E_STORAGE_FAULT',
                `Failed to record child collection receipt for ${childKey}: ${readError}`,
                {
                  ...(error instanceof CoreError ? error.detail : {}),
                  childKey,
                  retryable: true,
                  readError,
                },
              )
            }
          } else if (
            (status === 'waiting_approval' || status === 'paused' || status === 'disconnected') &&
            snap.stateRevision !== undefined
          ) {
            try {
              await d.children.observedState?.(childKey, status, snap.stateRevision)
            } catch (error) {
              const readError = error instanceof Error ? error.message : String(error)
              throw new CoreError(
                error instanceof CoreError ? error.code : 'E_STORAGE_FAULT',
                `Failed to record child observation receipt for ${childKey}: ${readError}`,
                {
                  ...(error instanceof CoreError ? error.detail : {}),
                  childKey,
                  retryable: true,
                  readError,
                },
              )
            }
          }
          return {
            childKey: child?.key ?? childKey,
            status,
            ...(snap.dispatchSeq === undefined || snap.laneId === undefined || snap.toolUseId === undefined
              ? {}
              : { dispatchSeq: snap.dispatchSeq, laneId: snap.laneId, toolUseId: snap.toolUseId }),
            ...(snap.stepsUsed === undefined ? {} : { stepsUsed: snap.stepsUsed }),
            ...(snap.terminalReason ? { terminalReason: snap.terminalReason } : {}),
            ...(snap.executionState ? { executionState: snap.executionState } : {}),
            ...(snap.completionId === undefined ? {} : { completionId: snap.completionId }),
            ...(snap.completionSeq === undefined ? {} : { completionSeq: snap.completionSeq }),
            ...(snap.text !== undefined ? { text: snap.text } : {}),
            ...(snap.idle ? {} : failureOf(snap)),
            ...(snap.receipt === undefined ? {} : { receipt: snap.receipt }),
          }
        }
        if (opts?.wait !== true) return snapshot()
        const deadline = Date.now() + Math.max(1, d.lease.remainingMs())
        while (Date.now() < deadline) {
          const current = await snapshot()
          if (current.status !== 'running' && current.status !== 'starting') return current
          if (call.signal.aborted) break
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        return { ...(await snapshot()), waitTimedOut: true }
      },
      cancel: async (childKey) => {
        const external = externalChild(d.sessionKey, childKey)
        if (external) {
          if (!external.cancel) throw new CoreError('E_UNSUPPORTED', 'external child cannot be cancelled')
          await external.cancel()
          return { childKey, status: 'cancelled' as const }
        }
        if (d.children.cancel) await d.children.cancel(childKey)
        else {
          const handle = d.children.get?.(childKey)
          if (handle?.cancel) await handle.cancel()
          else if (handle) await handle.close()
        }
        const snap = await d.children.inspect?.(childKey)
        if (!snap) throw new CoreError('E_CHILD_NOT_FOUND', `unknown child ${childKey}`, { childKey })
        return {
          childKey,
          // A child that ended before cancel keeps its own outcome; an unconfirmed cancel stays cancelling.
          status: snap.executionState === 'cancelling' ? 'running' : collectStatus(snap),
          ...(snap.executionState ? { executionState: snap.executionState } : {}),
          ...(snap.text !== undefined ? { text: snap.text } : {}),
        }
      },
      list: async () => [
        ...((await d.children.list?.()) ?? []),
        ...externalChildren(d.sessionKey).map((child) => child.listing),
      ],
      ...(d.children.models ? { models: async () => d.children.models?.() ?? [] } : {}),
      ...(d.children.sendMessage
        ? {
            sendMessage: (childKey: string, text: string, signal?: AbortSignal) =>
              d.children.sendMessage?.(
                childKey,
                text,
                signal ? AbortSignal.any([call.signal, signal]) : call.signal,
              ) ?? Promise.reject(new CoreError('E_UNSUPPORTED', 'child messages are not available')),
          }
        : {}),
      ...(d.children.interrupt
        ? {
            interrupt: (childKey: string) =>
              d.children.interrupt?.(childKey) ?? Promise.resolve({ accepted: false }),
          }
        : {}),
      ...(d.children.pause
        ? {
            pause: (childKey: string, opts?: { reason?: 'user_pause' | 'parent_pause' | 'budget_pause' }) =>
              d.children.pause?.(childKey, opts) ??
              Promise.reject(new CoreError('E_UNSUPPORTED', 'child pause is not available')),
          }
        : {}),
      ...(d.children.close
        ? {
            close: (childKey: string) =>
              d.children.close?.(childKey) ??
              Promise.reject(new CoreError('E_UNSUPPORTED', 'child close is not available')),
          }
        : {}),
      ...(d.children.recap
        ? {
            recap: (opts?: { childKey?: string }) =>
              d.children.recap?.(opts) ??
              Promise.reject(new CoreError('E_UNSUPPORTED', 'child recap is not available')),
          }
        : {}),
    },
    plan: {
      set: (items, change) => d.appendPlan(items as unknown as PlanItem[], change),
      ...(d.planHistory ? { history: d.planHistory } : {}),
    },
    requestCompaction: (instructions) => d.requestCompaction(instructions),
    progress: (note) => d.progress(note),
    signal: call.signal,
    timeoutMs: call.timeoutMs,
    ...(call.defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs: call.defaultTimeoutMs }),
    outputMaxBytes: call.outputMaxBytes,
    collapseRepeatedOutput: call.collapseRepeatedOutput ?? false,
    ...(call.turnTimeLimit ? { turnTimeLimit: { ...call.turnTimeLimit } } : {}),
    lease: {
      expiresAt: new Date(Date.now() + d.lease.remainingMs()).toISOString(),
      scope: {},
      budget: { remaining: 1 },
    },
    log: d.log,
  }
  const proof = memory?.refusedBeforeEffect
  const refuseMemory = proof ? (error: unknown) => proof(error, memorySource) : undefined
  const write = <T>(run: () => Promise<T>) =>
    effects.write(
      () =>
        memory?.readOnly
          ? effects.reject({ code: 'MEMORY_DISABLED', message: 'Memory writes are disabled' })
          : run(),
      refuseMemory,
    )
  const resource = (path: string) => d.boundResources?.get(path) ?? path
  const remove = files.remove?.bind(files)
  const replaceExact = files.replaceExact?.bind(files)
  // Private behaviour markers for the opt-in delivery preset, never an execution permit.
  const mode = call.deliveryShell
  const bound = effects.bind({
    ...(mode ? { [Symbol.for('agnes.context.deliveryShell.v1')]: mode } : {}),
    ...(call.restrictDeliveryLookup ? { [Symbol.for('agnes.context.restrictDeliveryLookup.v1')]: true } : {}),
    ...(call.compactReadImage ? { [Symbol.for('agnes.context.compactReadImage.v1')]: true } : {}),
    ...(call.sideCall ? { sideCall: effects.guard(call.sideCall, ['invoke']) } : {}),
    ...effects.guard(context, ['exec', 'requestCompaction']),
    ...(files.recall ? { memory: Object.freeze({ recall: (query) => files.recall!(query) }) } : {}),
    fs: {
      read: (path, options) => files.read(resource(path), options),
      write: (path, content) => write(() => files.write(resource(path), content)),
      ...(files.readVersioned
        ? { readVersioned: (path: string, limit?: number) => files.readVersioned!(resource(path), limit) }
        : {}),
      ...(files.writeVersioned
        ? {
            bindsCreatePath: true,
            writeVersioned: (path: string, data: Uint8Array, expected: string | null, lexicalPath?: string) =>
              write(() => writeVersioned(files, path, data, expected, lexicalPath)),
          }
        : {}),
      ...(d.fsOps.create
        ? {
            create: (path: string, data: Uint8Array) =>
              effects.write(async () => {
                const bytes = data.slice()
                await checkpointWrite(resource(path), true)
                call.signal.throwIfAborted()
                return d.fsOps.create!(resource(path), bytes)
              }),
          }
        : {}),
      list: (path) => files.list(resource(path)),
      stat: (path) => files.stat(resource(path)),
      ...(d.boundResources || files.resolveResource
        ? {
            resolveResource: async (path: string) =>
              d.boundResources?.get(path) ?? files.resolveResource?.(path),
          }
        : {}),
      ...(files.revision ? { revision: (path: string) => files.revision!(resource(path)) } : {}),
      ...(remove ? { remove: (path: string) => write(() => remove(resource(path))) } : {}),
      ...(memory && 'root' in memory.session && typeof memory.session.root === 'string'
        ? { [Symbol.for('agnes.fs.memoryRoot')]: memory.session.root }
        : {}),
      ...(replaceExact
        ? {
            replaceExact: (path: string, oldText: string, newText: string) =>
              write(() => replaceExact(resource(path), oldText, newText)),
          }
        : {}),
      checkpointOf: (path) => checkpoints.get(resource(path)),
    },
    net: effects.guard(context.net),
    sandbox: effects.guard(context.sandbox, ['openProcess']),
    tools: effects.guard(context.tools, ['invoke']),
    artifacts: effects.guard(context.artifacts),
    subagent: effects.guard(context.subagent),
    decisions: effects.guard(context.decisions),
    plan: effects.guard(context.plan),
  })
  if (d.stageResultImage)
    Object.defineProperty(bound, Symbol.for('agnes.context.stageResultImage'), {
      enumerable: true,
      value: (bytes: Uint8Array, mime: string) => {
        call.signal.throwIfAborted()
        return d.stageResultImage!(bytes, mime)
      },
    })
  return bindResultRetention(bound, d.retention)
}
