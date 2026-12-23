import type { AppServerClientMethod, AppServerParams, AppServerResult } from '@agnes/protocol'
// The client object: one connection, one handshake, one validated call path.
// Everything above it (sessions, jobs, approvals) is built out of `call` / `notify`,
// so schema checking and the lazy handshake happen in exactly one place.
import {
  type AdminLoop,
  type AdminModelAdapter,
  type ApisListResult,
  type ApprovalGrantListResult,
  type ApprovalGrantRecord,
  type ApprovalGrantSessionResult,
  type AttachFilter,
  type ChildEnginesSaveParams,
  type ChildEnginesState,
  type ClientModuleEffectCallParams,
  type ClientModuleListResult,
  type ClientModuleRosterRow,
  type ClientModuleServiceCallParams,
  type ConfigAccountInput,
  type ConfigOAuthInput,
  type ConfigOAuthResult,
  type ConfigProvidersResult,
  type ConfigSaveInput,
  type ConfigSnapshot,
  type ConfigTestInput,
  type ConfigTestResult,
  type Credential,
  type Cursor,
  describeValidationErrors,
  META_KEY,
  METHODS,
  type MethodName,
  type MethodSpec,
  type PageSessionMeta,
  parseAgentRef,
  projectClientModuleRows,
  rpcError,
  type SessionApprovalGrant,
  type SessionDefaultsSnapshot,
  type SessionListParams,
  type SessionPreferences,
  type SessionRuntimeDescriptor,
  type SurfacesMountsResult,
  validateAgainst,
  validateMethod,
  type WorkspaceAddResult,
  type WorkspaceListResult,
} from '@agnes/protocol'
import { type AuthOption, type AuthProvider, jwtAuth, localAuth, portalIdentityAuth } from './auth.js'
import { BrandingCache } from './branding.js'
import { type Claim, makeClaim } from './claim.js'
import type {
  CallOptions,
  ClientEvent,
  ConnectionState,
  CreateClientOptions,
  InitializeInfo,
  InitializeResponseBody,
  NewSessionOptions,
  SessionLoadOptions,
  TransportOption,
} from './client-types.js'
import { JsonRpcError, ProtocolViolation, RequestTimeout, TransportClosed, Unsupported } from './errors.js'
import { type Disposer, Emitter } from './events.js'
import { untilAborted } from './initialize-wait.js'
import { type JournalStore, memoryJournal } from './journal.js'
import { MAX_TIMER_DELAY_MS, validateLoadTimeouts } from './load-history.js'
import { type PermissionRequest, unansweredPermission } from './permission.js'
import { Reconnector } from './reattach.js'
import { RpcConnection } from './rpc.js'
import * as scoped from './scoped-prompt.js'
import { Session } from './session.js'
import { requireAdditionalDirectories, requireForkAdditionalDirectories } from './session-directories.js'
import { loadRequestedSession, loadSessionHistory } from './session-history-request.js'
import { captureJobsReadCapability, requireJobsReadCapability } from './session-jobs-capability.js'
import { captureSessionListCapabilities, listSessions } from './session-list.js'
import { newSessionMeta } from './session-new.js'
import * as reads from './session-read-cancellation.js'
import { resendPending, submitForkCommand } from './submit.js'
import { textFor } from './text.js'
import { inprocTransport, type RpcEndpoint } from './transport/inproc.js'
import type { CloseInfo, TransportFactory } from './transport/types.js'
import { beginWorkspaceAttach } from './workspace-read-attach.js'
import { beginWorkspaceReadConnection, beginWorkspaceReadOpen } from './workspace-read-scope-state.js'

export type {
  CallOptions,
  ClientEvent,
  ConnectionState,
  CreateClientOptions,
  GapEvent,
  GenerationChangedEvent,
  InitializeInfo,
  NewSessionOptions,
  ReconnectedEvent,
  SessionLoadOptions,
  TransportOption,
} from './client-types.js'

type ProviderOptions = AppServerParams<'_agnes/v1/config.providers'> & { modelEditor: true }

function knownMethod(method: string): method is MethodName {
  return Object.hasOwn(METHODS, method)
}

// The schema type, borrowed from the validator rather than imported from the schema
// library, which is protocol's dependency and not ours.
type Schema = Parameters<typeof validateAgainst>[0]

// Reserved for generated-but-unlisted methods; empty means no call bypasses METHODS validation.
const UNLISTED: Record<string, { params?: Schema; result?: Schema }> = {}

/**
 * Calls that wait on slow work the daemon keeps doing after a client gives up: OAuth commits, provider
 * tests and saves that reach the network, and session creation, which waits for the shared worker to
 * start and assemble its Host.
 */
const SLOW_CALL_MS = 90_000
function slowCall(requestMs: number): { timeoutMs: number } {
  return { timeoutMs: Math.max(requestMs, SLOW_CALL_MS) }
}

/**
 * Reviewing an application resolves every agent it declares, one serial Host build each, so the wait
 * grows with the agent count and the machine (12 agents took 55 s on an older Intel Mac). The daemon
 * keeps working after a client gives up, so a short budget only turns a late success into an
 * unconfirmed operation.
 */
const APPLICATION_REVIEW_MS = 300_000
const APPLICATION_REVIEW_METHODS = new Set(['_agnes/v1/applications.preview', '_agnes/v1/applications.adopt'])

export class Client {
  private readonly sessionHistory = new Map<string, 'full' | 'none'>()
  private readonly restoreHistory: 'full' | 'none'
  // Connection/options stay private so consumers cannot bypass client bookkeeping or expose auth.
  private readonly conn: RpcConnection
  readonly journal: JournalStore
  readonly timeouts: {
    request: number
    initialize: number
    claim: number
    loadPreparation: number
    loadIdle: number
    loadHard: number
  }
  readonly locale: string
  readonly bufferLimit: number
  readonly claim: Claim
  readonly text = {
    blocked: (): string => textFor(this.locale).blocked,
    unavailable: (): string => textFor(this.locale).unavailable,
  }
  private readonly emitter = new Emitter<ClientEvent>()
  private state: ConnectionState = 'idle'
  private readonly auth: AuthProvider
  private initPromise: Promise<InitializeInfo> | null = null
  private initAbort: AbortController | undefined
  private closing = false
  private closePromise: Promise<void> | null = null
  private closedPromise: Promise<void> | null = null
  private clientIdCache: string | null = null
  private readonly scopedHandles = new Map<string, Session>()
  private readonly sessionTable = new Map<string, Session>()
  private readonly reconnector: Reconnector
  private brandingCache: BrandingCache | null = null
  // Latched by a `daemon.notice{kind:'shutting_down'}`: the next transport close is the
  // daemon going away on purpose, not a drop to retry through.
  shuttingDown = false

  constructor(opts: CreateClientOptions) {
    this.restoreHistory = opts.sessionRestoreHistory ?? 'full'
    const providers = {
      local: () => localAuth(),
      jwt: (o: AuthOption) => {
        if (o.kind !== 'jwt') throw new Unsupported('jwt option')
        return jwtAuth(o.token)
      },
      'portal-identity': (o: AuthOption) => {
        if (o.kind !== 'portal-identity') throw new Unsupported('portal option')
        return portalIdentityAuth(o.token)
      },
      ...(opts.authProviders ?? {}),
    } as Record<string, (o: AuthOption) => AuthProvider>
    const authOpt: AuthOption = opts.auth ?? { kind: 'local' }
    const makeAuth = providers[authOpt.kind]
    if (!makeAuth) throw new Unsupported(`auth kind ${authOpt.kind}`)
    this.auth = makeAuth(authOpt)
    this.journal = opts.journal ?? memoryJournal(opts.clientId)
    this.timeouts = {
      request: opts.timeouts?.request ?? 30_000,
      loadPreparation: opts.timeouts?.loadPreparation ?? 180_000,
      loadIdle: opts.timeouts?.loadIdle ?? 30_000,
      loadHard: opts.timeouts?.loadHard ?? 600_000,
      initialize: opts.timeouts?.initialize ?? 10_000,
      claim: opts.timeouts?.claim ?? 4_000,
    }
    if (
      !Number.isInteger(this.timeouts.initialize) ||
      this.timeouts.initialize < 0 ||
      this.timeouts.initialize > MAX_TIMER_DELAY_MS
    )
      throw new TypeError('invalid initialize timeout')
    validateLoadTimeouts(this.timeouts.loadIdle, this.timeouts.loadHard, this.timeouts.loadPreparation)
    this.locale = opts.locale ?? 'en'
    this.bufferLimit = opts.bufferLimit ?? 1000
    const factories = {
      inproc: (o: TransportOption) => inprocTransport((o as { endpoint: RpcEndpoint }).endpoint),
      ...(opts.transportFactories ?? {}),
    } as Record<string, (o: TransportOption) => TransportFactory>
    const factory = factories[opts.transport.kind]
    if (!factory) throw new Unsupported(`transport ${opts.transport.kind}`)
    this.conn = new RpcConnection(factory(opts.transport), {
      requestTimeoutMs: this.timeouts.request,
      onClose: (info) => this.onTransportClose(info),
    })
    this.reconnector = new Reconnector(this, opts.reconnect)
    this.conn.onNotification((method, params) => this.dispatchNotification(method, params))
    this.conn.onServerRequest(async (method, params) => {
      if (method !== 'session/request_permission') throw new JsonRpcError(rpcError('METHOD_NOT_FOUND'))
      if (!validateMethod('session/request_permission', 'params', params).ok)
        throw new JsonRpcError(rpcError('INVALID_PARAMS'))
      const request = params as PermissionRequest & {
        _meta?: Record<string, { deadline?: string; requestId?: string }>
      }
      const deadline = request._meta?.[META_KEY]?.deadline
      const requestId = request._meta?.[META_KEY]?.requestId
      const clean: PermissionRequest = {
        sessionId: request.sessionId,
        ...(requestId ? { requestId } : {}),
        toolCall: request.toolCall,
        options: request.options,
        ...(deadline !== undefined ? { deadlineMs: Date.parse(deadline) } : {}),
      }
      if (clean.deadlineMs !== undefined && !Number.isFinite(clean.deadlineMs))
        return unansweredPermission('invalid-answer')
      const handle = this.scopedHandles.get(clean.sessionId)
      const receiver =
        handle && scoped.hasActivePromptReceipt(handle) ? handle : this.sessionTable.get(clean.sessionId)
      return receiver?.answerPermission(clean) ?? unansweredPermission('no-handler')
    })
    this.claim = makeClaim(this, opts.claimStrict ?? false)
  }

  // The reconnect loop's view of what to recover, and the browser build's own inspection
  // surface: neither needs (or gets) a way to add or remove an entry directly.
  get sessions(): ReadonlyMap<string, Session> {
    return this.sessionTable
  }

  // True once close() has been called, OR the daemon has announced it is shutting down
  // (`shuttingDown`, latched by dispatchNotification): either way the client is done for
  // good, not merely between reconnect attempts. A call in flight fails fast instead of
  // quietly reconnecting on the caller's behalf - this is the single check every entry
  // point below guards on, so a consumer that only knows about the explicit close() path
  // (or none at all) still gets refused rather than silently handed a second real
  // connection behind a `closed` event that already told every listener there would not
  // be one. Session uses it to tell "the transport died, wait for the reconnect to settle
  // this turn" from "the client is going away for good."
  get isClosed(): boolean {
    return this.closing || this.shuttingDown
  }

  /** Connected means the handshake and any attached-session recovery have both completed. */
  get connectionState(): ConnectionState {
    return this.state
  }

  private setConnectionState(next: ConnectionState): void {
    if (this.state === next || this.state === 'closed') return
    this.state = next
    this.emitter.emit('connectionStateChanged', next)
  }

  /** Deployment catalogs/defaults; writes require the private package-admin authority. */
  readonly sessionSelection = {
    loops: async (): Promise<readonly AdminLoop[]> =>
      (await this.call<{ loops: AdminLoop[] }>('_agnes/v1/sessionSelection.loops', {})).loops,
    modelAdapters: async (): Promise<readonly AdminModelAdapter[]> =>
      (
        await this.call<{ modelAdapters: AdminModelAdapter[] }>(
          '_agnes/v1/sessionSelection.modelAdapters',
          {},
        )
      ).modelAdapters,
    getDefaults: (): Promise<SessionDefaultsSnapshot> =>
      this.call('_agnes/v1/sessionSelection.defaults.get', {}),
    saveDefaults: (input: SessionDefaultsSnapshot): Promise<SessionDefaultsSnapshot> =>
      this.call('_agnes/v1/sessionSelection.defaults.save', input),
  }

  /** Local profile defaults and owner-checked pinned session previews. */
  readonly autoReview = {
    get: (): Promise<import('@agnes/protocol').AutoReviewConfig> => this.call('_agnes/v1/autoReview.get', {}),
    save: (
      config: import('@agnes/protocol').AutoReviewConfig,
    ): Promise<import('@agnes/protocol').AutoReviewConfig> => this.call('_agnes/v1/autoReview.save', config),
  }
  /** The profile's refinement switch (off by default), saved against the revision last read. */
  readonly refinement = {
    get: (): Promise<import('@agnes/protocol').RefinementSettingsSnapshot> =>
      this.call('_agnes/v1/refinement.get', {}),
    models: (): Promise<import('@agnes/protocol').RefinementModelsResult> =>
      this.call('_agnes/v1/refinement.models', {}),
    save: (
      input: import('@agnes/protocol').RefinementSettingsSaveParams,
    ): Promise<import('@agnes/protocol').RefinementSettingsSaveResult> =>
      this.call('_agnes/v1/refinement.save', input),
    /** The skills refinement saved in a workspace and the drafts kept for a person; uninstall or roll one back. */
    skills: (
      input: import('@agnes/protocol').RefinementSkillsParams,
    ): Promise<import('@agnes/protocol').RefinementSkillsResult> =>
      this.call('_agnes/v1/refinement.skills', input),
  }
  readonly systemPrompt = {
    get: (
      input: import('@agnes/protocol').SystemPromptGetParams = {},
    ): Promise<import('@agnes/protocol').SystemPromptSnapshot> =>
      this.call('_agnes/v1/systemPrompt.get', input),
    save: (
      input: import('@agnes/protocol').SystemPromptSaveParams,
    ): Promise<import('@agnes/protocol').SystemPromptSnapshot> =>
      this.call('_agnes/v1/systemPrompt.save', input),
  }
  /** Owner-checked, bounded execution evidence; missing external receipts remain unknown. */
  readonly factChain = (
    input: import('@agnes/protocol').FactChainParams,
    options: CallOptions = {},
  ): Promise<import('@agnes/protocol').FactChainResult> =>
    this.call('_agnes/v1/session.factChain', input, options)
  readonly requestTrace = {
    clear: (
      input: import('@agnes/protocol').ModelRequestClearParams,
    ): Promise<import('@agnes/protocol').ModelRequestClearResult> =>
      this.call('_agnes/v1/trace.clear', input),
    list: (sessionId: string): Promise<import('@agnes/protocol').ModelRequestResult> =>
      this.call('_agnes/v1/trace.request', { sessionId }),
    get: (
      input: import('@agnes/protocol').ModelRequestParams,
      options: CallOptions = {},
    ): Promise<import('@agnes/protocol').ModelRequestResult> =>
      this.call('_agnes/v1/trace.request', input, options),
  }
  /** Local admin generic credentials. Values are write-only and never enter the replay journal. */
  readonly credentials = {
    list: () => this.request('_agnes/v1/admin.credentials.list', {}),
    create: (input: import('@agnes/protocol/gen/app-server').AdminCredentialCreate) =>
      this.request('_agnes/v1/admin.credentials.create', input),
    set: (input: import('@agnes/protocol/gen/app-server').AdminCredentialSet) =>
      this.request('_agnes/v1/admin.credentials.set', input),
    rename: (input: import('@agnes/protocol/gen/app-server').AdminCredentialRename) =>
      this.request('_agnes/v1/admin.credentials.rename', input),
    delete: (input: import('@agnes/protocol/gen/app-server').AdminCredentialDelete) =>
      this.request('_agnes/v1/admin.credentials.delete', input),
  }

  /** Shared deployment configuration. Secrets are submitted only, never returned or journaled. */
  readonly config = {
    oauth: (input: ConfigOAuthInput): Promise<ConfigOAuthResult> =>
      this.call(
        '_agnes/v1/config.oauth',
        input,
        input.action === 'commit' ? slowCall(this.timeouts.request) : {},
      ),
    account: (input: ConfigAccountInput): Promise<ConfigSnapshot> =>
      this.call('_agnes/v1/config.account', input),
    get: (): Promise<ConfigSnapshot> => this.call('_agnes/v1/config.get', {}),
    providers: async (options?: ProviderOptions): Promise<ConfigProvidersResult> => {
      try {
        return await this.call('_agnes/v1/config.providers', options ?? {})
      } catch (error) {
        if (!options?.modelEditor || !(error instanceof JsonRpcError) || error.code !== -32602) throw error
        return this.config.providers(options.explicitModelRemovals ? { modelEditor: true } : undefined)
      }
    },
    test: (input: ConfigTestInput): Promise<ConfigTestResult> =>
      this.call(
        '_agnes/v1/config.test',
        input,
        ['anthropic', 'github-copilot', 'kimi-coding', 'openai-codex', 'xai'].includes(input.providerId)
          ? slowCall(this.timeouts.request)
          : {},
      ),
    save: (input: ConfigSaveInput): Promise<ConfigSnapshot> =>
      this.call(
        '_agnes/v1/config.save',
        input,
        ['anthropic', 'github-copilot', 'kimi-coding', 'openai-codex', 'xai'].includes(input.providerId)
          ? slowCall(this.timeouts.request)
          : {},
      ),
    modelSlots: {
      get: (): Promise<import('@agnes/protocol').ModelSlotsSnapshot> =>
        this.call('_agnes/v1/config.modelSlots.get', {}),
      save: (
        input: import('@agnes/protocol').ModelSlotsSnapshot,
      ): Promise<import('@agnes/protocol').ModelSlotsSnapshot> =>
        this.call('_agnes/v1/config.modelSlots.save', input),
    },
    childEngines: {
      get: (): Promise<ChildEnginesState> => this.call('_agnes/v1/config.childEngines.get', {}),
      save: (input: ChildEnginesSaveParams): Promise<ChildEnginesState> =>
        this.call('_agnes/v1/config.childEngines.save', input),
    },
  }

  readonly workspace = {
    list: (): Promise<WorkspaceListResult> => this.call('_agnes/v1/workspace.list', {}),
    /** Reuse a named project or create it under the daemon-managed chats directory. */
    ensure: (name: string): Promise<WorkspaceAddResult> => this.call('_agnes/v1/workspace.ensure', { name }),
    add: (path: string): Promise<WorkspaceAddResult> => this.call('_agnes/v1/workspace.add', { path }),
  }

  /**
   * The current Surface mount->endpoint table. This is how the CLI/Web OS process (`agnes serve`,
   * a separate process from `agnesd`) learns where each mounted Surface's loopback listener is, to
   * build `createMountProxy`'s lookup() across that process boundary (packages/cli/launch/web-command.ts).
   */
  readonly surfaces = {
    mounts: (): Promise<SurfacesMountsResult> => this.call('_agnes/v1/surfaces.mounts', {}),
  }

  /**
   * Skins contributed by installed packages. The caller supplies its own profile — the daemon scope
   * accepts exactly that one — and `cssUrl` is same-origin, so the client fetches it directly.
   */
  readonly skins = {
    list: (profile: string) => this.request('_agnes/v1/skins.list', { profile }),
    /**
     * Bytes for one `/skins/...` path. The launcher's asset proxy needs the file contents, and the
     * path never leaves the URL space: the daemon resolves it against its own roster (design §22).
     */
    read: (profile: string, path: string) =>
      this.request('_agnes/v1/skins.read', { profile, path, format: 'selected-v1' }),
  }

  /**
   * Web client modules contributed by installed packages. The page calls `list`
   * directly; `read` is for the launcher's asset proxy — the path stays in the `/plugins/` URL
   * space and the daemon answers only from its immutable snapshots.
   */
  readonly clientModules = {
    /**
     * Returns the row-level browser projection. Older daemons may only send the compatibility
     * modules/statuses fields; normalize that response locally so callers get the same `rows`
     * contract without ever exposing config, credentials, or raw runtime artifacts.
     */
    list: async (
      profile: string,
      sessionId?: string,
    ): Promise<ClientModuleListResult & { rows: ClientModuleRosterRow[] }> =>
      projectClientModuleRows(
        await this.call('_agnes/v1/clientModules.list', { profile, ...(sessionId ? { sessionId } : {}) }),
      ) as ClientModuleListResult & { rows: ClientModuleRosterRow[] },
    listAdditive: (profile: string, sessionId?: string) =>
      this.request('_agnes/v1/clientModules.listAdditive', { profile, ...(sessionId ? { sessionId } : {}) }),
    read: (
      profile: string,
      path: string,
      purpose: AppServerParams<'_agnes/v1/clientModules.read'>['purpose'],
    ) => this.request('_agnes/v1/clientModules.read', { profile, path, purpose }),
    /** Private launcher BFF only; it is not exposed by the browser SDK surface. */
    callService: (input: ClientModuleServiceCallParams) =>
      this.request('_agnes/v1/clientModules.callService', input),
    /** Private launcher BFF only; browser builds reject this method. */
    callEffect: (input: ClientModuleEffectCallParams) =>
      this.request('_agnes/v1/clientModules.callEffect', input),
  }

  createSession(options: NewSessionOptions): Promise<Session> {
    return this.session.new(options)
  }

  readonly agents = {
    resolve: (ref: string): Promise<import('@agnes/protocol').AgentPlan> =>
      this.call('_agnes/v1/agents.resolve', { ref: parseAgentRef(ref) }),
  }

  readonly session = {
    integrity: (id: string, verify = false): Promise<import('@agnes/protocol').SessionIntegrityStatus> =>
      this.call(
        '_agnes/v1/session.integrity',
        { sessionId: id, verify },
        { timeoutMs: verify ? 600_000 : this.timeouts.request },
      ),
    runtime: (id: string): Promise<SessionRuntimeDescriptor> =>
      this.call('_agnes/v1/session.runtime', { sessionId: id }),
    new: async (o: NewSessionOptions): Promise<Session> => {
      const extra = o.additionalDirectories ?? []
      if (extra.length) requireAdditionalDirectories((await this.initialize()).capabilities)
      const meta = newSessionMeta(o)
      // Creating a session can wait for the shared worker to start (see slowCall); a short budget only
      // turns a late success into a failure the caller has to retry.
      const r = await this.call<{ sessionId: string }>(
        'session/new',
        {
          cwd: o.cwd,
          ...(extra.length ? { additionalDirectories: [...extra] } : {}),
          mcpServers: [],
          _meta: { [META_KEY]: meta },
        },
        slowCall(this.timeouts.request),
      )
      return this.sessionHandle(r.sessionId, o.cwd)
    },
    // The vendored request shape makes cwd and mcpServers mandatory. An omitted cwd means the
    // daemon must recover an existing session's immutable durable workspace or reject an unknown
    // id. A supplied cwd is only a lookup hint. The daemon must match it to an already registered
    // workspace and must never treat session.load as workspace.add.
    load: async (id: string, o: SessionLoadOptions = {}): Promise<Session> => {
      // Install before the request goes on the wire. A daemon may answer a permission request
      // while session/load is still replaying history; creating the handle only after load used to
      // make that request take the automatic reject path in the client-level server handler.
      const previous = this.scopedHandles.get(id)
      const subscription = this.sessionHandle(id)
      const session = o.permission ? new Session(this, id, o.cwd) : subscription
      if (o.permission) scoped.bindPromptReceipt(session, null)
      const offPermission = o.onPermissionRequest
        ? session.onPermissionRequest(o.onPermissionRequest)
        : undefined
      if (offPermission) {
        try {
          o.onPermissionRequestRegistered?.(offPermission)
        } catch (error) {
          offPermission()
          throw error
        }
      }
      const finishOpen = beginWorkspaceReadOpen(subscription)
      let opened = false
      try {
        if (o.permission) {
          await scoped.resumePermission(this, session, id, o, this.timeouts.loadHard)
        } else {
          await loadRequestedSession(this, this.conn, id, o)
        }
        if (previous && previous !== session) scoped.invalidatePromptReceipt(previous)
        if (o.permission) this.scopedHandles.set(id, session)
        else this.scopedHandles.delete(id)
        this.sessionHistory.set(id, o.history ?? 'full')
        if (o.cwd) session.rememberWorkspace(o.cwd)
        const result = o.permission
          ? scoped.scopedSession(session, subscription, () => {
              if (this.scopedHandles.get(id) === session) this.scopedHandles.delete(id)
            })
          : session
        opened = true
        return result
      } catch (error) {
        // A failed load did not establish a usable caller-owned session. Do not leave its handler
        // installed to answer a later request for the same cached handle by accident.
        offPermission?.()
        if (o.permission && error instanceof JsonRpcError && error.code === -32601)
          throw new Unsupported('One-turn session permission override')
        throw error
      } finally {
        finishOpen(opened)
      }
    },
    /** Verifies and restores execution without an ACP transcript replay. */
    open: (id: string, o: Omit<SessionLoadOptions, 'history'> = {}): Promise<Session> =>
      this.session.load(id, { ...o, history: 'none' }),
    attach: async (id: string, o: { cursor?: Cursor; filter?: AttachFilter } = {}): Promise<Session> => {
      const s = this.sessionHandle(id)
      await s.attach(o)
      return s
    },
    list: (o: SessionListParams = {}): Promise<PageSessionMeta> => listSessions(this, o),
    groups: (): Promise<import('@agnes/protocol').SessionGroupsResult> =>
      this.call('_agnes/v1/session.groups', {}),
    /** Running and waiting sessions this client owns; `session_activity` notices report changes. */
    activity: (): Promise<import('@agnes/protocol').SessionActivityResult> =>
      this.call('_agnes/v1/session.activity', {}),
    /** The recorded conversation, read without opening the session; works when it cannot be resumed. */
    view: (
      sessionId: string,
      o: { maxNodes?: number } = {},
      options: CallOptions = {},
    ): Promise<import('@agnes/protocol').SessionViewResult> =>
      this.call('_agnes/v1/session.view', { sessionId, ...o }, options),
    rename: (sessionId: string, title: string): Promise<SessionPreferences> =>
      this.call('_agnes/v1/session.rename', { sessionId, title }),
    archive: (sessionId: string, archived: boolean): Promise<SessionPreferences> =>
      this.call('_agnes/v1/session.archive', { sessionId, archived }),
    /** Pins a session to the top of the sidebar; pinning again keeps the original time. */
    pin: (sessionId: string, pinned: boolean): Promise<SessionPreferences> =>
      this.call('_agnes/v1/session.pin', { sessionId, pinned }),
    /** Replaces the bookmarked user prompts: UINode ids of kind 'user', kept in the order given. */
    setBookmarks: (sessionId: string, bookmarks: readonly string[]): Promise<SessionPreferences> =>
      this.call('_agnes/v1/session.bookmarks.set', { sessionId, bookmarks: [...bookmarks] }),
    /** Answers a side question about the conversation without writing to it; billed as a side call. */
    btw: (
      sessionId: string,
      question: string,
      options: CallOptions = {},
    ): Promise<import('@agnes/protocol').SessionBtwResult> =>
      this.call(
        '_agnes/v1/session.btw',
        { sessionId, question },
        { timeoutMs: Math.max(this.timeouts.request, 75_000), ...options },
      ),
    /**
     * Asks for a background refinement review of the session's latest task; returns the queued run.
     * `saveTo: 'workspace'` (`/refine --workspace`, local owner only) also saves the applied result to
     * the session's workspace; `saveTo: 'user'` (`/refine --user`) saves it to user memory instead, without
     * waiting for two confirmations. `allowUnpriced: true` (`/refine --unpriced`, local owner only) is the
     * owner's agreement to plan on a model with no known price; without it such a request is refused
     * `unpriced`.
     */
    refine: (
      sessionId: string,
      focus?: string,
      options: { saveTo?: 'workspace' | 'user'; allowUnpriced?: true } = {},
    ): Promise<import('@agnes/protocol').SessionRefineResult> =>
      this.call('_agnes/v1/session.refine', {
        sessionId,
        ...(focus === undefined ? {} : { focus }),
        ...(options.saveTo === undefined ? {} : { saveTo: options.saveTo }),
        ...(options.allowUnpriced === true ? { allowUnpriced: true } : {}),
      }),
    /**
     * Saves one refinement entry of the session to its workspace (or with `target: 'user'`, to user
     * memory) without calling a model (local owner only). The receipt says how it ended; a refusal (refinement off, taken back before by the user
     * is overridden here, memory off, ...) is a receipt too.
     */
    refineSave: (
      sessionId: string,
      kind: import('@agnes/protocol').SessionRefineSaveParams['kind'],
      id: string,
      target?: 'user',
    ): Promise<import('@agnes/protocol').SessionRefineSaveResult> =>
      this.call('_agnes/v1/session.refine.save', { sessionId, kind, id, ...(target ? { target } : {}) }),
    /**
     * Withdraws an applied refinement of the session (`appliedSeq`, as the timeline shows it). Refused
     * (`SEMANTIC_REJECTED`) with reason `changed-since` when a later change touched one of its entries.
     */
    refineRollback: (
      sessionId: string,
      appliedSeq: number,
    ): Promise<import('@agnes/protocol').SessionRefineRollbackResult> =>
      this.call('_agnes/v1/session.refine.rollback', { sessionId, appliedSeq }),
    /** `additionalDirectories` are added to the parent's own for the child; the parent is unchanged. */
    fork: async (
      id: string,
      at: number,
      o: { cwd?: string; additionalDirectories?: readonly string[] } = {},
    ): Promise<Session> => {
      const extra = o.additionalDirectories ?? []
      if (extra.length) requireForkAdditionalDirectories((await this.initialize()).capabilities)
      const childId = await submitForkCommand(this, id, at, undefined, extra)
      return this.sessionHandle(childId, o.cwd)
    },
  }

  /** Answers one durable request. Human identity is derived from the authenticated connection. */
  readonly approval = {
    decide: (
      command: import('@agnes/protocol').ApprovalDecideParams,
      bridge?: { sourceCredential: Credential },
      options: Pick<CallOptions, 'signal' | 'timeoutMs'> = {},
    ): Promise<import('@agnes/protocol').DecisionCommandReceipt> =>
      this.call('_agnes/v1/approval.decide', command, {
        ...options,
        ...(bridge ? { metadata: { [META_KEY]: { sourceCredential: bridge.sourceCredential } } } : {}),
      }),
    list: (
      sessionId: string,
      options: Pick<CallOptions, 'signal' | 'timeoutMs'> = {},
    ): Promise<import('@agnes/protocol').DecisionListResult> =>
      this.call('_agnes/v1/decision.list', { sessionId }, options),
    listGrants: (
      sessionId: string,
      binding: { toolId: string; scope: string; policyVersion: string },
    ): Promise<ApprovalGrantListResult> =>
      this.call('_agnes/v1/approvalGrants.list', { sessionId, ...binding }),
    revokeGrant: (
      sessionId: string,
      binding: { toolId: string; scope: string; policyVersion: string },
      grantId: string,
    ): Promise<ApprovalGrantRecord> =>
      this.call('_agnes/v1/approvalGrants.revoke', { sessionId, ...binding, grantId }),
    /** Every grant in force for the session: "this session" answers and the actor's "always" grants. */
    sessionGrants: (sessionId: string): Promise<ApprovalGrantSessionResult> =>
      this.call('_agnes/v1/approvalGrants.forSession', { sessionId }),
    revokeSessionGrant: (sessionId: string, grantId: string): Promise<SessionApprovalGrant> =>
      this.call('_agnes/v1/approvalGrants.revokeForSession', { sessionId, grantId }),
  }

  /**
   * Re-establishes daemon runtime state for a durable session whose worker was reclaimed while the
   * client transport stayed open. Session owns the retry/cursor policy; Client keeps the validated
   * wire call in the same place as an explicit session.load.
   */
  restoreSession(id: string, cwd: string, options?: { exportWorkspacePaths?: boolean }): Promise<unknown> {
    if (this.scopedHandles.has(id))
      return Promise.reject(new Error('Permission-bound session must be explicitly reopened'))
    return loadSessionHistory(
      this,
      this.conn,
      id,
      cwd,
      undefined,
      options?.exportWorkspacePaths !== true &&
        (this.sessionHistory.get(id) ?? this.restoreHistory) === 'none',
      undefined,
      undefined,
      options?.exportWorkspacePaths,
    )
  }

  private sessionHandle(id: string, cwd?: string): Session {
    let s = this.sessionTable.get(id)
    if (!s) {
      s = new Session(this, id, cwd)
      this.sessionTable.set(id, s)
    } else if (cwd) s.rememberWorkspace(cwd)
    return s
  }

  // Session-scoped notifications are routed by the sessionId they carry; anything
  // addressed to nobody in particular is a client-level event.
  private dispatchNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, unknown>
    if (method === '_agnes/v1/approval.withdraw') {
      if (validateMethod('_agnes/v1/approval.withdraw', 'params', params).ok) {
        this.scopedHandles
          .get(p.sessionId as string)
          ?.withdrawPermission(p.requestId as string, p.reason as 'stopped' | 'deadline' | 'detached')
        this.sessionTable
          .get(p.sessionId as string)
          ?.withdrawPermission(p.requestId as string, p.reason as 'stopped' | 'deadline' | 'detached')
      }
      return
    }
    if (method === '_agnes/v1/daemon.notice') {
      // Latched, never cleared: once the daemon says it is going away, the next drop is
      // that shutdown arriving, not a fault to reconnect through. A loop already running
      // (from an earlier, unrelated drop) is stopped too, rather than left to keep
      // retrying against a server that already announced it will not be there.
      if (p.kind === 'shutting_down') {
        this.shuttingDown = true
        this.reconnector.stop()
        this.setConnectionState('closed')
      }
      if (p.kind === 'overloaded' && typeof p.sessionId === 'string')
        this.sessionTable.get(p.sessionId)?.onStreamOverloaded()
      this.emit('notice', p)
      return
    }
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : null
    if (sessionId) {
      this.scopedHandles.get(sessionId)?.onNotification(method, p)
      this.sessionTable.get(sessionId)?.onNotification(method, p)
    }
  }

  async clientId(): Promise<string> {
    this.clientIdCache ??= await this.journal.clientId()
    return this.clientIdCache
  }

  // Memoised, and only while it succeeds: a rejected handshake drops the memo so the
  // next caller gets a real retry rather than the old failure forever.
  initialize(): Promise<InitializeInfo> {
    if (this.isClosed) return Promise.reject(new TransportClosed({ reason: 'closed' }))
    if (this.initPromise === null) {
      if (this.state === 'idle') this.setConnectionState('connecting')
      this.initPromise = this.doInitialize().then(
        (info) => {
          captureSessionListCapabilities(info)
          beginWorkspaceReadConnection(this, info)
          if (this.state === 'connecting') this.setConnectionState('connected')
          return info
        },
        (error: unknown) => {
          this.initPromise = null
          if (this.state === 'connecting') this.setConnectionState('idle')
          throw error
        },
      )
      // A cancellable read can stop waiting before it observes the shared handshake.
      void this.initPromise.catch(() => undefined)
    }
    return this.initPromise
  }

  private async doInitialize(): Promise<InitializeInfo> {
    const abort = new AbortController()
    this.initAbort = abort
    const start = Date.now()
    const timer = setTimeout(
      () => abort.abort(new RequestTimeout('initialize', this.timeouts.initialize)),
      this.timeouts.initialize,
    )
    try {
      await untilAborted(() => this.conn.connect(), abort.signal)
      const clientId = await untilAborted(() => this.clientId(), abort.signal)
      const params: Record<string, unknown> = {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          _meta: { [META_KEY]: { capabilities: { permission: true }, jobsReadIfChanged: true } },
        },
      }
      const metadata: Record<string, unknown> = { clientId }
      params._meta = { [META_KEY]: metadata }
      // The signature input is the final handshake sans auth, including the durable clientId.
      const auth = await untilAborted(
        () => this.auth.build({ clientId, initializeParams: structuredClone(params), signal: abort.signal }),
        abort.signal,
      )
      if (auth !== undefined) metadata.auth = structuredClone(auth)
      const r = await untilAborted(
        () =>
          this.call<InitializeResponseBody>('initialize', params, {
            timeoutMs: Math.max(0, this.timeouts.initialize - (Date.now() - start)),
            skipInit: true,
          }),
        abort.signal,
      )
      if (r.protocolVersion !== 1) throw new ProtocolViolation('unsupported negotiated protocol version')
      return captureJobsReadCapability(reads.captureInitializeInfo(r, auth?.kind === 'local'))
    } finally {
      clearTimeout(timer)
      if (this.initAbort === abort) this.initAbort = undefined
    }
  }

  request<M extends AppServerClientMethod>(
    method: M,
    params: AppServerParams<M>,
    options: CallOptions = {},
  ): Promise<AppServerResult<M>> {
    return this.call<AppServerResult<M>>(method, params, options)
  }

  async call<T>(method: string, params: unknown, o: CallOptions = {}): Promise<T> {
    // Terminal is terminal, whether the caller closed us or the daemon told us it is
    // going away. Without this the handshake memo is gone, so the call runs
    // initialize() -> connect() -> a brand new transport, and the client the caller (or
    // the daemon) shut down is quietly alive again on a connection nobody is watching.
    if (this.isClosed) throw new TransportClosed({ reason: 'closed' })
    const readSignal = reads.readSignalFor(o)
    let info: InitializeInfo | undefined
    let generation: Promise<InitializeInfo> | undefined
    if (!o.skipInit) {
      do {
        readSignal?.throwIfAborted()
        const initializing = reads.initializeForReadCall(o, this.initPromise, () => this.initialize())
        generation = initializing
        info = await (readSignal ? untilAborted(() => initializing, readSignal) : initializing)
      } while (generation !== this.initPromise)
      o.checkCapabilities?.(info)
    }
    requireJobsReadCapability(method, info)
    this.checkParams(method, params)
    if (o.timeoutMs === undefined && APPLICATION_REVIEW_METHODS.has(method))
      o = { ...o, timeoutMs: Math.max(this.timeouts.request, APPLICATION_REVIEW_MS) }
    const current = () => generation === this.initPromise && !this.isClosed
    const attach = beginWorkspaceAttach(this, method, params, o, info, current)
    const rpc = this.conn.request<T>(method, attach?.params ?? params, reads.readRpcOptions(info, o, current))
    const result = await (attach ? rpc.finally(attach.finish) : rpc)
    this.checkResult(method, result)
    attach?.complete(result)
    return result
  }

  async notify(method: string, params: unknown): Promise<void> {
    if (this.isClosed) throw new TransportClosed({ reason: 'closed' })
    await this.initialize()
    this.checkParams(method, params)
    await this.conn.notify(method, params)
  }

  // Params are checked before the frame leaves: a malformed request should fail here,
  // where the stack points at the caller, not as a server error round-trip later.
  private checkParams(method: string, params: unknown): void {
    const fallback = UNLISTED[method]?.params
    const v = knownMethod(method)
      ? validateMethod(method, 'params', params)
      : fallback
        ? validateAgainst(fallback, params)
        : null
    if (v && !v.ok) throw new ProtocolViolation(`${method} params: ${describeValidationErrors(v.errors)}`)
  }

  private checkResult(method: string, result: unknown): void {
    const fallback = UNLISTED[method]?.result
    const v = knownMethod(method)
      ? (METHODS[method] as MethodSpec).result && validateMethod(method, 'result', result)
      : fallback && validateAgainst(fallback, result)
    if (v && !v.ok) throw new ProtocolViolation(`${method} result: ${describeValidationErrors(v.errors)}`)
    reads.checkWorkspaceReadResult(method, result)
  }

  async resendPending(sessionId: string): Promise<void> {
    await resendPending(this, sessionId)
  }

  async apis(): Promise<ApisListResult> {
    return this.call<ApisListResult>('_agnes/v1/apis.list', {})
  }

  branding(): BrandingCache {
    this.brandingCache ??= new BrandingCache(async () => (await this.apis()).profile.branding)
    return this.brandingCache
  }

  on(event: ClientEvent, h: (payload: unknown) => void): Disposer {
    return this.emitter.on(event, h)
  }

  // The way in for anything that has to reach a consumer without a session of its own to
  // travel on - notices, and now the reconnect loop's own `reconnected` /
  // `generationChanged` / `gap`. `on(...)` is the surface; the emitter itself is not, or a
  // consumer could fake a terminal `closed` for every other consumer.
  emit(event: ClientEvent, payload: unknown): void {
    // Reconnector sends this only after resend and every attached session have recovered.
    if (event === 'reconnected' && this.state === 'reconnecting' && !this.isClosed)
      this.setConnectionState('connected')
    this.emitter.emit(event, payload)
  }

  notice(payload: unknown): void {
    this.emit('notice', payload)
  }

  // Memoised rather than flagged: a second close() has to wait for the first one's
  // teardown. Returning early while the transport is still going down tells a signal
  // handler it may exit, in the middle of the cursor write it was waiting for.
  close(): Promise<void> {
    this.closePromise ??= this.doClose()
    return this.closePromise
  }

  private async doClose(): Promise<void> {
    this.closing = true
    this.setConnectionState('closed')
    this.brandingCache?.stop()
    // A retry loop already asleep between attempts must not wake up and reconnect a
    // client the caller just asked to go away.
    this.reconnector.stop()
    this.initAbort?.abort(new TransportClosed({ reason: 'closed' }))
    try {
      await this.conn.close()
    } finally {
      // A client that never connected still owes its listeners a terminal signal,
      // so `closed` fires here when the transport had no close of its own to report.
      await this.emitClosed({ reason: 'closed' })
    }
  }

  // The transport's own report that it is gone. Three outcomes, in order of how final the
  // loss is: the caller already asked to close, or the daemon already said it is shutting
  // down - either way this is the end, so tear down for good; otherwise it is a fault
  // nobody chose, and the reconnect loop takes it from here. Sessions are deliberately left
  // alone on that third path: `attached` stays true, `onClosed()` is never called, and a
  // consumer mid-`for await` on `events()` simply stalls until recover() lets it resume -
  // it must not be handed a stream that looks like it ended for good.
  private onTransportClose(info: CloseInfo): void {
    for (const s of this.scopedHandles.values()) scoped.invalidatePromptReceipt(s)
    this.scopedHandles.clear()
    this.initAbort?.abort(new TransportClosed(info))
    this.initPromise = null
    if (this.isClosed) {
      this.reconnector.stop()
      this.setConnectionState('closed')
      // A synchronous transport callback: there is nobody here to await the cursor writes
      // this starts, so this one path stays fire-and-forget.
      void this.emitClosed(info)
      return
    }
    this.setConnectionState('reconnecting')
    this.emitter.emit('reconnecting', { reason: info.reason })
    this.reconnector.onClosed(info)
  }

  // Memoised, so it is both the fire-once latch and the thing close() waits on: the
  // transport usually reports its own close from inside conn.close(), and a plain flag
  // would let close() return while the writes that callback started are still in flight.
  // Because a drop that can be retried never reaches here (onTransportClose hands it to
  // the reconnect loop instead), this now genuinely fires once, for real, at the end of
  // the client's life - never once per drop.
  private emitClosed(info: CloseInfo): Promise<void> {
    this.closedPromise ??= this.doEmitClosed(info)
    return this.closedPromise
  }

  // Resolves once every session has finished the cursor write it owes, so an awaited
  // close() is the point after which a resume reads a position that is actually on disk.
  private async doEmitClosed(info: CloseInfo): Promise<void> {
    // Before the listeners: an iterator parked on `events()` is waiting on a stream
    // that will never produce again, and a `-p` run has to exit rather than hang.
    const flushes = [...this.sessionTable.values()].map((s) => s.onClosed())
    this.emitter.emit('closed', info)
    await Promise.allSettled(flushes)
  }
}

export function createClient(opts: CreateClientOptions): Client {
  return new Client(opts)
}
