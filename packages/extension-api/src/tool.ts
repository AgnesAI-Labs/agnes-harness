import type { Action, Actor, Decision, JobSpec, JobStatus, JsonValue, Target } from '@agnes/protocol'
import type { Static, TSchema } from '@sinclair/typebox'
import type { ChildAgentListing, ChildAgentModel, ChildAgentToolFilter } from './child-agent.js'
import type {
  ArtifactRef,
  Bytes,
  LeaseView,
  Logger,
  PlatformView,
  SandboxEnforcement,
  Seq,
  SessionRef,
} from './common.js'
import {
  type BoundHistoryView,
  type BoundRefReader,
  isResultPolicy,
  type ResultPolicy,
} from './context-pipeline.js'
import type { DecisionPort } from './decisions.js'
import type { ProjectionReader } from './projections.js'
import type { SessionModelControlPort } from './session-model.js'
import { authenticationProblem, parameterObject } from './tool-authentication.js'

export type ReplayPolicy = 'safe' | 'never' | 'idempotent'
export type RiskClass = 'never' | 'destructive' | 'always'

/**
 * The complete safety policy for one validated tool call. This is deliberately limited to
 * call-level safety metadata: Host authority (execution domain/package identity) and transport
 * state are attestations from other layers and must never be minted by an extension classifier.
 */
export interface ResolvedToolCallPolicy {
  readonly isReadOnly: boolean
  readonly isDestructive: boolean
  /**
   * The effect only publishes display state to the user and has no external side effect.
   * Omitted means not presentational. Classifiers may omit it; resolution copies a boolean
   * the same way it copies `isReadOnly`.
   */
  readonly isPresentational?: boolean
  readonly replay: ReplayPolicy
  readonly requiresApproval: RiskClass
  readonly approvalScopes: readonly string[]
}

export const TOOL_POLICY_VERSION_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/
export const APPROVAL_SCOPE_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/
export const RESOLVED_TOOL_CALL_POLICY_KEYS = [
  'isReadOnly',
  'isDestructive',
  'replay',
  'requiresApproval',
  'approvalScopes',
] as const
export const MAX_APPROVAL_SCOPES = 16
const DISCOVERY_GROUP = /^[^\r\n\t]{1,120}$/u

// The most text of one tool result that reaches the model before the output guard cuts it. The preset
// key `tools.output_max_bytes` sets it per deployment; the bounds keep a page and the notes the
// guard writes inside it, and keep a result from outgrowing what an artifact is expected to hold.
export const DEFAULT_OUTPUT_MAX_BYTES = 32768
export const MIN_OUTPUT_MAX_BYTES = 4096
export const MAX_OUTPUT_MAX_BYTES = 1048576

/** One top-level string argument checked against the live workspace fence before policy decisions.
 * Missing arguments use `default` when declared, otherwise no path is checked. Non-workspace URI
 * schemes are delegated to the tool's own resource service; they never widen filesystem access. */
export interface WorkspacePathArgument {
  arg: string
  access: 'read' | 'write'
  default?: string
  /** Resolve this path and its literal default relative to the tool's working directory. */
  relativeTo?: 'cwd'
  nonWorkspaceSchemes?: readonly string[]
}
export interface ToolMeta {
  readonly resultPolicy?: ResultPolicy
  /** Evidence exports/reports must wait for the session history hash check before dispatch. */
  attestsHistory?: boolean

  /** Display text only; never changes authorization or substitutes for the raw arguments. */
  presentation?: import('@agnes/protocol').ToolPresentation

  isReadOnly: boolean
  isDestructive: boolean
  isConcurrencySafe: boolean
  isOpenWorld: boolean
  replay: ReplayPolicy
  /** Omitted means no cost estimate. */
  costHint?: { credits?: number; wallMs?: number } | undefined
  /**
   * Omitted/false means available in initial model discovery; true keeps the schema out of model
   * requests until `tool_describe` loads it. `'auto'` lets core decide per turn: auto tools stay
   * visible while the turn catalog holds at most 15 of them and their schemas stay under about 4000
   * tokens. Past either limit they defer together only if model-visible, eager tool_search and
   * tool_describe are available without an image-input requirement. Otherwise auto remains eager.
   */
  deferLoading?: boolean | 'auto' | undefined
  /**
   * One-line label that groups deferred tools in the model's discovery listing, for example an MCP
   * server's name. Deferred tools sharing a label are listed as one line with their count instead of
   * one line each. Visible tools ignore it.
   */
  discoveryGroup?: string
  /** Omitted means destructive for destructive tools, otherwise never. */
  requiresApproval?: RiskClass | undefined
  /** Omitted/true means discoverable by the model; false keeps internal invocation available. */
  modelVisible?: boolean
  /** Only models with native image input may discover or execute this tool. Default false. */
  requiresImageInput?: boolean
  /**
   * The tool asks a person who is present, or shows them something to act on now (a question, a
   * form, a live UI surface). Turns whose input declares nobody attending, such as `agh -p`, do not
   * offer it to the model. Default false.
   */
  requiresUser?: boolean
  paths?: readonly WorkspacePathArgument[]
  /**
   * The top-level string argument that carries the command text this tool runs: a shell line, text
   * typed into a terminal, a program. The command table matches its rules against that text, with
   * whitespace runs folded to one space, instead of the canonical JSON of every argument. Omitted
   * means the tool runs no command of its own.
   */
  commandArg?: string
  /**
   * The tool sends content to someone other than the owner or changes remote state: it pushes,
   * opens a pull request, posts, publishes. Every call stops for a person, once, in every session and
   * permission mode; full access, automatic review, command-table rules, grants and hooks cannot
   * approve it. Requires `isOpenWorld: true` and `requiresApproval: 'always'`. Default false.
   */
  outward?: boolean
  /**
   * The effect only publishes display state to the user and has no external side effect.
   * Optional, like `paths`: omitting it means the tool is not presentational. It cannot be
   * combined with `isDestructive` or `isOpenWorld`.
   */
  isPresentational?: boolean
  /** Consecutive invalid argument limit per turn. Default 2; integer 1–5. */
  invalidArgumentLimit?: number
}
export const TOOL_META_KEYS = [
  'isReadOnly',
  'isDestructive',
  'isConcurrencySafe',
  'isOpenWorld',
  'replay',
] as const
export const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

// The author-facing content shape is deliberately not the ledger's tool-result shape; the
// kernel converts between them when it records the call.
/** The four command-provider fields form a single optional receipt. */
export type CommandReceipt =
  | { exitCode: number | null; signal: string | null; timedOut: boolean; providerExecuted: true }
  | { exitCode?: never; signal?: never; timedOut?: never; providerExecuted?: never }
export type ToolResult = CommandReceipt & {
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; ref: ArtifactRef; mime: string }
    | { type: 'ref'; ref: ArtifactRef; mime?: string }
  >
  isError?: boolean
  /**
   * For the UI and slots only; never enters the model's view.
   * Tools may attach a read-only inline navigation card (built-in `detail-card` or a declared
   * read-only custom component) under `details.navigationCard` matching `NavigationCardPayload`.
   */
  details?: JsonValue
  terminate?: boolean // end the turn after this call
  structured?: unknown // machine-readable payload alongside content; mirrors tool/result.data.structured on the wire
}

export type ExecResult = {
  code: number
  stdout: string
  stderr: string
  truncated: boolean
  /**
   * True when the executor's own deadline was the first cause to cut the command short: the process
   * was killed and the output is what it had printed so far. Absent means the executor did not say.
   */
  timedOut?: boolean
  /** Descendants stopped when the foreground process exited; absent when not measured. */
  sandboxDenial?: string
  stoppedProcesses?: number
}
export type FsEntry = { name: string; kind: 'file' | 'dir' | 'symlink' | 'other' }
export type FsStat = { kind: FsEntry['kind']; size: number; mtimeMs: number }
export type FetchInit = {
  method?: string
  headers?: Record<string, string>
  body?: string | Bytes
  /** Narrows the call deadline; cannot extend the call or its writer lease. */
  timeoutMs?: number
  /** Additional cancellation. Providers must bind both connection and body to this signal. */
  signal?: AbortSignal
}
/** Bounded anonymous retrieval; response resources remain owned by the host. */
export interface PublicFetchResult {
  url: string
  statusCode: number
  contentType: string
  body: { kind: 'html' | 'text'; content: string } | { kind: 'zip'; base64: string }
  truncation: { bytes: boolean; decoded: boolean }
}
export type PublicFetch = (
  url: string,
  options: { signal: AbortSignal; timeoutMs: number; responseType?: 'zip'; publicHttpsRedirects?: boolean },
) => Promise<PublicFetchResult>
// Four states, matching the plan register the kernel keeps. A tool whose own surface exposes
// fewer states maps onto these in its implementation.
export type PlanItem = {
  id: string
  text: string
  status: 'todo' | 'doing' | 'done' | 'blocked'
  check?: string
}
export type PlanRevision = {
  items?: PlanItem[]
  version: Seq
  goal: string
  status: 'active' | 'replaced' | 'revoked'
  reason?: string
}
export type PlanChange = { goal?: string; reason?: string; revoked?: boolean }
/** The parent ledger address and model call that dispatched this child. */
export type ChildStatus = {
  childKey: string
  dispatchSeq?: number
  laneId?: string
  toolUseId?: string
  status:
    | 'starting'
    | 'running'
    | 'waiting_approval'
    | 'paused'
    | 'disconnected'
    | 'idle'
    | 'interrupted'
    | 'completed'
    | 'failed'
    | 'cancelled'
  executionState?: import('./child-control.js').ChildExecutionState
  text?: string
  /**
   * Why a `failed` child's last turn ended in error, as its ledger recorded it. `message` is clipped
   * provider or adapter text: untrusted data to show, never an instruction.
   */
  error?: { code: string; message: string }
  /** The cap a `failed` child's last turn stopped at, when it did not end in error. */
  stopReason?: 'budget' | 'max_steps'
  credits?: number
  /** Ledger step number in the latest child turn, when available. */
  stepsUsed?: number
  terminalReason?: string
  waitTimedOut?: boolean
  completionId?: string
  completionSeq?: number
  /** Backend ledger facts; child prose is not evidence of tool execution or workspace integration. */
  receipt?: {
    workspace: {
      /** Child execution directory snapshot at call start. May differ from workspaceRoot in a future version; use workspaceRoot for workspace-owned state, policy and config. */
      cwd: string
      isolation: 'shared' | 'worktree'
    }
    tools: Array<{ seq: number; name: string; isError: boolean }>
    truncated: boolean
  }
}

// The programmable-runtime interface a tool can be handed. It lives here, rather than in the
// package that implements it, because this package may only depend on protocol — the runtime
// package re-exports it.
export interface CodeRuntime {
  readonly language: 'python' | 'typescript'
  readonly state: 'persistent' | 'stateless'
  readonly isolation: 'process' | 'worker-thread' | 'container'
  probe(): Promise<{ ok: true; version: string } | { ok: false; reason: string; installHint?: string }>
  start(opts: {
    /** Execution directory snapshot at the start of this call (or the explicitly requested operation).
     * May differ from workspaceRoot in a future version; use workspaceRoot for workspace-owned state, policy and config.
     * Session defaults currently equal workspaceRoot; explicit process/child overrides do not change workspace identity.
     */
    cwd: string
    env: Record<string, string>
    /** Managed provider-bound executor; required by process PTC backends. */
    exec?: ToolContext['exec']
    toolNames?: readonly string[]
    rawIo?: boolean
    confine: (argv: string[]) => Promise<string[]>
    signal?: AbortSignal
  }): Promise<void>
  run(req: {
    program: string
    bindings: (frame: unknown) => Promise<unknown>
    signal?: AbortSignal
    limits: { wallMs: number; maxOutputChars: number }
  }): Promise<{
    status: 'ok' | 'error' | 'aborted'
    stdout: string
    stderr: string
    result?: string
    error?: { name: string; message: string; traceback: string[] }
    durationMs: number
    subcalls: number
  }>
  interrupt(): Promise<void>
  snapshot?(): Promise<{ payload: Bytes; saved: string[]; skipped: { name: string; reason: string }[] }>
  restore?(payload: Bytes): Promise<{ restored: string[]; skipped: { name: string; reason: string }[] }>
  listNames?(): Promise<{ name: string; type: string; bytes: number }[]>
  shutdown(opts?: { timeoutMs?: number }): Promise<void>
  kill(): Promise<void>
}

/** Read-only facts about the model request that led to this tool invocation, not permission. */
export type ToolRequestAvailability = Readonly<{
  status: 'offered' | 'deferred' | 'unavailable'
  reason?: 'mode' | 'policy' | 'model_capability' | 'request_selection' | 'catalog' | 'unknown'
  /** Safe explanation and next step; never includes private policy details. */
  message: string
}>

/** Host-attested physical adapter boundary. Keep the synchronous check next to the
 * actual write and pass only the receiver's structured business response to received. */
export interface ActionDispatch {
  readonly authEpoch: string
  readonly argsDigest: string
  readonly effectId: string
  beforeSend(args: unknown): Promise<() => void>
  received(structured: unknown): void
}
export interface ToolContext {
  readonly actionDispatch?: ActionDispatch
  readonly refReader?: BoundRefReader
  readonly authorizeHistory?: (signal?: AbortSignal) => Promise<BoundHistoryView>
  /** Invocation-scoped model control, present only with Host authorization. */
  readonly sessionModel?: SessionModelControlPort
  /** Non-enumerable, single-call facet bound after trusted Host review and commit. */
  readonly nativeActionInvocation?: {
    invoke(toolUseId: string, input: JsonValue, signal: AbortSignal): Promise<JsonValue>
  }
  /** Invocation-scoped side calls, present only with Host authorization. */
  readonly sideCall?: import('./side-call.js').SideCallPort
  /** Read-only session resource access. Each operation acquires a fresh workspace invocation;
   * unlike fs, this may serve delayed browser resources after this call settles. Session close
   * and current filesystem policy revoke access. Never retain the ordinary invocation fs. */
  readonly sessionFiles?: Pick<ToolContext['fs'], 'read' | 'stat'>
  readonly decisions: DecisionPort
  /** Active main-conversation request only; Host owns validation and native approval. */
  readonly mcpManage?: Readonly<{ request(input: unknown): Promise<unknown> }>
  readonly pluginManage?: Readonly<{ request(input: unknown): Promise<unknown> }>
  /** Ordinary trusted plugin tools only. Every mutation needs Host-generated user approval. */
  readonly skillInstall?: import('./skill-install.js').SkillInstallPort
  readonly projections: ProjectionReader
  readonly session: SessionRef & {
    readonly clarificationCallback?: true
    readonly toolUseId: string
    readonly depth: number
    readonly generationDepth: number
    /** Current session image originals and a paged index; unavailable in older runtimes. */
    readImages?(input: {
      path: string
      offset?: number
      limit?: number
      max_edge?: number
    }): Promise<ToolResult>
    /** Limits for tool-supplied images on the active model and runtime. */
    imageInputPolicy?(): Promise<{
      supported: boolean
      maxWidth: number
      maxHeight: number
      maxBytes: number
      maxPixels: number
    }>
    /** Validates prepared bytes and emits an artifact-backed model image through request-media. */
    imageInput?(input: {
      bytes: Bytes
      mimeType: 'image/png' | 'image/jpeg'
      name: string
    }): Promise<ToolResult>
    /** Uploaded originals in this session/lane only; names never become filesystem paths. */
    readAttachment?(input: { path: string; offset?: number; limit?: number; maxBytes?: number }): Promise<
      | {
          bytes: Bytes
          name: string
          mimeType: string
        }
      | undefined
    >
  }
  /** Backend-injected proof of the exact human approval consumed for this invocation. */
  readonly store?: import('./profile-services.js').OwnedStore
  readonly wake?: import('./profile-services.js').SessionWakePort
  readonly approval?: Readonly<{ requestId: string; subjectRevision: string; answeredBy: Actor }>
  readonly actor: Actor // recorded on the call; never the basis for an authorization decision
  /** Optional since 5.23.0. Present only when the selected memory provider's file port has `recall`. */
  readonly memory?: Readonly<{
    recall(query: import('./memory.js').MemoryRecallQuery): Promise<import('./memory.js').MemoryRecallResult>
  }>
  /** Execution directory snapshot at the start of this call (or the explicitly requested operation).
   * May differ from workspaceRoot in a future version; use workspaceRoot for workspace-owned state, policy and config.
   * Session defaults currently equal workspaceRoot; explicit process/child overrides do not change workspace identity.
   */
  readonly cwd: string
  exec(
    cmd: string[],
    opts?: {
      /** Execution directory snapshot at the start of this call (or the explicitly requested operation).
       * May differ from workspaceRoot in a future version; use workspaceRoot for workspace-owned state, policy and config.
       * Session defaults currently equal workspaceRoot; explicit process/child overrides do not change workspace identity.
       */
      cwd?: string
      env?: Record<string, string>
      stdin?: string
      timeoutMs?: number
      signal?: AbortSignal
      maxOutputBytes?: number
      bridge?: (frame: unknown) => Promise<unknown>
    },
  ): Promise<ExecResult>
  readonly fs: {
    /** Zero-based byte offset; limit bounds bytes read from storage. */
    read(path: string, opts?: { offset?: number; limit?: number }): Promise<Bytes>
    write(path: string, data: Bytes | string): Promise<void>
    readVersioned?(path: string, limit?: number): Promise<{ bytes: Uint8Array; version: string }>
    /** True when conditional creates accept the canonical destination and its lexical spelling. */
    readonly bindsCreatePath?: boolean
    /** Conditional create binds the resolved path to the original spelling for the final no-follow check. */
    writeVersioned?(
      path: string,
      data: Uint8Array,
      expected: string | null,
      lexicalPath?: string,
    ): Promise<string>
    /** Exclusive, no-follow creation. Refuse an existing entry or changed parent. No overwrite fallback. */
    create?(path: string, data: Bytes): Promise<{ size: number; sha256: string }>
    list(path: string): Promise<FsEntry[]>
    stat(path: string): Promise<FsStat>
    /** Lexical filter only. Pass listed only for a name just returned by fs.list on its parent.
     * Actual stat, list and read independently enforce the canonical path policy. */
    maySearch?(path: string, listed?: boolean): boolean
    /** Revision of a snapshot-backed read, when the filesystem supplies one. */
    resolveResource?(path: string): Promise<string | undefined>
    revision?(path: string): Promise<string | undefined>
    /** Id of the checkpoint taken before this call's latest write to `path`, when the host keeps one. */
    checkpointOf?(path: string): string | undefined
    /**
     * Replace the one exact occurrence of oldText in the stored file; keep every other byte. Offered
     * for managed memory files and may refuse any other path.
     */
    replaceExact?(path: string, oldText: string, newText: string): Promise<void>
    /** Delete an agent-authored workspace memory topic. Only available for memory files. */
    remove?(path: string): Promise<void>
  }
  readonly net: {
    fetch(url: string, init?: FetchInit): Promise<Response>
    fetchPublic?(url: string, options?: { responseType: 'zip' }): Promise<PublicFetchResult>
  }
  // A tool that spawns its own process passes the launch argv through here first and spawns
  // what comes back. confine returns wrapped argv; openProcess returns session-owned handles.
  // enforcement is a read-only answer to "am I confined right now". The Host binds these ports
  // to the selected sandbox implementation. fsPolicy stays Host-internal.
  readonly sandbox: {
    confine(argv: string[]): Promise<string[]>
    enforcement(): SandboxEnforcement
    /** Host supplies policy and confinement; callers cannot choose them. */
    openProcess?: (
      request: Readonly<{
        argv: readonly string[]
        /** Complete POSIX one-shot program. A Host supporting sealed input returns stdinSealed. */
        oneShotScript?: string
        /** Cancellation while opening; returning a handle detaches its lifetime from this call. */
        signal?: AbortSignal
        /** Execution directory snapshot at the start of this call (or the explicitly requested operation).
         * May differ from workspaceRoot in a future version; use workspaceRoot for workspace-owned state, policy and config.
         * Session defaults currently equal workspaceRoot; explicit process/child overrides do not change workspace identity.
         */
        cwd?: string
        env?: Readonly<Record<string, string>>
        pty?: Readonly<{ columns: number; rows: number }>
      }>,
    ) => Promise<import('./process.js').SandboxProcess>
  }
  // Read-only platform facts plus the capability probe. No manifest gate: facts, not effects.
  readonly platform: PlatformView
  authorize(action: Action, target: Target): Promise<Decision>
  readonly tools: {
    invoke(name: string, args: JsonValue, opts?: { signal?: AbortSignal }): Promise<ToolResult>
    list(): ToolDef[]
    /** Exact request disclosure when known. Absence must not be inferred from catalog metadata. */
    availability?(name: string): ToolRequestAvailability
    /** Include an available tool's schema in later model requests. Grants no execution permission. */
    disclose?(name: string): Promise<void>
    /** Admit one already-authorized MCP server into the current turn. Builtin discovery only. */
    admitMcpCatalog?(serverId: string): Promise<void>
    /** Whether this turn may discover the server or the specified public tool name. Builtin discovery only. */
    authorizeMcpCatalog?(serverId: string, name?: string): boolean
    /**
     * Watches discovery authority for a public tool name, or for the server when the name is omitted.
     * If authority is already absent, the callback runs before this method returns.
     * The returned function removes the subscription. Builtin discovery only.
     */
    watchMcpCatalog?(serverId: string, onWithdrawn: () => void, name?: string): () => void
  }
  readonly codeRuntime?: {
    state: 'persistent' | 'stateless'
    language: 'python' | 'typescript'
    isolation: 'process' | 'worker-thread' | 'container'
    rawIo: boolean
    wallMs: number
    maxOutputChars: number
    maxParallelSubCalls: number
  }
  readonly runtime?: CodeRuntime
  readonly artifacts: {
    put(bytes: Bytes, meta?: { mime?: string; name?: string }): Promise<ArtifactRef>
    get(ref: ArtifactRef): Promise<Bytes>
    submitJob(
      spec: Omit<JobSpec, 'sessionKey' | 'schedule'> & { schedule?: JobSpec['schedule'] },
    ): Promise<string>
    poll(id: string): Promise<JobStatus>
    cancel(id: string): Promise<void>
  }
  readonly subagent: {
    roles?(): Promise<readonly import('./child-agent.js').ChildRole[]>
    fork(question: string, opts?: { model?: string }): Promise<string>
    spawn(
      task: string,
      opts?: {
        role?: import('@agnes/protocol').AgentRef
        model?: string
        isolation?: 'worktree' | 'shared'
        budget?: number
        /** Execution directory snapshot at the start of this call (or the explicitly requested operation).
         * May differ from workspaceRoot in a future version; use workspaceRoot for workspace-owned state, policy and config.
         * Session defaults currently equal workspaceRoot; explicit process/child overrides do not change workspace identity.
         */
        cwd?: string
        start?: boolean
        /** Background child inherits parent context when true. */
        fork?: boolean
        /** Keep the child after its turn for follow-ups. */
        resident?: boolean
        toolFilter?: ChildAgentToolFilter
      },
    ): Promise<
      Pick<ChildStatus, 'childKey' | 'dispatchSeq' | 'laneId' | 'toolUseId'> & {
        worktree?: string
        role?: import('./child-agent.js').ChildRole
      }
    >
    collect(childKey: string, opts?: { wait?: boolean }): Promise<ChildStatus>
    cancel(childKey: string): Promise<ChildStatus>
    resume(childKey: string): Promise<{
      childKey: string
      previousStatus?: import('./child-agent.js').ChildAgentStatus
      status?: import('./child-agent.js').ChildAgentStatus
      executionState?: import('./child-control.js').ChildExecutionState
    }>
    pause?(
      childKey: string,
      opts?: { reason?: 'user_pause' | 'parent_pause' | 'budget_pause' },
    ): Promise<{
      childKey: string
      previousStatus: import('./child-agent.js').ChildAgentStatus
      status: import('./child-agent.js').ChildAgentStatus
      executionState: import('./child-control.js').ChildExecutionState
      pausePending?: boolean
    }>
    close?(childKey: string): Promise<{
      childKey: string
      previousStatus: import('./child-agent.js').ChildAgentStatus
      status: import('./child-agent.js').ChildAgentStatus
      executionState: import('./child-control.js').ChildExecutionState
    }>
    recap?(opts?: { childKey?: string }): Promise<{
      snapshot: import('./child-control.js').RecapFactSnapshot
      markdown: string
      allowedArtifactPaths: readonly string[]
      hasIncompleteWork: boolean
    }>
    list?(): Promise<readonly ChildAgentListing[]>
    models?(): Promise<readonly ChildAgentModel[]>
    sendMessage?(childKey: string, text: string, signal?: AbortSignal): Promise<{ messageId: string }>
    interrupt?(childKey: string): Promise<{ accepted: boolean }>
  }
  readonly plan: {
    set(items: PlanItem[], change?: PlanChange): Promise<Seq>
    history?(includeActiveItems?: boolean): Promise<PlanRevision[]>
  }
  requestCompaction(instructions?: string): void
  progress(note: string): void
  readonly signal: AbortSignal
  /** Soft deadline for this call; the kernel cuts the call off a short grace later (see CHANGELOG). */
  readonly timeoutMs: number
  /** The preset-wide default (`tools.timeout_ms`), for a tool that lets a caller ask for more time up to `timeoutMs`. */
  readonly defaultTimeoutMs?: number
  /** Bytes of one result's text the model sees before the output guard cuts it (preset `tools.output_max_bytes`). */
  readonly outputMaxBytes: number
  /** Collapse repeated command output before truncation; omitted means false. */
  readonly collapseRepeatedOutput?: boolean
  /** Show the changed lines in the result of a successful edit (preset `tools.edit_echo`); omitted means false. */
  readonly editEcho?: boolean
  /**
   * The wall-clock limit of the turn this call runs in, present only when the turn's prompt set one
   * (`agh -p --timeout`, SDK `prompt({ timeLimitMs })`): the limit's length and its deadline in epoch
   * milliseconds. A tool that waits on something long (a foreground command) can keep the wait inside
   * the time the turn has left and say so when it stops there.
   */
  readonly turnTimeLimit?: { readonly timeLimitMs: number; readonly deadlineAt: number }
  readonly lease: LeaseView
  readonly log: Logger
}

/** Registration cleanup belongs to the calling plugin lifecycle. */
export interface ToolRegistrationPort {
  register(def: ToolDef): import('./common.js').Disposer
}

export interface ToolDef<P extends TSchema = TSchema> {
  name: string
  description: string
  parameters: P
  /**
   * Optional model-facing schema for tools that disclose a larger contract on demand. This is
   * presentation only: parameters remains the execution, classification and authorization schema.
   */
  modelParameters?: TSchema
  /** Built-in code-mode cell with mandatory approval and individually admitted nested tools. */
  delegation?: 'code-helpers'
  meta: ToolMeta
  /**
   * Stable author-supplied classifier version used in the tool-definition fingerprint. Required
   * exactly when classify is present; changing classifier behaviour requires changing this value.
   */
  policyVersion?: string
  /**
   * Pure synchronous mapping from schema-validated arguments to call-level safety policy. The
   * kernel validates the returned value before using it and never accepts Host authority here.
   */
  classify?(args: Readonly<Static<P>>): ResolvedToolCallPolicy
  execute(args: Static<P>, ctx: ToolContext): Promise<ToolResult>
}

const REPLAY = new Set<string>(['safe', 'never', 'idempotent'])
const RISK = new Set<string>(['never', 'destructive', 'always'])
const COMMAND_ARG = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

type CheckResult = { ok: true } | { ok: false; problems: string[] }

function contradictorySafetyFlags(value: Record<string, unknown>, problems: string[]): void {
  if (value.isReadOnly === true && value.isDestructive === true)
    problems.push('isReadOnly/isDestructive: cannot both be true')
}

export function checkToolMeta(meta: unknown): CheckResult {
  if (typeof meta !== 'object' || meta === null) return { ok: false, problems: ['meta: expected object'] }
  const m = meta as Record<string, unknown>
  const problems: string[] = []
  for (const k of TOOL_META_KEYS) if (!Object.hasOwn(m, k)) problems.push(`missing key: ${k}`)
  if (problems.length) return { ok: false, problems }
  for (const k of ['isReadOnly', 'isDestructive', 'isConcurrencySafe', 'isOpenWorld'] as const)
    if (typeof m[k] !== 'boolean') problems.push(`${k}: expected boolean`)
  if (!REPLAY.has(String(m.replay))) problems.push('replay: expected safe | never | idempotent')
  if (m.resultPolicy !== undefined && !isResultPolicy(m.resultPolicy))
    problems.push('resultPolicy: invalid policy')
  if (m.presentation !== undefined) {
    const view = m.presentation
    if (!view || typeof view !== 'object' || Array.isArray(view))
      problems.push('presentation: expected title and description')
    else {
      const fields = view as Record<string, unknown>
      for (const [key, max] of [
        ['title', 256],
        ['description', 4096],
        ['summary', 1024],
      ] as const) {
        const text = fields[key]
        if (key === 'summary' && text === undefined) continue
        if (typeof text !== 'string' || !text.trim() || text.length > max)
          problems.push(`presentation.${key}: expected nonempty text up to ${max} characters`)
      }
      if (Object.keys(fields).some((key) => !['title', 'description', 'summary'].includes(key)))
        problems.push('presentation: unknown key')
    }
  }
  // costHint feeds the budget estimate directly, and this function is the only runtime gate it
  // passes through, so the check is per-key rather than a bare typeof: `[]` and
  // `{ credits: 'lots' }` are both objects. Both keys are optional finite numbers and no other
  // key is allowed — a misspelled `credit` would otherwise be silently estimated as zero.
  const cost: unknown = m.costHint
  if (cost !== undefined) {
    if (typeof cost !== 'object' || cost === null || Array.isArray(cost))
      problems.push('costHint: expected { credits?: number; wallMs?: number } | undefined')
    else {
      for (const k of ['credits', 'wallMs'] as const) {
        const v = (cost as Record<string, unknown>)[k]
        if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v)))
          problems.push(`costHint.${k}: expected finite number | undefined`)
      }
      const extra = Object.keys(cost).filter((k) => k !== 'credits' && k !== 'wallMs')
      if (extra.length) problems.push(`costHint: unknown key ${extra.join(', ')}`)
    }
  }
  if (m.deferLoading !== undefined && typeof m.deferLoading !== 'boolean' && m.deferLoading !== 'auto')
    problems.push("deferLoading: expected boolean | 'auto' | undefined")
  if (
    m.discoveryGroup !== undefined &&
    (typeof m.discoveryGroup !== 'string' || !DISCOVERY_GROUP.test(m.discoveryGroup))
  )
    problems.push('discoveryGroup: expected one line of 1-120 characters | undefined')
  if (m.requiresApproval !== undefined && !RISK.has(String(m.requiresApproval)))
    problems.push('requiresApproval: expected never | destructive | always | undefined')
  for (const key of ['modelVisible', 'requiresImageInput', 'requiresUser'] as const)
    if (m[key] !== undefined && typeof m[key] !== 'boolean')
      problems.push(`${key}: expected boolean | undefined`)
  if (m.commandArg !== undefined && (typeof m.commandArg !== 'string' || !COMMAND_ARG.test(m.commandArg)))
    problems.push('commandArg: expected a top-level argument name | undefined')
  if (m.outward !== undefined && typeof m.outward !== 'boolean')
    problems.push('outward: expected boolean | undefined')
  if (m.outward === true && (m.isOpenWorld !== true || m.requiresApproval !== 'always'))
    problems.push("outward: requires isOpenWorld true and requiresApproval 'always'")
  if (
    m.invalidArgumentLimit !== undefined &&
    (!Number.isInteger(m.invalidArgumentLimit) ||
      Number(m.invalidArgumentLimit) < 1 ||
      Number(m.invalidArgumentLimit) > 5)
  )
    problems.push('invalidArgumentLimit: expected integer 1–5 | undefined')
  if (m.attestsHistory !== undefined && typeof m.attestsHistory !== 'boolean')
    problems.push('attestsHistory: expected boolean | undefined')
  if (m.isPresentational !== undefined && typeof m.isPresentational !== 'boolean')
    problems.push('isPresentational: expected boolean | undefined')
  if (m.isPresentational === true && m.isDestructive === true)
    problems.push('isPresentational/isDestructive: cannot both be true')
  if (m.isPresentational === true && m.isOpenWorld === true)
    problems.push('isPresentational/isOpenWorld: cannot both be true')
  if (m.paths !== undefined) {
    if (!Array.isArray(m.paths) || m.paths.length > 32)
      problems.push('paths: expected at most 32 declarations')
    else {
      const seen = new Set<string>()
      for (const path of m.paths) {
        if (!path || typeof path !== 'object' || Array.isArray(path)) {
          problems.push('paths: expected objects')
          continue
        }
        const p = path as Record<string, unknown>
        if (
          typeof p.arg !== 'string' ||
          !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(p.arg) ||
          ['__proto__', 'constructor', 'prototype'].includes(p.arg) ||
          seen.has(p.arg)
        )
          problems.push('paths.arg: expected unique top-level argument name')
        else seen.add(p.arg)
        if (p.access !== 'read' && p.access !== 'write') problems.push('paths.access: expected read | write')
        if (
          p.default !== undefined &&
          (typeof p.default !== 'string' || !p.default || p.default.length > 4096 || p.default.includes('\0'))
        )
          problems.push('paths.default: expected usable path')
        if (
          p.nonWorkspaceSchemes !== undefined &&
          (!Array.isArray(p.nonWorkspaceSchemes) ||
            p.nonWorkspaceSchemes.length > 16 ||
            p.nonWorkspaceSchemes.some(
              (scheme: unknown) => typeof scheme !== 'string' || !/^[a-z][a-z0-9+.-]{0,63}$/.test(scheme),
            ))
        )
          problems.push('paths.nonWorkspaceSchemes: expected URI scheme names')
        if (p.relativeTo !== undefined && p.relativeTo !== 'cwd')
          problems.push('paths.relativeTo: expected cwd')
        if (
          Object.keys(p).some(
            (key) => !['arg', 'access', 'default', 'relativeTo', 'nonWorkspaceSchemes'].includes(key),
          )
        )
          problems.push('paths: unknown key')
      }
    }
  }
  return problems.length ? { ok: false, problems } : { ok: true }
}

/** Runtime validation for classifier output. Core calls this after invoking the classifier. */
export function checkResolvedToolCallPolicy(policy: unknown): CheckResult {
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy))
    return { ok: false, problems: ['policy: expected object'] }
  const p = policy as Record<string, unknown>
  const problems: string[] = []
  for (const key of RESOLVED_TOOL_CALL_POLICY_KEYS)
    if (!Object.hasOwn(p, key)) problems.push(`missing key: ${key}`)
  if (typeof p.isReadOnly !== 'boolean') problems.push('isReadOnly: expected boolean')
  if (typeof p.isDestructive !== 'boolean') problems.push('isDestructive: expected boolean')
  contradictorySafetyFlags(p, problems)
  if (Object.hasOwn(p, 'isPresentational') && typeof p.isPresentational !== 'boolean')
    problems.push('isPresentational: expected boolean')
  if (p.isPresentational === true && p.isDestructive === true)
    problems.push('isPresentational/isDestructive: cannot both be true')
  if (!REPLAY.has(String(p.replay))) problems.push('replay: expected safe | never | idempotent')
  if (!RISK.has(String(p.requiresApproval)))
    problems.push('requiresApproval: expected never | destructive | always')
  if (!Array.isArray(p.approvalScopes)) problems.push('approvalScopes: expected array')
  else {
    if (p.approvalScopes.length > MAX_APPROVAL_SCOPES)
      problems.push(`approvalScopes: expected at most ${MAX_APPROVAL_SCOPES} items`)
    const seen = new Set<string>()
    for (const [index, scope] of p.approvalScopes.entries()) {
      if (typeof scope !== 'string' || !APPROVAL_SCOPE_PATTERN.test(scope))
        problems.push(`approvalScopes[${index}]: must be a restricted identifier`)
      else if (seen.has(scope)) problems.push(`approvalScopes[${index}]: duplicate scope ${scope}`)
      else seen.add(scope)
    }
  }
  const known = new Set<string>([...RESOLVED_TOOL_CALL_POLICY_KEYS, 'isPresentational'])
  const extra = Object.keys(p).filter((key) => !known.has(key))
  if (extra.length) problems.push(`unknown key: ${extra.join(', ')}`)
  return problems.length ? { ok: false, problems } : { ok: true }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' && value !== null && 'then' in value) ||
    (typeof value === 'function' && 'then' in value)
  )
}

function isDeclaredAsyncFunction(value: (...args: never[]) => unknown): boolean {
  try {
    return Object.prototype.toString.call(value) === '[object AsyncFunction]'
  } catch {
    // A callable Proxy must not turn registration validation into an exception. Treat an
    // uninspectable classifier as unsafe instead of guessing that it is synchronous.
    return true
  }
}

function refusePresentationalConflict(policy: ResolvedToolCallPolicy, isOpenWorld: boolean): void {
  if (policy.isPresentational === true && (policy.isDestructive || isOpenWorld))
    throw new TypeError('isPresentational cannot combine with isDestructive or isOpenWorld')
}

/**
 * Resolve one already-schema-validated call. Static tools retain their exact historical safety
 * meaning and receive no additional approval scopes. Invalid or asynchronous classifier output is
 * rejected instead of falling back to permissive metadata.
 */
export function resolveToolCallPolicy<P extends TSchema>(
  def: ToolDef<P>,
  args: Readonly<Static<P>>,
): ResolvedToolCallPolicy {
  if (!def.classify) {
    const policy = Object.freeze({
      isReadOnly: def.meta.isReadOnly,
      isDestructive: def.meta.isDestructive,
      isPresentational: def.meta.isPresentational === true,
      replay: def.meta.replay,
      requiresApproval: def.meta.requiresApproval ?? (def.meta.isDestructive ? 'destructive' : 'never'),
      approvalScopes: Object.freeze([]),
    })
    refusePresentationalConflict(policy, def.meta.isOpenWorld)
    return policy
  }
  const value: unknown = def.classify(args)
  if (isPromiseLike(value)) throw new TypeError('classify: expected synchronous function, received Promise')
  const checked = checkResolvedToolCallPolicy(value)
  if (!checked.ok) throw new TypeError(`classify: invalid resolved policy: ${checked.problems.join('; ')}`)
  const policy = value as ResolvedToolCallPolicy
  // The classifier cannot mint presentational on its own, and never against a destructive or open tool.
  if (policy.isPresentational === true && (def.meta.isDestructive || def.meta.isOpenWorld))
    throw new TypeError('isPresentational cannot combine with isDestructive or isOpenWorld')
  const resolved = Object.freeze({
    isReadOnly: policy.isReadOnly,
    isDestructive: policy.isDestructive,
    isPresentational: def.meta.isPresentational === true && policy.isPresentational === true,
    replay: policy.replay,
    requiresApproval: policy.requiresApproval,
    approvalScopes: Object.freeze([...policy.approvalScopes]),
  })
  refusePresentationalConflict(resolved, def.meta.isOpenWorld)
  return resolved
}

/** Longest tool description a model is shown, in UTF-16 code units; Core also holds it after sanitizing. */
export const TOOL_DESCRIPTION_MAX_LENGTH = 4096
/** Largest parameter schema, as UTF-8 bytes of its JSON form (string keys only). */
export const TOOL_PARAMETERS_MAX_BYTES = 262_144
/** Deepest value in a parameter schema, counting the root as depth 0. */
export const TOOL_PARAMETERS_MAX_DEPTH = 32

// Walks own string keys only: TypeBox tags schemas with symbol keys that never reach JSON. Tracks
// the active path, so a shared subschema passes and a cycle is reported instead of recursing.
function parametersProblem(root: object): string | undefined {
  const notJson = 'parameters: must be JSON data'
  const active = new Set<object>()
  const walk = (value: unknown, depth: number): string | undefined => {
    if (depth > TOOL_PARAMETERS_MAX_DEPTH)
      return `parameters: nesting must be at most ${TOOL_PARAMETERS_MAX_DEPTH}`
    if (value === undefined) return notJson
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return
    if (typeof value === 'number') return Number.isFinite(value) ? undefined : notJson
    if (typeof value !== 'object') return notJson
    if (active.has(value)) return 'parameters: must be acyclic JSON data'
    const proto = Object.getPrototypeOf(value)
    if (Array.isArray(value) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
      return notJson
    active.add(value)
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      const problem = descriptor && 'value' in descriptor ? walk(descriptor.value, depth + 1) : notJson
      if (problem) return problem
    }
    active.delete(value)
  }
  try {
    const problem = walk(root, 0)
    if (problem) return problem
    const bytes = new TextEncoder().encode(JSON.stringify(root)).byteLength
    if (bytes > TOOL_PARAMETERS_MAX_BYTES)
      return `parameters: serialized size must be at most ${TOOL_PARAMETERS_MAX_BYTES} bytes`
    // Tool arguments are named fields. Module imports are valid when their local root
    // resolves to an object; the model adapter inlines that root for provider compatibility.
    const schema = parameterObject(root)
    return schema
      ? authenticationProblem(schema)
      : 'parameters: root must be type "object" or a local $defs reference resolving to an object'
  } catch {
    // A Proxy or exotic object can throw from any reflective read; the check itself stays total.
    return notJson
  }
}

// The single definition of a well-formed tool: the kernel's registry and the author-facing
// CLI check both call this, so a tool that passes locally passes at registration.
export function checkToolDef(
  def: unknown,
  opts: { prefix?: string } = {},
): { ok: true } | { ok: false; problems: string[] } {
  if (typeof def !== 'object' || def === null) return { ok: false, problems: ['def: expected object'] }
  const d = def as Record<string, unknown>
  const problems: string[] = []
  if (typeof d.name !== 'string' || !TOOL_NAME_PATTERN.test(d.name))
    problems.push('name: must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$')
  else if (opts.prefix && !d.name.startsWith(opts.prefix))
    problems.push(`name: must start with prefix '${opts.prefix}'`)
  if (typeof d.description !== 'string' || d.description.length === 0)
    problems.push('description: expected non-empty string')
  else if (d.description.length > TOOL_DESCRIPTION_MAX_LENGTH)
    problems.push(`description: must be at most ${TOOL_DESCRIPTION_MAX_LENGTH} UTF-16 code units`)
  if (typeof d.parameters !== 'object' || d.parameters === null)
    problems.push('parameters: expected schema object')
  else {
    const problem = parametersProblem(d.parameters)
    if (problem) problems.push(problem)
  }
  if (d.modelParameters !== undefined) {
    if (typeof d.modelParameters !== 'object' || d.modelParameters === null)
      problems.push('modelParameters: expected schema object')
    else {
      const problem = parametersProblem(d.modelParameters)
      if (problem) problems.push(problem.replace(/^parameters:/, 'modelParameters:'))
    }
  }
  if (typeof d.execute !== 'function') problems.push('execute: expected function')
  const hasClassifier = typeof d.classify === 'function'
  if (d.classify !== undefined && !hasClassifier) problems.push('classify: expected function | undefined')
  if (hasClassifier) {
    if (typeof d.policyVersion !== 'string') problems.push('policyVersion: required when classify is present')
    else if (!TOOL_POLICY_VERSION_PATTERN.test(d.policyVersion))
      problems.push('policyVersion: must be a restricted identifier')
    if (isDeclaredAsyncFunction(d.classify as (...args: never[]) => unknown))
      problems.push('classify: expected synchronous function, received Promise')
  } else if (d.policyVersion !== undefined) {
    problems.push('policyVersion: must be omitted when classify is absent')
  }
  const meta = checkToolMeta(d.meta)
  if (!meta.ok)
    problems.push(
      ...meta.problems.map((p) =>
        p.startsWith('missing key: ') ? `meta.${p.slice('missing key: '.length)}: missing` : `meta.${p}`,
      ),
    )
  return problems.length ? { ok: false, problems } : { ok: true }
}

/** Detect the 5.27 four-parameter port on hosts predating the explicit capability. */
export function supportsBoundCreate(fs: Pick<ToolContext['fs'], 'writeVersioned' | 'bindsCreatePath'>) {
  return fs.bindsCreatePath ?? (fs.writeVersioned?.length ?? 0) >= 4
}
