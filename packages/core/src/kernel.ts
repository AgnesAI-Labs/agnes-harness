import { hasChildControl } from '@agnes/core-child-control/child/store'
import { isActiveChildState } from '@agnes/core-child-control/child/types'
import { authEpoch } from '@agnes/core-common/context-pipeline'
import { defaultIds } from '@agnes/core-common/ids'
import { LEGACY_LOOP, LoopRegistry, loopKey } from '@agnes/core-common/loop/registry'
import type { PresetView } from '@agnes/core-common/step/preset'
import { type Clock, CoreError, type IdMinter, type Seq, type SessionKey } from '@agnes/core-common/types'
import { assertFsEnforces } from '@agnes/core-effects/effects/fs-guard'
import { platformFacts } from '@agnes/core-effects/effects/platform-facts'
import { SEAM_NAMES, type SeamImplementations } from '@agnes/core-effects/effects/seams'
import type { ChildrenFactory, FsOps, ToolContextDeps } from '@agnes/core-effects/effects/tool-context'
import type { HostToolDispatchPort } from '@agnes/core-effects/effects/tool-dispatch'
import { ToolPolicyRegistry, ToolRuntimeRegistry } from '@agnes/core-effects/effects/tool-providers'
import { SeamRuntime } from '@agnes/core-effects/effects/wrap'
import type {
  ChildWorkspaceRuntimePort,
  SessionWorkspaceLifecycle,
  SessionWorkspaceRuntime,
  WorkspaceInvocationPort,
} from '@agnes/core-effects/workspace/runtime'
import { readContextPrefix } from '@agnes/core-ledger'
import { CORE_CHECKS } from '@agnes/core-ledger/invariants/core-checks'
import { InvariantRegistry } from '@agnes/core-ledger/invariants/registry'
import { forkChecks, forkPaths } from '@agnes/core-ledger/log/fork-seed'
import type { Timers } from '@agnes/core-ledger/log/session-log'
import type { StorageAdapter } from '@agnes/core-ledger/log/storage'
import { ProjectionRegistry } from '@agnes/core-ledger/project/named'
import type { openTracked } from '@agnes/core-ledger/reduce/tracker'
import type {
  ChildAgentParentScope,
  ChildAgentSessionService,
  HookContext,
  Logger,
  LoopFactory,
  LoopRegistryPort,
  LoopSelection,
  PlatformFacts,
  ToolPolicyRegistryPort,
  ToolRuntimeRegistryPort,
} from '@agnes/extension-api'
import { ProviderError } from '@agnes/extension-api'
import type { Actor, ApprovalMode, Provider, SessionStart } from '@agnes/protocol'
import { isProfileDecisionJournal } from '@agnes/protocol'
import { bestEffort } from './best-effort.js'
import { recoverChildCompletions } from './child/completion-notice.js'
import { KernelChildren } from './child/factory.js'
import { readRoleDelegation } from './child/role-snapshot.js'
import { type ChildRolePort, ROLE_DELEGATION, type RoleDelegation } from './child/roles.js'
import { bindChildFactory } from './child/sessions.js'
import { bindChildSessionToolFilter, narrowedRuntime, sessionToolView } from './child/tool-filter.js'
import {
  type ContextSessionOpen,
  contextSessionPorts,
  contextStartRow,
  openContextTracked,
} from './context-session-open.js'
import { type DispatchContext, HookEngine, sessionHookPorts } from './hooks/engine.js'
import { type CoreLoopEventRegistry, LoopEventRegistry } from './loop/events.js'
import { bindRefinement, captureRefinement } from './refinement/capture.js'
import type { RefinementDeps } from './refinement/scheduler.js'
import type { RefinementTriggerSink } from './refinement/triggers.js'
import { HookRegistry } from './registry/hooks.js'
import { ResourceRegistry } from './registry/resources.js'
import { SlotRegistry } from './registry/slots.js'
import { ToolRegistry } from './registry/tools.js'
import type { ContractRef } from './request/derive.js'
import { APPEND_REFUSED, appendToSystemPromptConfig } from './request/system-prompt.js'
import type { CurrentRuntimeLookup, RuntimePromptPreloader } from './runtime/current.js'
import { opensAsChild } from './step/child-session.js'
import { CORE_OPS, type CoreOpName, replacementFor, validateReplacements } from './step/reentry.js'
import {
  type CompactionPort,
  type HookPort,
  noopHooks,
  type Operation,
  type ReplacementOperation,
  type SessionDeps,
  SessionImpl,
} from './step/session.js'
import { restoreToolFilter } from './step/tool-filter.js'

export { CORE_DIAG_NAMES, type CoreDiagName } from './kernel-diagnostics.js'

export type KernelOptions = {
  childRoles?: ChildRolePort
  systemPrompt?: SessionOptions['systemPrompt']
  /** Host binds public child providers to Core-minted parent facts. */
  loopChildren?: (parent: ChildAgentParentScope) => ChildAgentSessionService
  toolRuntimes?: ToolRuntimeRegistryPort
  toolPolicies?: ToolPolicyRegistryPort
  loopEvents?: CoreLoopEventRegistry
  loops?: LoopRegistryPort
  loop?: LoopSelection
  storage: StorageAdapter
  seams: SeamImplementations
  provider: Provider
  withModelSnapshot?: <T>(operation: () => Promise<T>) => Promise<T>
  operations?: Operation[]
  contract: ContractRef
  contractForModel?: (target: { route: string; model: string }) => ContractRef
  preset: PresetView
  children?: ChildrenFactory
  /**
   * Host admission for a spawned child's run. The run outlives the tool call that started it, so
   * the Host admits it as its own turn; without this port it runs unadmitted.
   */
  detachedChildRun?: <T>(run: () => Promise<T>) => Promise<T>
  hooks?: HookPort
  /** The engine is session-owned but reads the Kernel's shared registration table. */
  hooksFactory?: (session: SessionImpl, hooks: HookEngine) => HookPort
  /** Host-owned dynamic lease lookup for callbacks registered after Kernel construction. */
  hookLeaseFor?: (source: string) => HookContext['lease'] | undefined
  /** Retains only Host-minted SessionRef capabilities by exact object identity. */
  retainSessionRefIdentity?: (session: HookContext['session']) => boolean
  /**
   * A Host-only request contribution. Core calls it with the current accepted prompt immediately
   * before request assembly; unlike an extension hook, no extension receives that raw prompt.
   */
  runtimePromptPreloader?: RuntimePromptPreloader
  /**
   * Whether the refinement experience (fixed guidance, entry snapshot, update notes) is delivered on
   * the next primary request. Read before each request; omitted or false sends none of it and writes
   * no row for it, so requests are exactly what they were without refinement. Also read as each
   * session opens: a session opened while it is false keeps running without refinement and is never
   * offered the refinement tools, even after it turns true (`refinement/capture.ts`).
   */
  refinementEnabled?: () => boolean
  /** Takes automatic refinement candidates; read only while `refinementEnabled` is true. */
  refinementTriggers?: RefinementTriggerSink
  /** The refinement switch and the plugin planner each session's refinement facade runs with. */
  refinement?: RefinementDeps
  /** Host-owned lookup of the generation currently published for an open session. */
  currentRuntime?: CurrentRuntimeLookup
  /** Host visibility rules for the assembly registry when no runtime scope is published. */
  fallbackToolView?: (tools: ToolRegistry) => ToolRegistry
  /** Host-owned overlay apply. Core setPreset calls this and never talks to Cordis. */
  sessionOverlay?: import('./runtime/overlay.js').SessionOverlayPort
  compaction?: CompactionPort
  clock?: Clock
  ids?: IdMinter
  timers?: Timers
  loopStepTimeoutMs?: number
  closeDrainMs?: number
  fsOps: FsOps
  /** Host selects one session-pinned memory provider; omission preserves deployments without it. */
  memoryFor?: (input: {
    key: string
    workspaceRoot: string
    /** A child session (delegated, role or fork): it gets no task-experience notes of its own. */
    child?: boolean
  }) => import('@agnes/extension-api').MemorySession | undefined
  trustedMemorySession?: SessionDeps['trustedMemorySession']
  memoryPreEffectProof?: SessionDeps['memoryPreEffectProof']
  /** Trusted Host classification for file paths with independently enforced domain gates. */
  commandPathScopeFor?: (input: {
    workspaceRoot: string
    memory?: import('@agnes/extension-api').MemorySession
    workspaceInvocation?: WorkspaceInvocationPort
  }) => NonNullable<SessionDeps['commandPathScope']>
  netFetch: ToolContextDeps['netFetch']
  publicFetch?: ToolContextDeps['publicFetch']
  /** Trusted resolved profile approval mode; only trusted profile resolution may set `off`. */
  toolPolicySettings?: SessionDeps['toolPolicySettings']
  approvalMode?: ApprovalMode
  /** Host-private dispatch attestation; extensions never receive this port. */
  hostToolDispatch?: HostToolDispatchPort
  /** Host-private artifact/media ports; auxiliary admission remains a non-root Core capability. */
  requestMedia?: SessionDeps['requestMedia']
  /** Host-owned whole-wire image token bound used only when the provider cannot count images. */
  imageInputTokenFallback?: SessionDeps['imageInputTokenFallback']
  onRunFailure?: SessionDeps['onRunFailure']
  logger?: Logger
  agnesVersion?: string
  /** What this build is and where it runs, written into every session's first row. */
  build?: SessionDeps['build']
  /** Host-resolved session owner by session key, asked per tool call; undefined when unknown. */
  sessionPrincipal?: SessionDeps['sessionPrincipal']
  leaseTtlMs?: number
  /** Shared reconcile gate handed to every session this Kernel assembles, including descendants. */
  quiet?: NonNullable<SessionImpl['d']['quiet']>
  /** Host publication admission shared by every session and descendant. */
  workspacePublication?: NonNullable<SessionImpl['d']['workspacePublication']>
  /** Host-owned permanent approval store. Without it no permanent grant is read or written. */
  approvalGrants?: import('@agnes/core-effects/effects/seams').ApprovalGrantsPort
  /**
   * Under full access, run a detected bulk deletion without asking a person. For a Host nobody can answer
   * and whose machine is thrown away afterwards. Hard-blocked commands stay refused.
   */
  allowBulkDelete?: true
}
export type { RuntimePromptPreload } from './runtime/current.js'
export type SessionOptions = {
  context?: ContextSessionOpen
  scopedPermission?: boolean
  uiComponentDeclarations?: import('./execution/turn/navigation-card.js').UiComponentDeclarationsLookup
  /** Trusted Host input gate, evaluated under the Core inbox writer lock. */
  inputAdmission?: SessionDeps['inputAdmission']
  roleDelegation?: RoleDelegation
  /**
   * Hold calls whose shell text trips an outward command rule for a person, and refuse terminals and
   * persistent shells. Best effort, not a boundary. Set by the Host as it opens the session, on every
   * open: it is not persisted. Children and forks of an open parent that has it inherit it, and an
   * open session cannot turn it off.
   */
  outwardCommandRules?: true
  systemPrompt?: {
    config: () => Promise<import('@agnes/protocol').SystemPromptConfig>
    resolve(selection?: { id: string; version: string }): import('@agnes/extension-api').SystemPromptProvider
  }
  toolFilter?: import('@agnes/extension-api').ChildAgentToolFilter
  /** Owner text appended to a NEW session's pinned prompt (closing instructions); refused on resume or fork. */
  systemPromptAppend?: string
  loop?: LoopSelection
  /** Host defaults affect new sessions only; reopening uses the ledger identity. */
  defaultLoop?: LoopSelection | (() => Promise<LoopSelection | undefined>)
  actor: Actor
  preset?: PresetView
  resolvedProfileHash: string | null
  resolvedPresetHash?: string
  /** The authorization-relevant part of the profile; durable approval grants bind to it, not to the whole hash. */
  policyDigest?: string | null
  seams?: Partial<SeamImplementations>
  cwd: string
  writerRunId: string
  historySignal?: AbortSignal
  onHistoryProgress?: (progress: { verifiedSeq: number; lastSeq: number }) => void
  lane?: string
  /** Host runtime identity carried unchanged into the assembled session. */
  workspaceRuntime?: SessionWorkspaceRuntime
  /** Safe authority identity retained after the raw workspace runtime is consumed. */
  workspaceIdentity?: import('@agnes/core-effects/workspace/runtime').WorkspaceSessionIdentity
  /** Sole invocation lease owner for every workspace capability used by this session. */
  workspaceInvocation?: WorkspaceInvocationPort
  /** Unique Host-owned close delegate for this session's runtime. */
  workspaceLease?: SessionWorkspaceLifecycle
  /** Host reservation port inherited by descendants opened by the default child factory. */
  childWorkspaceRuntime?: ChildWorkspaceRuntimePort
  /** A same-Kernel immutable prefix used by the default child-session factory. */
  parent?: { key: SessionKey; boundarySeq: Seq }
  /**
   * A new session opens without dispatching `session_start`, so nothing lands after its session/start
   * before the caller writes. For an importer filling the ledger verbatim: native rows point at each
   * other by sequence number. A resumed session ignores this and gets its hooks as always.
   */
  requireNew?: boolean
  skipSessionStartHooks?: boolean
  /** Written into a new session's session/start; an importer's record of where the ledger came from. */
  imported?: SessionStart['imported']
  delegation?: NonNullable<SessionStart['delegation']>
}

const noop = () => undefined
const NO_LOG: Logger = { debug: noop, info: noop, warn: noop, error: noop }
// A far-future, unbounded grant. The `lease` field on HookContext exists for turn-scoped events
// (tool_call, before_step, ...) where an extension's remaining execution budget is meaningful; the
// three lifecycle events dispatched below (session_start / resources_discover / shutdown) share the
// same context shape without sharing that meaning, so they get a permissive stand-in rather than a
// real per-extension grant.
const NO_LEASE: HookContext['lease'] = Object.freeze({
  expiresAt: '9999-12-31T23:59:59.999Z',
  scope: Object.freeze({}),
  budget: Object.freeze({ remaining: Number.MAX_SAFE_INTEGER }),
})

/**
 * Kernel-level lifecycle events are dispatched once per session open/close, never inside a running
 * turn, so they get a fresh signal rather than a turn's `AbortController` — there is no in-flight
 * work for them to inherit cancellation from, and reusing a session's turn signal would risk handing
 * an already-aborted one to `shutdown` (which fires after the session's own controller is aborted).
 */
function lifecycleContext(session: SessionImpl, logger: Logger, replayed: boolean): DispatchContext {
  return {
    session: { key: session.key, lane: session.lane, workspaceRoot: session.workspaceRoot },
    replayed,
    signal: new AbortController().signal,
    lease: NO_LEASE,
    log: logger,
  }
}

/** Default owner for registry-backed lifecycle hooks when no richer per-session port is fitted. */
function lifecyclePort(session: SessionImpl, hooks: HookEngine, logger: Logger): HookPort {
  return {
    ...noopHooks,
    async sessionStart(payload) {
      const replayed = payload.reason === 'resume'
      await hooks.dispatch('session_start', () => payload, lifecycleContext(session, logger, replayed))
      if (replayed)
        await hooks.dispatch(
          'resources_discover',
          () => ({
            actor: session.d.actor,
            cwd: payload.cwd,
            registered: session
              .currentResources()
              .snapshot()
              .map((record) => record.entry),
          }),
          lifecycleContext(session, logger, true),
        )
    },
    async shutdown() {
      await hooks.dispatch('shutdown', () => ({ reason: 'close' }), lifecycleContext(session, logger, false))
    },
    async subagentStart(payload) {
      await hooks.dispatch('subagent_start', () => payload, lifecycleContext(session, logger, false))
    },
    async subagentEnd(payload) {
      await hooks.dispatch('subagent_end', () => payload, lifecycleContext(session, logger, false))
    },
  }
}

/** The composition root: it fits the seams, opens ledgers, and hands back assembled sessions. */
export class Kernel {
  static readonly contextHistory = Object.freeze({ authEpoch, readContextPrefix })
  readonly toolRuntimes: ToolRuntimeRegistryPort
  readonly toolPolicies: ToolPolicyRegistryPort
  readonly loopEvents: CoreLoopEventRegistry
  readonly loops: LoopRegistryPort
  readonly tools = new ToolRegistry()
  readonly sessions = new Map<SessionKey, SessionImpl>()
  private readonly sessionOpenedListeners = new Set<(session: SessionImpl) => void>()
  readonly clock: Clock
  readonly ids: IdMinter
  // Computed once from the fitted seam at construction; every session's hook engine reuses it.
  private readonly platform: PlatformFacts
  readonly hooks: HookEngine
  readonly invariants: InvariantRegistry
  readonly projections = new ProjectionRegistry()
  readonly slots = new SlotRegistry()
  readonly resources = new ResourceRegistry()
  // Held separately from `hooks` because `HookEngine` does not expose the underlying registry's
  // `registrations(source)` — it only re-exposes `on`/`snapshot`/`resetTurn`/`dispatch`. Keeping this
  // reference lets `Kernel.registrations()` aggregate hook ownership without adding a pass-through
  // method to a file outside this task's scope (`hooks/engine.ts`).
  private readonly hookRegistry = new HookRegistry()
  private readonly factoryHooks = new WeakSet<HookPort>()

  private constructor(readonly o: KernelOptions) {
    this.toolRuntimes = o.toolRuntimes ?? new ToolRuntimeRegistry()
    this.toolPolicies = o.toolPolicies ?? new ToolPolicyRegistry()
    this.loopEvents = o.loopEvents ?? new LoopEventRegistry()
    this.loops = o.loops ?? new LoopRegistry()
    this.clock = o.clock ?? (() => Date.now())
    this.ids = o.ids ?? defaultIds(this.clock)
    const logger = o.logger ?? NO_LOG
    this.platform = platformFacts(o.seams.platform)
    this.hooks = this.createHookEngine(logger, o.preset)
    this.invariants = new InvariantRegistry()
    this.invariants.register('@agnes/core', CORE_CHECKS)
    this.invariants.mode =
      o.preset.telemetry.invariants === 'strict' ? 'strict' : o.preset.telemetry.invariants ? 'on' : 'off'
  }

  /** Scheduling and quota are per session; only immutable registration ownership is shared. */
  private createHookEngine(logger: Logger, preset: PresetView, session?: SessionImpl): HookEngine {
    return new HookEngine(
      {
        onFailure: (failure) => logger.warn('hook failed', failure as never),
        diag: (name, data) => logger.warn(`x/core/${name}`, data as never),
        eventsPerTurn: preset.ext.eventsPerTurn,
        platform: this.platform,
        ...sessionHookPorts(session),
        toolResultMaxBytes: preset.tools.outputMaxBytes,
        ...(this.o.hookLeaseFor ? { leaseFor: this.o.hookLeaseFor } : {}),
        ...(this.o.retainSessionRefIdentity
          ? { retainSessionRefIdentity: this.o.retainSessionRefIdentity }
          : {}),
      },
      this.hookRegistry,
    )
  }

  /**
   * Fails closed on a missing seam rather than substituting a default. A default approval seam is
   * one that says yes, and a default ledger is one that bills nothing: the absence of an
   * implementation is a deployment that has not decided, not a deployment that decided to allow.
   */
  static create(o: KernelOptions): Kernel {
    if (o.hooks && o.hooksFactory) throw new CoreError('E_ENVELOPE', 'choose hooks or hooksFactory')
    for (const name of SEAM_NAMES)
      if (!o.seams[name] || typeof o.seams[name] !== 'object') throw new CoreError('E_SEAM_MISSING', name)
    validateReplacements(o.operations ?? [])
    return new Kernel(o)
  }

  get(key: SessionKey): SessionImpl | undefined {
    return this.sessions.get(key)
  }

  /** Clear per-session seam decisions after the Host publishes a new dynamic seam provider. */
  invalidateSeams(): void {
    for (const session of this.sessions.values()) session.d.runtime.invalidate()
  }

  /** Called right after a session enters the `sessions` table, whether created or resumed. */
  onSessionOpened(listener: (session: SessionImpl) => void): () => void {
    this.sessionOpenedListeners.add(listener)
    return () => void this.sessionOpenedListeners.delete(listener)
  }

  private notifySessionOpened(session: SessionImpl): void {
    for (const listener of [...this.sessionOpenedListeners]) {
      try {
        listener(session)
      } catch {
        // A listener must not disturb session creation.
      }
    }
  }

  /** All Core-owned registrations, for complete owner cleanup verification. */
  registrations(source: string): string[] {
    return [
      ...this.tools.registrations(source),
      ...this.hookRegistry.registrations(source),
      ...this.slots.registrations(source),
      ...this.resources.registrations(source),
      ...this.projections.registrations(source),
    ]
  }

  private readonly construction = new AbortController()
  private readonly creating = new Set<Promise<SessionImpl>>()
  private readonly sessionContexts = new WeakMap<SessionImpl, ContextSessionOpen>()
  private closing?: Promise<void>

  private readonly commandRules = (o: SessionOptions) =>
    o.outwardCommandRules === true || (o.parent && this.get(o.parent.key))?.d.outwardCommandRules === true

  session(key: SessionKey, so: SessionOptions): Promise<SessionImpl> {
    if (isProfileDecisionJournal(key))
      return Promise.reject(new CoreError('E_ENVELOPE', 'Reserved decision journal scope'))
    if (this.construction.signal.aborted) return Promise.reject(new CoreError('E_CLOSED', 'kernel closed'))
    const opened = this.openSession(key, so).finally(() => this.creating.delete(opened))
    this.creating.add(opened)
    return opened
  }

  private async bindSessionScope(session: SessionImpl, options: SessionOptions): Promise<void> {
    if (options.toolFilter) bindChildSessionToolFilter(session, options.toolFilter)
    const parentKey = options.parent?.key ?? session.d.log.parent?.key
    if (parentKey) await session.inheritAutomaticPermissions(this.sessions.get(parentKey))
  }

  private async openSession(key: SessionKey, so: SessionOptions): Promise<SessionImpl> {
    const preset = so.preset ?? this.o.preset
    const lane = so.lane ?? 'main'
    let existing = this.sessions.get(key)
    if (existing?.closingOrClosed) {
      // Wait for shutdown and lease release; failed cleanup must not be bypassed by reopening.
      await existing.close()
      if (this.sessions.get(key) === existing) this.sessions.delete(key)
      existing = this.sessions.get(key)
    }
    // A cached session is handed back only to a caller asking for the session it already is. The
    // key alone is not that question: `actor` is what `runtime.authorize` decides against and what
    // every decision request is derived from, so returning the cached instance to a second caller
    // silently runs that caller's work as the first caller's principal. The same holds one field
    // over for the writer lease, the working directory, the lane and the preset — a mismatch is a
    // deployment error, and it fails closed rather than resolving in the first caller's favour.
    if (existing && so.requireNew) throw new CoreError('E_LANE_BUSY', 'import target is not fresh')
    if (existing) {
      const want = {
        actor: so.actor.id,
        role: so.actor.role,
        org: so.actor.org,
        lane,
        cwd: so.cwd,
        preset: preset.name,
        writerRunId: so.writerRunId,
        ...(so.loop ? { loop: loopKey(so.loop) } : {}),
        parentKey: so.parent?.key,
        parentBoundary: so.parent?.boundarySeq,
      }
      const have = {
        actor: existing.d.actor.id,
        role: existing.d.actor.role,
        org: existing.d.actor.org,
        lane: existing.lane,
        cwd: existing.d.cwd,
        preset: existing.preset.name,
        writerRunId: existing.writerRunId,
        ...(so.loop ? { loop: loopKey(existing.loop) } : {}),
        parentKey: existing.d.log.parent?.key,
        parentBoundary: existing.d.log.parent?.boundarySeq,
      }
      for (const [k, v] of Object.entries(want))
        if (v !== (have as Record<string, unknown>)[k])
          throw new CoreError('E_LANE_BUSY', `session ${key} is already open with a different ${k}`, {
            field: k,
          })
      // Per-session seam overrides cannot be reconciled after assembly either: the runtime is built
      // once and a second caller's overrides would simply not be fitted.
      if (so.seams && Object.keys(so.seams).length > 0)
        throw new CoreError('E_LANE_BUSY', `session ${key} is already open; seams cannot be refitted`)
      // Asking for command rules must not hand back a session running without them; an open session
      // that has them keeps them for a caller that does not ask.
      if (this.commandRules(so) && !existing.d.outwardCommandRules)
        throw new CoreError('E_LANE_BUSY', `session ${key} is already open without outward command rules`, {
          field: 'outwardCommandRules',
        })
      if (so.parent) await existing.inheritAutomaticPermissions(this.sessions.get(so.parent.key))
      return existing
    }
    const logger = this.o.logger ?? NO_LOG
    // The one obligation core keeps now that it no longer compares paths itself: the file system a
    // session is about to be given has to refuse what the sandbox says it refuses. Checked before
    // the writer lease is taken, so a deployment that got this wrong fails at open rather than
    // holding a lease nobody can take back - and before the first tool call rather than after it.
    const fitted = { ...this.o.seams, ...(so.seams ?? {}) }
    const fsOps = so.workspaceRuntime?.fs ?? this.o.fsOps
    await assertFsEnforces(fsOps, fitted.sandbox.fsPolicy())
    let context = so.context
    let forked: Awaited<ReturnType<SessionImpl['d']['log']['forkInto']>> | undefined
    const requestedLoop = async () =>
      so.loop ??
      (typeof so.defaultLoop === 'function' ? await so.defaultLoop() : so.defaultLoop) ??
      preset.loop ??
      this.o.loop ??
      LEGACY_LOOP
    if (so.parent) {
      const selection = await requestedLoop()
      this.loops.resolve(selection)
      const parent = this.sessions.get(so.parent.key)
      if (!parent)
        throw new CoreError('E_DEPTH_EXCEEDED', `parent session ${so.parent.key} is not open`, {
          parent: so.parent.key,
        })
      const childWorkspace = so.workspaceIdentity ?? so.workspaceRuntime?.identity
      if (parent.d.log.contextIdentity && childWorkspace?.sessionKey === key)
        context ??= this.sessionContexts.get(parent)?.forChild?.(childWorkspace, so.parent.boundarySeq)
      forked = await parent.d.log.forkInto(so.parent.boundarySeq, key, {
        commitCheck: () => {
          if (parent.closingOrClosed) throw new CoreError('E_CLOSED', 'parent session closed')
        },
        actor: so.actor,
        agnesVersion: this.o.agnesVersion ?? '0.0.0',
        ...(this.o.build ? { build: this.o.build } : {}),
        preset: preset.name,
        ...(preset.permission ? { permission: preset.permission } : {}),
        resolvedProfileHash: so.resolvedProfileHash,
        ...(so.resolvedPresetHash ? { resolvedPresetHash: so.resolvedPresetHash } : {}),
        writerRunId: so.writerRunId,
        lane,
        loop: selection,
        modelSelections: Object.entries(preset.model.id).flatMap(([slot, model]) => {
          const route = preset.model.route[slot]
          return model && route
            ? [
                {
                  slot,
                  route,
                  model,
                  ...(preset.model.thinking[slot] === undefined
                    ? {}
                    : { thinking: preset.model.thinking[slot] }),
                  ...(preset.model.contextWindow?.[slot] === undefined
                    ? {}
                    : { contextWindow: preset.model.contextWindow[slot] }),
                },
              ]
            : []
        }),
        ...(so.delegation ? { delegation: so.delegation } : {}),
        ...(context?.pins ? { contextPipeline: context.pins } : {}),
      })
      const path = forkPaths.get(forked)
      forkPaths.delete(forked)
      if (path?.path === 'cold-open')
        logger.warn('delegated child opened cold', { path: path.path, reason: path.reason })
    }
    // openTracked owns the SurfaceCache: it replays the ledger into it on open and keeps it live
    // through onAppended. A second one built here would never be fed, so session.surface() would
    // report nothing and the model would never see the conversation.
    let tracked: Awaited<ReturnType<typeof openTracked>>
    try {
      tracked = await openContextTracked(
        {
          storage: this.o.storage,
          verification: {
            ...(so.onHistoryProgress ? { onProgress: so.onHistoryProgress } : {}),
            ...(so.historySignal ? { signal: so.historySignal } : {}),
          },
          key,
          writerRunId: so.writerRunId,
          ttlMs: this.o.leaseTtlMs ?? 30_000,
          ids: this.ids,
          clock: this.clock,
          lane,
          ...(forked ? { existing: forked } : {}),
          ...(this.o.timers ? { timers: this.o.timers } : {}),
          ...(this.o.loopStepTimeoutMs ? { loopStepTimeoutMs: this.o.loopStepTimeoutMs } : {}),
        },
        context,
        async () => contextStartRow(key, so, preset, await requestedLoop(), this.o),
        so.actor,
      )
      if (forked) forkChecks.get(forked)?.()
    } catch (error) {
      // Abandoned rather than closed: a writer whose open never finished is marked faulted before its
      // lease is handed back.
      await forked?.abandon().catch(bestEffort(logger, 'fork-abandon'))
      throw error
    }
    const { log, tracker, surface, ui, registersRebuilt } = tracked
    let session!: SessionImpl
    let memory: import('@agnes/extension-api').MemorySession | undefined
    let factoryPort: HookPort | undefined
    try {
      so.historySignal?.throwIfAborted()
      forkChecks.get(log)?.()
      if (so.requireNew && !log.created) throw new CoreError('E_LANE_BUSY', 'import target is not fresh')
      let systemPrompt: import('./request/system-prompt.js').PinnedSystemPrompt | undefined
      let loopFactory: LoopFactory
      const promptPort = so.systemPrompt ?? this.o.systemPrompt
      const persistedPrompt = tracker.state.session?.systemPrompt
      if (persistedPrompt && !promptPort)
        throw new CoreError('E_ENVELOPE', 'pinned system prompt provider is unavailable')
      if (
        so.systemPromptAppend !== undefined &&
        (!promptPort || (tracker.state.session && !log.created) || so.parent)
      )
        throw new CoreError(
          'E_ENVELOPE',
          'system prompt append applies only to a new session',
          APPEND_REFUSED,
        )
      if (promptPort) {
        const parentPrompt = so.parent ? this.sessions.get(so.parent.key)?.d.systemPrompt : undefined
        const config: import('@agnes/protocol').SystemPromptConfig = tracker.state.session
          ? structuredClone(persistedPrompt?.config ?? {})
          : parentPrompt
            ? structuredClone(parentPrompt.config)
            : so.systemPromptAppend === undefined
              ? await promptPort.config()
              : appendToSystemPromptConfig(await promptPort.config(), so.systemPromptAppend)
        const identity =
          persistedPrompt?.provider ??
          (parentPrompt
            ? { id: parentPrompt.provider.id, version: parentPrompt.provider.version }
            : config.provider)
        systemPrompt = { config: structuredClone(config), provider: promptPort.resolve(identity) }
      }
      const selection = tracker.state.session
        ? (tracker.state.session.loop ?? LEGACY_LOOP)
        : await requestedLoop()
      try {
        loopFactory = this.loops.resolve(selection)
      } catch (error) {
        // Session opening retains its published missing-loop code; registry callers receive ProviderError.
        if (error instanceof ProviderError && error.code === 'E_PROVIDER_UNKNOWN')
          throw new CoreError('E_LOOP_MISSING', error.message, { loop: selection })
        throw error
      }
      const workspaceInvocation = so.workspaceInvocation ?? so.workspaceRuntime?.invocation
      const workspaceIdentity = so.workspaceIdentity ?? so.workspaceRuntime?.identity
      const quietGroup = so.parent ? (this.sessions.get(so.parent.key)?.d.quietGroup ?? so.parent.key) : key
      const runtime = new SeamRuntime(fitted, preset, {
        clock: this.clock,
        onFailure: (f) => logger.warn('seam failed', { ...f }),
        ...(this.o.timers ? { timers: this.o.timers } : {}),
        ...(this.o.loopStepTimeoutMs ? { loopStepTimeoutMs: this.o.loopStepTimeoutMs } : {}),
        ...(workspaceInvocation ? { workspaceInvocation } : {}),
        ...(this.o.workspacePublication ? { workspacePublication: this.o.workspacePublication } : {}),
        ...(this.o.approvalGrants ? { approvalGrants: this.o.approvalGrants } : {}),
      })
      // The Operation, if any, standing in for each of core's own named step-machine segments. Built
      // once per session here (rather than read fresh by whatever eventually dispatches on it) because
      // `this.o.operations` is a Kernel-wide, assembly-time list — it cannot change under a running
      // session, so there is nothing to gain from recomputing it per step.
      const segments = Object.fromEntries(
        CORE_OPS.map((n) => [n, replacementFor(this.o.operations ?? [], n)] as const),
      ) as Partial<{ [K in CoreOpName]: ReplacementOperation<K> | undefined }>
      const capturedRole = await readRoleDelegation(this.o.storage, key)
      if (capturedRole) so = { ...so, actor: capturedRole.actor, roleDelegation: capturedRole }
      const children = this.o.children ?? new KernelChildren(this, () => session)
      // Whether this session runs task experience, decided once as it opens (refinement/capture.ts).
      const child = opensAsChild(log, tracker.state, so.roleDelegation)
      const refinement = await captureRefinement(this.o, {
        parent: so.parent ? this.sessions.get(so.parent.key) : undefined,
        child,
        reopened: !forked && Boolean(tracker.state.session),
        scan: (q) => log.scan(q),
      })
      const fallback = this.o.fallbackToolView?.(this.tools) ?? this.tools
      const sessionTools = sessionToolView(so.toolFilter, refinement.hiddenTools)
      const workspaceRoot = workspaceIdentity?.canonicalRoot ?? so.cwd
      memory = this.o.memoryFor?.({ key, workspaceRoot, child })
      session = new SessionImpl({
        ...contextSessionPorts(context, log),
        ...(so.uiComponentDeclarations ? { uiComponentDeclarations: so.uiComponentDeclarations } : {}),
        ...(so.inputAdmission ? { inputAdmission: so.inputAdmission } : {}),
        ...(this.o.commandPathScopeFor
          ? {
              commandPathScope: this.o.commandPathScopeFor({
                workspaceRoot,
                ...(memory ? { memory } : {}),
                ...(workspaceInvocation ? { workspaceInvocation } : {}),
              }),
            }
          : {}),
        ...(memory ? { memory } : {}),
        ...(this.o.trustedMemorySession ? { trustedMemorySession: this.o.trustedMemorySession } : {}),
        ...(this.o.memoryPreEffectProof ? { memoryPreEffectProof: this.o.memoryPreEffectProof } : {}),
        ...(so.roleDelegation ? { roleDelegation: so.roleDelegation } : {}),
        ...(this.commandRules(so) ? { outwardCommandRules: true as const } : {}),
        ...(this.o.allowBulkDelete ? { allowBulkDelete: true as const } : {}),
        ...(so.delegation ? { delegation: so.delegation } : {}),
        ...(this.o.childRoles ? { childRoles: this.o.childRoles } : {}),
        log,
        tracker,
        surface,
        ui,
        slotFills: () => {
          const deadline = Date.now() + 1000
          return this.slots.snapshot(
            { key, lane, workspaceRoot },
            { remainingMs: () => deadline - Date.now() },
          )
        },
        lane,
        runtime,
        provider:
          log.contextIdentity && context?.provider ? context.provider(this.o.provider) : this.o.provider,
        loopFactory,
        loopSourcePackage: this.loops
          .catalog()
          .find((item) => item.id === loopFactory.id && item.version === loopFactory.version)?.sourcePackage,
        ...(this.o.loopChildren ? { bindLoopChildren: this.o.loopChildren } : {}),
        ...(so.toolFilter ? { loopChildToolFilter: so.toolFilter } : {}),
        toolRuntimes: this.toolRuntimes,
        toolPolicies: this.toolPolicies,
        loopEvents: this.loopEvents,
        loopResume: !forked && !log.created && Boolean(tracker.state.session),
        ...(this.o.withModelSnapshot ? { withModelSnapshot: this.o.withModelSnapshot } : {}),
        registry: sessionTools?.(fallback) ?? fallback,
        resources: this.resources,
        ...(this.o.currentRuntime
          ? {
              currentRuntime: sessionTools
                ? narrowedRuntime(this.o.currentRuntime, sessionTools)
                : this.o.currentRuntime,
            }
          : {}),
        ...(this.o.sessionOverlay ? { sessionOverlay: this.o.sessionOverlay } : {}),
        ...(systemPrompt ? { systemPrompt } : {}),
        operations: this.o.operations ?? [],
        preset,
        contract: this.o.contract,
        ...(this.o.contractForModel ? { contractForModel: this.o.contractForModel } : {}),
        children,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        // Root sessions and children both carry their binding as identity; a child inherits its
        // parent's extras and runs under the parent's policy as ceiling, so the list stays honest.
        ...(workspaceIdentity?.extraRoots?.length ? { extraDirectories: workspaceIdentity.extraRoots } : {}),
        ...(workspaceInvocation ? { workspaceInvocation } : {}),
        ...(this.o.workspacePublication ? { workspacePublication: this.o.workspacePublication } : {}),
        ...(so.workspaceLease ? { workspaceLease: so.workspaceLease } : {}),
        ...(so.childWorkspaceRuntime ? { childWorkspaceRuntime: so.childWorkspaceRuntime } : {}),
        ids: this.ids,
        clock: this.clock,
        ...(so.scopedPermission ? { scopedPermission: true } : {}),
        actor: so.actor,
        resolvedProfileHash: so.resolvedProfileHash,
        ...(so.resolvedPresetHash ? { resolvedPresetHash: so.resolvedPresetHash } : {}),
        ...(so.policyDigest ? { policyDigest: so.policyDigest } : {}),
        ...(so.imported ? { imported: so.imported } : {}),
        cwd: so.cwd,
        netFetch: this.o.netFetch,
        ...(this.o.publicFetch ? { publicFetch: this.o.publicFetch } : {}),
        ...(this.o.toolPolicySettings ? { toolPolicySettings: this.o.toolPolicySettings } : {}),
        ...(so.roleDelegation
          ? { approvalMode: 'manual' as const }
          : this.o.approvalMode
            ? { approvalMode: this.o.approvalMode }
            : {}),
        ...(this.o.hostToolDispatch ? { hostToolDispatch: this.o.hostToolDispatch } : {}),
        ...(this.o.requestMedia ? { requestMedia: this.o.requestMedia } : {}),
        ...(this.o.imageInputTokenFallback
          ? { imageInputTokenFallback: this.o.imageInputTokenFallback }
          : {}),
        logger,
        ...(this.o.onRunFailure ? { onRunFailure: this.o.onRunFailure } : {}),
        ...(this.o.sessionPrincipal ? { sessionPrincipal: this.o.sessionPrincipal } : {}),
        invariants: this.invariants,
        segments,
        ...(this.o.timers ? { timers: this.o.timers } : {}),
        ...(this.o.loopStepTimeoutMs ? { loopStepTimeoutMs: this.o.loopStepTimeoutMs } : {}),
        ...(this.o.closeDrainMs ? { closeDrainMs: this.o.closeDrainMs } : {}),
        ...(this.o.hooks ? { hooks: this.o.hooks } : {}),
        ...(this.o.compaction ? { compaction: this.o.compaction } : {}),
        ...(this.o.runtimePromptPreloader ? { runtimePromptPreloader: this.o.runtimePromptPreloader } : {}),
        ...refinement.deps,
        ...(this.o.quiet ? { quiet: this.o.quiet, quietGroup } : {}),
        agnesVersion: this.o.agnesVersion ?? '0.0.0',
        ...(this.o.build ? { build: this.o.build } : {}),
      })
      bindRefinement(session, refinement)
      await this.bindSessionScope(session, so)
      if (children instanceof KernelChildren) bindChildFactory(session.key, children)
      const sessionHooks = this.createHookEngine(logger, preset, session)
      let resumed = false
      const creationSignal = AbortSignal.any([
        this.construction.signal,
        ...(so.historySignal ? [so.historySignal] : []),
      ])
      const cancelCreation = () => {
        void session.close().catch(bestEffort(logger, 'cancelled-session-close'))
      }
      creationSignal.addEventListener('abort', cancelCreation, { once: true })
      try {
        creationSignal.throwIfAborted()
        forkChecks.get(log)?.()
        if (this.o.hooksFactory) {
          const hooks = this.o.hooksFactory(session, sessionHooks)
          if (
            !hooks ||
            !['beforeStep', 'toolCall', 'turnStopping', 'context', 'beforeRequest'].every(
              (name) => typeof (hooks as unknown as Record<string, unknown>)[name] === 'function',
            )
          )
            throw new CoreError('E_ENVELOPE', 'invalid session hook factory result')
          if (this.factoryHooks.has(hooks))
            throw new CoreError('E_ENVELOPE', 'hook factory reused a session port')
          this.factoryHooks.add(hooks)
          factoryPort = hooks
          session.hooks = hooks
        } else if (!this.o.hooks) {
          // SessionImpl is the sole lifecycle caller. This default keeps Kernel-owned registrations
          // live without adding a second dispatch beside a fitted hooksFactory port.
          session.hooks = lifecyclePort(session, sessionHooks, logger)
        }
        so.historySignal?.throwIfAborted()
        // Before anything can resume or run: a damaged filter row refuses the open, never "no filter".
        await restoreToolFilter(session)
        const reason = forked || log.created ? 'new' : session.state.session ? 'resume' : 'new'
        resumed = reason === 'resume'
        await session.start()
        if (so.roleDelegation && !capturedRole)
          await log.append([
            session.ev(ROLE_DELEGATION, so.roleDelegation, { register: ROLE_DELEGATION, ignorable: true }),
          ])
        creationSignal.throwIfAborted()
        forkChecks.get(log)?.()
        if (!(so.skipSessionStartHooks && reason === 'new'))
          await session.hooks.sessionStart?.({ reason, preset: session.preset.name, cwd: so.cwd })
        creationSignal.throwIfAborted()
        forkChecks.get(log)?.()

        if (registersRebuilt) await session.diag('registers-rebuilt', { sessionKey: key })
        if (log.recovery) {
          const [lastRecovery] = await log.scan({
            type: 'x/core/ledger-tail-recovered',
            order: 'desc',
            limit: 1,
          })
          if (
            (lastRecovery?.data as { diagnosticId?: unknown } | undefined)?.diagnosticId !==
            log.recovery.diagnosticId
          )
            await log.append([session.ev('x/core/ledger-tail-recovered', log.recovery, { ignorable: true })])
        }
        forkChecks.get(log)?.()
        if (context) this.sessionContexts.set(session, context)
        this.sessions.set(key, session)
        this.notifySessionOpened(session)
        creationSignal.throwIfAborted()
        if (resumed) await recoverChildCompletions(session)
        creationSignal.throwIfAborted()
        forkChecks.get(log)?.()
        forkChecks.delete(log)
        return session
      } finally {
        creationSignal.removeEventListener('abort', cancelCreation)
      }
    } catch (error) {
      if (factoryPort) this.factoryHooks.delete(factoryPort)
      const failures: unknown[] = [error]
      if (session) {
        if (this.sessions.get(key) === session) this.sessions.delete(key)
        try {
          await session.close()
        } catch (cleanup) {
          failures.push(cleanup)
        }
      } else {
        try {
          await memory?.close?.()
        } catch (cleanup) {
          failures.push(cleanup)
        }
        try {
          await log.close()
        } catch (cleanup) {
          failures.push(cleanup)
        }
      }
      if (failures.length > 1) throw new AggregateError(failures, 'session initialization and cleanup failed')
      throw error
    }
  }

  /**
   * Every session is closed even if one of them throws, and storage is closed either way: a lease
   * held by a session whose log refused to close is a lease nobody can take back, and the first
   * failure taking the rest of the shutdown with it is how that happens.
   */
  close(): Promise<void> {
    if (!this.closing) {
      this.construction.abort()
      this.closing = this.closeOwned()
    }
    return this.closing
  }

  private async closeOwned(): Promise<void> {
    await Promise.allSettled([...this.creating])
    const failures: unknown[] = []
    for (const s of this.sessions.values()) {
      const storage = s.d.log.storage
      if (hasChildControl(storage)) {
        const rec = await storage.lookupByKey(s.key).catch(() => null)
        if (rec && isActiveChildState(rec.state) && rec.state !== 'recovery_pending') {
          const next = rec.state === 'cancelling' ? 'cancelled' : 'failed'
          await storage.casState(s.key, rec.stateRevision, next).catch((err: unknown) => {
            failures.push(err)
          })
        }
      }
      await s.close().catch((err: unknown) => {
        failures.push(err)
      })
    }
    this.sessions.clear()
    try {
      await this.o.storage.close()
    } catch (err) {
      failures.push(err)
    }
    if (failures[0]) throw failures[0]
  }
}

export { KernelChildren } from './child/factory.js'
