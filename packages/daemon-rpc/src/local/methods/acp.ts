import { randomUUID } from 'node:crypto'
import type { AttachedFeed } from '@agnes/daemon-foundation/local/attached'
import {
  type AttachPrefs,
  type CallContext,
  connActor,
  type Handler,
  type LocalEndpoint,
} from '@agnes/daemon-foundation/local/endpoint'
import { type MetaState, stampMeta, terminalErrorMeta } from '@agnes/daemon-foundation/local/meta'
import { PreviewPipe } from '@agnes/daemon-foundation/local/preview'
import type { PreviewSnapshotEntry, PreviewUpdate, Registry } from '@agnes/daemon-foundation/registry'
import { notify } from '@agnes/daemon-foundation/rpc'
import type { SessionPrincipalOwnership } from '@agnes/daemon-foundation/storage/session-ownership'
import type { WorkspaceCatalog } from '@agnes/daemon-foundation/storage/workspaces'
import {
  ActivationInProgressError,
  type ExtensionActivationBarrier,
  type Host,
  type QueuedActivationInvocation,
} from '@agnes/host'
import {
  type EventEnvelope,
  fromAcpPrompt,
  type HarnessMeta,
  type Inbox,
  META_KEY,
  publicErrorCode,
  type RpcError,
  rpcError,
  SESSION_VERSION_CODES,
  type SessionBtwParams,
  type SessionVersionIssue,
  sessionVersionNotice,
  setHarnessMeta,
  type TurnEndReason,
  toAcpStopReason,
} from '@agnes/protocol'
import { type AuthConfig, authGate, type NonceConsume } from '../auth.js'
import { type CommandQueue, runQueued } from '../command-queue.js'
import { authenticatedInputActor, unattendedActor } from '../delivered-by.js'
import { createFollowUpRunner } from '../follow-up-runner.js'
import { toSessionUpdates } from '../project.js'
import type { PrompterRouter } from '../prompter.js'
import { negotiateReferenceFolders, resolvePromptReferences } from '../references.js'
import { createSessionWithAdmission, type InternalSessionOrigin } from '../session-create.js'
import { negotiateJobsReadIfChanged } from '../session-jobs.js'
import { registerSessionLoading } from '../session-loading.js'
import type { SessionEntry } from '../sessions.js'
import { WorkspaceReadAttachEndpoint } from '../workspace-read-attach.js'
import {
  negotiateWorkspaceChangeSummary,
  negotiateWorkspaceListBatch,
  negotiateWorkspaceReadCancellation,
  negotiateWorkspaceReadIfChanged,
  type WorkspaceReadCancellationSource,
} from '../workspace-read-cancellation.js'
// A value import from agnes.ts, not a runtime cycle: agnes.ts's own import of `Feed`/`LocalContext`
// from this file is `import type`, which the compiler erases entirely, so nothing here ever has to
// load agnes.ts back at runtime in the other direction.
import { mapCore } from './agnes.js'
import { authPromptError } from './prompt-error.js'
import { createSessionBtw } from './session-btw.js'
import { registerSessionIntegrity } from './session-integrity.js'
import { type SessionArchivedList, supportsSessionExactLookup } from './session-list.js'
import { throwWorkspaceRpcError } from './workspaces.js'

export type LocalContext = WorkspaceReadCancellationSource & {
  /** The default supervisor can publish its optional workspace-read offer on this endpoint. */
  workspaceReadOnAttach?: boolean
  sessionPromptTitles?: boolean
  sessionArchivedList?: SessionArchivedList
  /** Opaque identity of the currently admitted session worker with folder search support. */
  referenceFoldersBinding?: () => symbol | undefined
  profileFeatures?: readonly string[]
  host: Host
  registry: Registry<SessionEntry>
  prompter: PrompterRouter
  clock: () => number
  agnesVersion: string
  quiescenceWaitMs: number
  auth: { config: AuthConfig; nonces: NonceConsume; clock: () => number }
  commandQueue: CommandQueue
  activationBarrier: ExtensionActivationBarrier
  workspaces: WorkspaceCatalog
  /** Actor resolver for a session that has no worker yet. Remote supervisors must inject this. */
  resolveNewSessionActor: Host['resolveActor']
  resolveActor?: (
    credential: unknown,
    surface: 'session' | 'approval',
    key?: string,
  ) => ReturnType<Host['resolveActor']>
  /** True only when registry.open forwards the same authenticated credential to session creation. */
  sessionCredentialAuthority?: boolean
  /** Server-authenticated, insert-only session ownership. Never populated from request data. */
  sessionOwnership?: SessionPrincipalOwnership
  /** Trusted durable/live existence check. Supervisor implementations must not touch a worker kernel. */
  hasSessionFact?: (sessionId: string) => boolean
  /** Whether the Host's session store holds a ledger for this key, read without opening it. */
  hasSessionLedger?: (sessionId: string) => Promise<boolean>
  /** The same read-only check `systemPrompt.save` makes; absent means it cannot be made. */
  configurationReadOnly?: (context: CallContext) => Promise<boolean>
  /** Where session environments are kept; absent, every session environment is refused. */
  sessionEnvironment?: import('./session-environment.js').SessionEnvironmentAuthority
  /**
   * Fired exactly around the window `session/prompt` below holds `entry.inflight` for one session -
   * started only by the connection that actually wins the SESSION_BUSY race (a concurrent second
   * caller throws before either hook runs), ended in the same `finally` that clears `inflight`. The
   * in-process `createLocalEndpoint` form has no use for these (its own `PrompterRouter.originOf`
   * just reads `registry.get(key)?.inflight`, since there is only ever one connection to attribute it
   * to) and leaves both undefined, which is a no-op here. `startSupervisor`
   * (supervisor/supervisor.ts) is the first caller that needs to know *which* of several concurrent
   * connections a given session's live prompt belongs to - the connection-scoped closures it installs
   * here are how it tracks that without this file exposing `ConnectionState` itself as part of the
   * public hook signature.
   */
  onPromptStart?: (sessionId: string) => void
  onSessionCreated?: (sessionId: string) => void
  onPromptEnd?: (sessionId: string) => void
  continueFollowUps?: ReturnType<typeof createFollowUpRunner>
}

const pocket = (o: unknown): Record<string, unknown> =>
  (o as { _meta?: Record<string, Record<string, unknown>> } | undefined)?._meta?.[META_KEY] ?? {}

/**
 * The event classes a `session/load` replays: what a reopened transcript is made of. `tool/call` is
 * here with `tool/result` because the update refers to a toolCallId by id - replaying the result
 * alone left a client keying on that id with an update for a call it had never been told about.
 */
const LOADABLE = ['user/message', 'assistant/message', 'tool/call', 'tool/result', 'plan.items']

/** The visible text of a message or interrupted-output content array; reasoning is left out. */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { type: 'text'; text: string } => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
}

/**
 * One connection's ACP `session/update` stream for one session: _meta derivation, projection, the
 * quiescence carrier, and the ordering hook session/prompt waits on. Raw `_agnes/v1/session.event`
 * is NOT written here - the attached feed owns it and keeps its own MetaState, so a cursor catch-up
 * replaying history cannot walk this stream's promptTurnId or eventSequence back.
 */
export class Feed {
  private historyCut = 0
  private meta: MetaState
  private waiters: Array<{ seq: number; resolve: () => void }> = []
  lastPushed = 0
  /** Drops this Feed's registry subscription; feedFor sets it once the Feed is subscribed. */
  dispose: () => void = () => undefined
  // Streamed text. ACP chunks carry no offsets, so this Feed remembers what it already said for each
  // inference and turns every preview, snapshot and final answer into exactly the missing part.
  private readonly preview: PreviewPipe | undefined
  private readonly active = new Map<string, string>()
  private readonly said = new Map<string, { text: string; thinking: string }>()
  private readonly finished: string[] = []
  // Lanes whose last answer was told whole because this Feed never learned its inference. Until the
  // lane's next inference shows up in a row, text for an inference it has not seen is stale.
  private readonly blind = new Set<string>()

  constructor(
    private readonly ep: LocalEndpoint,
    private readonly entry: SessionEntry,
    private readonly prefs: () => AttachPrefs | undefined,
    fetchPreview?: () => Promise<PreviewSnapshotEntry[]>,
  ) {
    this.meta = { promptTurnId: null, generation: entry.generation }
    // A Feed opened mid-inference never sees that inference's intent row; the op.state register
    // names it, so its answer is told as the rest of what the previews said.
    const op = entry.session?.latest('op.state', 'main') as
      | { phase?: { kind?: unknown; gen?: { status?: unknown; effectId?: unknown } } }
      | null
      | undefined
    const gen = op?.phase?.kind === 'inference' ? op.phase.gen : undefined
    if (gen?.status === 'effect_pending' && typeof gen.effectId === 'string')
      this.active.set('main', gen.effectId)
    if (fetchPreview)
      this.preview = new PreviewPipe({ fetch: fetchPreview, send: (p) => this.previewUpdate(p) })
  }

  onPreview(p: PreviewUpdate): void {
    this.preview?.live(p)
  }

  /** Catches this Feed up on whatever is streaming now; used when it may have missed text. */
  previewResync(): void {
    this.preview?.resync()
  }

  previewLowWater(): void {
    this.preview?.lowWater()
  }

  closePreview(): void {
    this.preview?.close()
  }

  private projects(): boolean {
    const prefs = this.prefs()
    return !prefs || prefs.filter.acpUpdates
  }

  private previewUpdate(p: PreviewUpdate): boolean {
    if (this.finished.includes(p.effectId) || !this.projects()) return true
    if (this.blind.has(p.lane) && this.active.get(p.lane) !== p.effectId) return true
    if (!this.active.has(p.lane)) this.active.set(p.lane, p.effectId)
    const said = this.said.get(p.effectId) ?? { text: '', thinking: '' }
    const before = said[p.stream]
    // A gap means text was lost on the way; the final answer fills it in.
    if (p.offset > before.length) return true
    const piece = p.delta.slice(before.length - p.offset)
    if (!piece) return true
    const update = {
      sessionId: this.entry.key,
      update: {
        sessionUpdate: p.stream === 'thinking' ? 'agent_thought_chunk' : 'agent_message_chunk',
        content: { type: 'text', text: piece },
      },
    }
    // A preview is not a row and has no ledger position, so it carries no harness _meta: the
    // eventSequence / promptTurnId / quiescence invariants are about rows only.
    if (!this.ep.pushPreview(notify('session/update', update))) return false
    said[p.stream] = before + piece
    this.said.set(p.effectId, said)
    return true
  }

  /**
   * The durable answer for the lane's running inference: say whatever the previews did not. With no
   * inference known for the lane, nothing was said for it here, so the whole answer goes out.
   */
  private finish(lane: string, final: string, meta: HarnessMeta): void {
    const effectId = this.active.get(lane)
    if (effectId !== undefined && this.finished.includes(effectId)) return
    const said = effectId === undefined ? '' : (this.said.get(effectId)?.text ?? '')
    if (final.length > said.length && final.startsWith(said))
      this.ep.push(
        notify(
          'session/update',
          setHarnessMeta(
            {
              sessionId: this.entry.key,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: final.slice(said.length) },
              },
            },
            meta,
          ),
        ),
      )
    // The lane keeps its inference until the settlement row, so an answer recorded twice for it
    // (interrupted, then the message) is still told once.
    if (effectId === undefined) this.blind.add(lane)
    else this.done(effectId)
  }

  private done(effectId: string): void {
    this.said.delete(effectId)
    if (!this.finished.includes(effectId)) {
      this.finished.push(effectId)
      if (this.finished.length > 64) this.finished.shift()
    }
  }

  private close(effectId: string): void {
    this.done(effectId)
    for (const [lane, id] of this.active) if (id === effectId) this.active.delete(lane)
  }

  private begin(lane: string, effectId: string): void {
    this.active.set(lane, effectId)
    this.blind.delete(lane)
  }

  /** Keeps track of which inference each lane is streaming, from the rows this Feed sees. */
  private track(e: EventEnvelope, meta: HarnessMeta, replay: boolean): void {
    const lane = e.lane ?? 'main'
    const d = (e.data ?? {}) as { kind?: unknown; effectId?: unknown; state?: unknown; content?: unknown }
    const effectId = typeof d.effectId === 'string' ? d.effectId : undefined
    if (e.type === 'effect/intent' && d.kind === 'inference' && effectId) this.begin(lane, effectId)
    else if (e.type === 'assistant/output' && effectId) {
      if (d.state === 'started') this.begin(lane, effectId)
      else if (d.state === 'interrupted' && !replay && this.projects()) {
        this.active.set(lane, effectId)
        this.finish(lane, textOf(d.content), meta)
      }
    } else if (e.type === 'assistant/message' && !replay && this.projects())
      this.finish(lane, textOf(d.content), meta)
    else if (e.type === 'effect/settled' && effectId) this.close(effectId)
  }

  /** A same-key worker restart creates a new registry entry that needs a fresh subscription. */
  belongsTo(entry: SessionEntry): boolean {
    // A supervisor hands out a fresh view per lookup; it says itself whether two views share an entry.
    return this.entry.sameEntry ? this.entry.sameEntry(entry) : this.entry === entry
  }

  onEvent(e: EventEnvelope, o: { replay?: boolean } = {}): void {
    // A registry tail can still be catching up when admission finishes. The opening window owns
    // that prefix for admission-only clients, including rows delivered late by the live tail.
    if (!o.replay && e.seq <= this.historyCut) return
    const { meta, next } = stampMeta(e, this.meta)
    this.meta = next
    this.track(e, meta, o.replay === true)
    const prefs = this.prefs()
    // An attached client that asked for raw rows only gets no ACP projection; everyone else does.
    if (!prefs || prefs.filter.acpUpdates) {
      const updates = toSessionUpdates(e, o)
      for (const u of updates)
        this.ep.push(
          notify(
            'session/update',
            setHarnessMeta(
              { sessionId: this.entry.key, update: { sessionUpdate: u.sessionUpdate, ...u.payload } },
              meta,
            ),
          ),
        )
      // turn/end has no projection of its own; the phase rides an empty chunk so an ACP client sees
      // terminalQuiescence as the last session/update of the turn.
      if (!updates.length && e.type === 'turn/end')
        this.ep.push(
          notify(
            'session/update',
            setHarnessMeta(
              {
                sessionId: this.entry.key,
                _meta: terminalErrorMeta(e),
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } },
              },
              meta,
            ),
          ),
        )
    }
    this.lastPushed = e.seq
    for (const w of this.waiters.splice(0)) {
      if (w.seq <= e.seq) w.resolve()
      else this.waiters.push(w)
    }
  }

  /**
   * Resolves when a row at or past `seq` has been pushed, or when the wait runs out. Bounded on
   * purpose: run() reports the turn's lastSeq, and if no tailed row ever carries it - a lane the
   * tail does not follow, a row filtered out upstream - an unbounded wait hangs session/prompt for
   * good. Late quiescence is a worse response ordering; no response at all is a hung client.
   */
  pushed(seq: number, o: { timeoutMs: number }): Promise<void> {
    if (this.lastPushed >= seq) return Promise.resolve()
    return new Promise((resolve) => {
      const w = {
        seq,
        resolve: () => {
          clearTimeout(t)
          resolve()
        },
      }
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w)
        resolve()
      }, o.timeoutMs)
      this.waiters.push(w)
    })
  }

  /**
   * Rebuilds transcript metadata from every row, including turn boundaries that have no ACP
   * projection. Each load threads its own state across pages; none of the live metadata, preview
   * bookkeeping or pushed-row cursor is read or changed by replay.
   */
  replayLoad(
    events: EventEnvelope[],
    state: MetaState = { promptTurnId: null, generation: this.entry.generation },
  ): MetaState {
    for (const e of events) {
      const { meta, next } = stampMeta(e, state)
      state = next
      if (!LOADABLE.includes(e.type) || !this.projects()) continue
      for (const u of toSessionUpdates(e, { replay: true }))
        this.ep.push(
          notify(
            'session/update',
            setHarnessMeta(
              { sessionId: this.entry.key, update: { sessionUpdate: u.sessionUpdate, ...u.payload } },
              meta,
            ),
          ),
        )
    }
    return state
  }

  omitHistory(cut: number): void {
    this.historyCut = Math.max(this.historyCut, cut)
    this.lastPushed = Math.max(this.lastPushed, cut)
  }
}

// Feed maps whose connection has closed. A request still running then must not subscribe again.
const closedFeeds = new WeakSet<Map<string, Feed>>()

/** Releases every subscription one connection's Feeds hold; called when that connection closes. */
export function disposeFeeds(feeds: Map<string, Feed>): void {
  closedFeeds.add(feeds)
  for (const f of feeds.values()) f.dispose()
  feeds.clear()
}

/**
 * How a failure to open a session reaches the wire. A profile with no provider route at all - a home
 * nobody has run `agh config` in - refuses with E_PRESET_UNRESOLVED/no-routes; that is the caller's
 * configuration, not a daemon fault, so it is answered as SEMANTIC_REJECTED/PROVIDER_UNCONFIGURED
 * instead of INTERNAL. Initialization failures retain fixed provider causes for diagnosis without
 * returning exception prose. The worker may drop `detail` but keeps a whitelist `reason` identifier.
 * The authenticated request supplies the session id when that detail was stripped.
 */
export function throwSessionOpenRpcError(error: unknown, sessionId = ''): never {
  const e = error as { code?: unknown; reason?: unknown; detail?: { reason?: unknown } } | null
  if (e?.code === 'SANDBOX_UNAVAILABLE') throw rpcError('SEMANTIC_REJECTED', { code: 'SANDBOX_UNAVAILABLE' })
  // A session that cannot continue on this build says which way it differs and what the person can
  // do next, in both languages; the ledger stays readable and nothing was changed.
  const versionIssue =
    (Object.entries(SESSION_VERSION_CODES) as [SessionVersionIssue, string][]).find(
      ([, code]) => code === e?.code,
    )?.[0] ?? (e?.code === 'E_LEDGER_INTEGRITY' ? 'corrupt' : undefined)
  if (versionIssue) {
    const detail = (e as { detail?: { sessionKey?: unknown; ledgerPath?: unknown; cause?: unknown } }).detail
    const cause = typeof detail?.cause === 'string' ? detail.cause : undefined
    const notice = sessionVersionNotice(versionIssue, {
      sessionId: typeof detail?.sessionKey === 'string' ? detail.sessionKey : sessionId,
      ...(cause ? { cause } : {}),
      ...(typeof detail?.ledgerPath === 'string' ? { ledgerPath: detail.ledgerPath } : {}),
      repinnable: versionIssue === 'older',
    })
    throw rpcError('SEMANTIC_REJECTED', {
      code: notice.code,
      issue: notice.issue,
      actions: notice.actions,
      localized: notice.message,
      ...(cause ? { reason: cause } : {}),
    })
  }
  if (e?.code === 'E_SEAM_INIT') {
    const causes = {
      'provider-unknown': 'E_PROVIDER_UNKNOWN',
      'provider-invalid': 'E_PROVIDER_INVALID',
      'provider-incompatible': 'E_PROVIDER_INCOMPATIBLE',
      'provider-unavailable': 'E_PROVIDER_UNAVAILABLE',
      'provider-duplicate': 'E_PROVIDER_DUPLICATE',
    } as const
    const reason = e.reason ?? e.detail?.reason
    const cause =
      typeof reason === 'string' && Object.hasOwn(causes, reason)
        ? causes[reason as keyof typeof causes]
        : undefined
    throw rpcError('INTERNAL_ERROR', {
      code: cause ?? 'E_SEAM_INIT',
      reason: cause || reason === 'native-glibc-incompatible' ? reason : 'session-initialization-failed',
    })
  }
  if (e?.code === 'E_SANDBOX_WORKSPACE') {
    const reason = e.reason ?? e.detail?.reason
    throw rpcError('SEMANTIC_REJECTED', {
      code: 'E_SANDBOX_WORKSPACE',
      ...(typeof reason === 'string' &&
      [
        'workspace-ancestor-not-directory',
        'workspace-ancestor-unavailable',
        'session-execution-record-invalid',
      ].includes(reason)
        ? { reason, cause: { code: 'E_SANDBOX_WORKSPACE' } }
        : {}),
    })
  }
  if (e?.code === 'E_ENVELOPE' && (e.reason ?? e.detail?.reason) === 'system-prompt-append')
    throw rpcError('SEMANTIC_REJECTED', { reason: 'systemPromptAppend refused' })
  // By reason, as a worker returns it: the message may have been withheld on the way here.
  if (e?.code === 'E_PRESET_UNSUPPORTED') {
    const reason = e.reason ?? e.detail?.reason
    if (reason === 'bundle-unavailable')
      throw rpcError('SEMANTIC_REJECTED', {
        code: 'BUNDLE_UNAVAILABLE',
        reason: 'selected bundle is not installed, enabled and trusted',
      })
    if (reason === 'preset-not-allowed')
      throw rpcError('PRESET_SWITCH_REJECTED', {
        code: 'E_PRESET_UNSUPPORTED',
        reason: 'preset-not-allowed',
      })
  }
  if (e?.code === 'E_LOOP_MISSING')
    throw rpcError('SEMANTIC_REJECTED', {
      code: 'LOOP_MISSING',
      reason: 'selected loop is not installed; install its pinned id and version',
    })
  // A ledger holding a row type this build no longer knows was written by an older build; it fails
  // closed, and the caller is told so rather than handed an internal error.
  if (e?.code === 'E_UNKNOWN_EVENT') throw legacyLedgerRpcError()
  if (e?.code === 'E_PRESET_UNRESOLVED' && (e.reason ?? e.detail?.reason) === 'no-routes')
    throw rpcError('SEMANTIC_REJECTED', {
      code: 'PROVIDER_UNCONFIGURED',
      reason: 'the profile declares no provider routes',
    })
  throwWorkspaceRpcError(error)
}

/** The refusal for a session whose ledger an older build wrote in a format this one cannot read. */
export function legacyLedgerRpcError(): RpcError {
  return rpcError('SEMANTIC_REJECTED', { code: 'LEGACY_LEDGER_FORMAT', reason: 'legacy-ledger-format' })
}

export type { InternalSessionOrigin } from '../session-create.js'

/** Public internal entry point preserves the authenticated admission and error mapping contract. */
export function createSessionInternal(
  cx: LocalContext,
  params: unknown,
  c: CallContext,
  origin?: InternalSessionOrigin,
): Promise<{ sessionId: string }> {
  return createSessionWithAdmission(cx, params, c, throwSessionOpenRpcError, origin)
}

export function registerAcp(
  ep: LocalEndpoint,
  cx: LocalContext,
  feeds: Map<string, Feed>,
  attached: Map<string, AttachedFeed>,
): void {
  const denyOwnership = (method: string, sessionId: string): never => {
    throw rpcError('CAPABILITY_DENIED', { method, sessionId, reason: 'session owner unavailable' })
  }
  const requireOwner = (method: string, sessionId: string): void => {
    try {
      if (cx.sessionOwnership?.resolve(sessionId)?.principalId === ep.conn.principalId) return
    } catch {
      // Storage failure, missing ownership, and cross-principal access share one fixed denial.
    }
    denyOwnership(method, sessionId)
  }
  const feedFor = (entry: SessionEntry, replay = true): Feed => {
    // Nobody is left to push to: hand back a Feed that subscribes to nothing and never makes a
    // prompt wait for rows.
    if (closedFeeds.has(feeds))
      return Object.assign(new Feed(ep, entry, () => undefined), { lastPushed: Number.POSITIVE_INFINITY })
    const known = feeds.get(entry.key)
    if (known?.belongsTo(entry)) {
      if (!replay) known.omitHistory(entry.session.lastSeq)
      return known
    }
    const f = new Feed(
      ep,
      entry,
      () => ep.conn.attached.get(entry.key),
      () => cx.registry.previewSnapshot(entry.key),
    )
    if (!replay) f.omitHistory(entry.session.lastSeq)
    const offEvents = cx.registry.subscribe(entry.key, (e) => {
      // Two sinks, one event, written as two statements. Reaching for a nullish fallback between
      // them - an optional call on the left, a plain call on the right - runs both sides regardless,
      // because onEvent returns undefined, while reading as if only one of them runs. The ACP feed
      // decides for itself whether the connection asked for projections; the attached feed decides
      // for itself about raw rows. boundary.test.ts refuses that shape outright.
      attached.get(entry.key)?.onEvent(e)
      f.onEvent(e)
    })
    let offPreview: () => void
    try {
      offPreview = cx.registry.subscribePreview(
        entry.key,
        (p) => {
          attached.get(entry.key)?.onPreview(p)
          f.onPreview(p)
        },
        () => {
          attached.get(entry.key)?.previewResync()
          f.previewResync()
        },
      )
    } catch (error) {
      offEvents()
      throw error
    }
    f.dispose = () => {
      offEvents()
      offPreview()
      f.closePreview()
    }
    // Only once the new subscription exists: a failed subscribe leaves the old one in place. A
    // replaced entry keeps its listener set, so without this the connection would listen twice.
    known?.dispose()
    feeds.set(entry.key, f)
    // An inference may already be streaming when this Feed starts listening.
    f.previewResync()
    return f
  }
  // Previews refused under pressure are made good once the connection's queue has drained.
  const continueFollowUps = createFollowUpRunner(cx, (entry, seq) =>
    feedFor(entry).pushed(seq, { timeoutMs: cx.quiescenceWaitMs }),
  )
  cx.continueFollowUps = continueFollowUps
  ep.onPreviewLowWater(() => {
    for (const a of attached.values()) a.previewLowWater()
    for (const f of feeds.values()) f.previewLowWater()
  })

  const initialize: Handler = async (params, c) => {
    c.conn.initialized = true
    // Capabilities travel in clientCapabilities._meta, which is where sdk writes them. params._meta
    // is InitializeMeta { auth?, clientId? } with additionalProperties:false - it has no capabilities
    // key, and reading one from there leaves permission false for every client there is.
    const clientMeta = pocket((params as { clientCapabilities?: unknown }).clientCapabilities)
    const declared = clientMeta.capabilities as { permission?: boolean } | undefined
    c.conn.capabilities.permission = declared?.permission === true
    // A label, not an identity: it never becomes principalId, and nothing buckets on it. authGate
    // has already set it from this same pocket before this handler ever runs; setting it again here
    // is a no-op on the credentialed path and the only path that reaches it when there is no gate.
    const clientId = pocket(params).clientId
    if (typeof clientId === 'string') c.conn.clientId = clientId
    const referenceFolders = negotiateReferenceFolders(c.conn, cx.referenceFoldersBinding?.())
    const result = {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        ...(cx.workspaces.admitsExtraRoots ? { sessionCapabilities: { additionalDirectories: {} } } : {}),
        _meta: {
          [META_KEY]: {
            hardTurnBudget: true,
            turnMaxSteps: true,
            turnTimeLimit: true,
            hardTimeLimit: true,
            unattendedRefusal: true,
            sessionOpen: true,
            sessionLoadPreparation: true,
            ...(referenceFolders ? { sessionReferenceFolders: true } : {}),
            ...negotiateJobsReadIfChanged(c.conn, cx.sessionOwnership && clientMeta.jobsReadIfChanged),
            ...negotiateWorkspaceReadCancellation(c.conn, cx),
            ...negotiateWorkspaceReadIfChanged(c.conn, cx),
            ...negotiateWorkspaceChangeSummary(c.conn, cx),
            ...negotiateWorkspaceListBatch(c.conn, cx),
            ...(c.conn.authKind === 'local' &&
            c.conn.credentialKind === 'local' &&
            c.conn.localListener === 'web' &&
            ep.hasManagedInputCount()
              ? { managedInputCount: true }
              : {}),
            // ACP clients may ask a read-only side question while a turn runs; the answer is not part
            // of the conversation and the turn is never cancelled by it.
            sessionBtw: true,
            ...(cx.sessionPromptTitles ? { sessionPromptTitles: true } : {}),
            ...(supportsSessionExactLookup(cx) ? { sessionExactLookup: true } : {}),
            ...(cx.sessionArchivedList ? { sessionArchivedList: true } : {}),
            ...(cx.workspaces.admitsExtraRoots ? { forkAdditionalDirectories: true } : {}),
          },
        },
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
      },
      _meta: {
        agnes: {
          agnesVersion: cx.agnesVersion,
          platform: process.platform, // guards-allow-platform: daemon handshake reports its own OS to clients.
          apis: 'call apis.list',
          features: [...(cx.profileFeatures ?? [])],
        },
      },
    }
    if (
      !cx.workspaceReadOnAttach ||
      !(ep instanceof WorkspaceReadAttachEndpoint) ||
      !ep.canOfferWorkspaceReadOnAttach(cx)
    )
      return result
    const offered = {
      ...result,
      agentCapabilities: {
        ...result.agentCapabilities,
        _meta: { [META_KEY]: { ...result.agentCapabilities._meta[META_KEY], workspaceReadOnAttach: true } },
      },
    }
    ep.offerWorkspaceReadOnAttach(offered, result)
    return offered
  }
  // Credential verification runs before anything else `initialize` does: a failing auth.kind never
  // reaches this handler at all, so `conn.initialized` stays false and every other method keeps
  // refusing NOT_INITIALIZED.
  ep.register('initialize', authGate(ep, cx.auth, initialize))

  ep.register('authenticate', async () => ({}))

  ep.register('session/new', async (params, c) => {
    const result = await createSessionInternal(cx, params, c)
    feedFor(cx.registry.require(result.sessionId))
    return result
  })

  registerSessionIntegrity(ep, cx, requireOwner)

  // The same side question as `_agnes/v1/session.btw`, with the same ownership check and the same
  // per-session in-flight slot: whichever wire asks first wins, the other is told SESSION_BUSY.
  const askBtw = createSessionBtw(cx, requireOwner)
  ep.register('_agnes/session/btw', async (params, c) => askBtw(params as SessionBtwParams, c, 'session/btw'))

  const runPrompt = async (params: unknown, c: CallContext, permissionReceipt?: string) => {
    const p = params as { sessionId: string; prompt: unknown[] }
    requireOwner('session/prompt', p.sessionId)
    let content: ReturnType<typeof fromAcpPrompt>
    try {
      content = fromAcpPrompt(p.prompt)
    } catch {
      throw rpcError('INVALID_PARAMS', { reason: 'Invalid attachment resource or locator.' })
    }
    const entry = cx.registry.require(p.sessionId)
    const creditLimit = pocket(params).creditLimit
    if (
      creditLimit !== undefined &&
      (typeof creditLimit !== 'number' ||
        !Number.isFinite(creditLimit) ||
        creditLimit < 0 ||
        creditLimit > Number.MAX_SAFE_INTEGER / 1_000_000)
    )
      throw rpcError('INVALID_PARAMS', { reason: 'invalid turn credit limit' })
    const maxSteps = pocket(params).maxSteps
    if (
      maxSteps !== undefined &&
      !(typeof maxSteps === 'number' && Number.isInteger(maxSteps) && maxSteps >= 1 && maxSteps <= 1000)
    )
      throw rpcError('INVALID_PARAMS', { reason: 'invalid turn step cap' })
    // The client's own wall-clock limit (agh -p --timeout). The client still cancels at the deadline;
    // core records it so the model is told how much time the turn has.
    const timeLimitMs = pocket(params).timeLimitMs
    if (
      timeLimitMs !== undefined &&
      !(
        typeof timeLimitMs === 'number' &&
        Number.isInteger(timeLimitMs) &&
        timeLimitMs >= 1 &&
        timeLimitMs <= 86_400_000
      )
    )
      throw rpcError('INVALID_PARAMS', { reason: 'invalid turn time limit' })
    // A client with nobody at the keyboard (agh -p, agh run) says so per prompt: the turn it opens
    // then offers no tool that waits on a person. Per prompt, because the same session may be
    // resumed in the TUI or Web later and is attended again there.
    const unattended = pocket(params).unattended
    const clarificationCallback = pocket(params).clarificationCallback
    if (clarificationCallback !== undefined && (unattended !== true || clarificationCallback !== true))
      throw rpcError('INVALID_PARAMS', { reason: 'invalid headless clarification capability' })
    if (unattended !== undefined && typeof unattended !== 'boolean')
      throw rpcError('INVALID_PARAMS', { reason: 'invalid unattended flag' })
    const { unattendedApproval, wrapUpOnMaxSteps, hardTimeLimit } = pocket(params)
    if (
      unattendedApproval !== undefined &&
      (!unattended || (unattendedApproval !== 'notify' && unattendedApproval !== 'refuse'))
    )
      throw rpcError('INVALID_PARAMS', { reason: 'invalid unattended approval policy' })
    if (wrapUpOnMaxSteps !== undefined && (maxSteps === undefined || typeof wrapUpOnMaxSteps !== 'boolean'))
      throw rpcError('INVALID_PARAMS', { reason: 'invalid step wrap-up flag' })
    if (hardTimeLimit !== undefined && (timeLimitMs === undefined || typeof hardTimeLimit !== 'boolean'))
      throw rpcError('INVALID_PARAMS', { reason: 'invalid hard time limit flag' })
    const titleLocale = pocket(params).titleLocale
    if (titleLocale !== undefined && titleLocale !== 'en' && titleLocale !== 'zh-CN')
      throw rpcError('SEMANTIC_REJECTED', { reason: 'unsupported title language' })
    const abort = new AbortController()
    let completed = false
    let queued: QueuedActivationInvocation
    try {
      queued = cx.activationBarrier.enqueue('turn')
    } catch (error) {
      if (error instanceof ActivationInProgressError)
        throw rpcError('OVERLOADED', {
          reason: error.reason,
          operationId: error.operationId,
          retryAfterMs: 500,
        })
      throw error
    }
    if (entry.inflight) {
      queued.cancel()
      throw rpcError('SESSION_BUSY', { sessionId: p.sessionId })
    }
    entry.inflight = { promptId: permissionReceipt ?? 'prompt', abort }
    cx.onPromptStart?.(p.sessionId)
    try {
      let running: ReturnType<typeof entry.session.run> | undefined
      await runQueued(cx.commandQueue, p.sessionId, abort.signal, async () => {
        const invocation = await queued.start()
        try {
          content = await resolvePromptReferences(
            entry.session,
            content,
            pocket(params).references,
            abort.signal,
          )
          const commandId = permissionReceipt ?? randomUUID()
          const actor = await authenticatedInputActor(c.conn, entry.key, cx.resolveActor)
          await entry.session.enqueue('next-turn', {
            content,
            actor: unattended
              ? unattendedActor(
                  clarificationCallback
                    ? { ...actor, attrs: { ...actor.attrs, clarificationCallback: 'available' } }
                    : actor,
                  unattendedApproval === 'notify' || unattendedApproval === 'refuse'
                    ? unattendedApproval
                    : undefined,
                )
              : actor,
            kind: 'prompt',
            commandId,
            ...(wrapUpOnMaxSteps !== undefined ? { wrapUpOnMaxSteps } : {}),
            ...(hardTimeLimit === true ? { hardTimeLimit } : {}),
            ...(titleLocale ? { titleLocale } : {}),
            ...(creditLimit !== undefined ? { budget: creditLimit as number, hardBudget: true } : {}),
            ...(maxSteps !== undefined ? { maxSteps: maxSteps as number } : {}),
            ...(timeLimitMs !== undefined ? { timeLimitMs: timeLimitMs as number } : {}),
          })
          running = invocation.run(async () => {
            for (;;) {
              const out = await entry.session.run({ until: 'turn-end', signal: abort.signal })
              if (out.reason !== 'completed') return out
              const [row] = await entry.session.scan({ type: 'inbox', order: 'desc', limit: 1, lane: 'main' })
              // Older queued inputs can precede this prompt. Only its own claimed item ends the call.
              if (!(row?.data as Inbox)?.items.some((item) => item.commandId === commandId)) return out
              if (abort.signal.aborted) return { ...out, reason: 'aborted' as const }
            }
          })
        } catch (error) {
          invocation.finish()
          throw error
        }
      })
      if (!running) throw rpcError('INTERNAL_ERROR', { code: 'RUN_NOT_STARTED' })
      const out = await running
      completed = out.reason === 'completed'
      // Not before terminalQuiescence: the response is the turn's last word to this client.
      await feedFor(entry).pushed(out.lastSeq, { timeoutMs: cx.quiescenceWaitMs })
      if (out.reason === 'error' && out.error?.code === 'AUTH')
        throw authPromptError(out.error, entry.session.preset?.model.route.primary)
      if (out.error?.code === 'OVERFLOW')
        throw rpcError('SEMANTIC_REJECTED', {
          code: 'OVERFLOW',
          turnEnd: { reason: out.reason },
          error: out.error,
        })
      if (out.reason === 'error')
        throw rpcError('INTERNAL_ERROR', {
          code: 'TURN_ERROR',
          turnEnd: { reason: 'error' },
          error: out.error,
        })
      return {
        stopReason: toAcpStopReason(out.reason as Exclude<TurnEndReason, 'error'>),
        _meta: {
          [META_KEY]: { phase: 'terminalQuiescence', turnEnd: { reason: out.reason } },
          ...(out.error
            ? { [`${META_KEY}.turnError`]: { code: out.error.code, message: out.error.message } }
            : {}),
        },
      }
    } catch (error) {
      if (publicErrorCode(error) === 'E_LEDGER_INTEGRITY')
        throwSessionOpenRpcError({ code: 'E_LEDGER_INTEGRITY' }, p.sessionId)
      throw error
    } finally {
      queued.cancel()
      const followUps =
        !permissionReceipt &&
        entry.inflight?.abort === abort &&
        completed &&
        !abort.signal.aborted &&
        (await runQueued(cx.commandQueue, p.sessionId, new AbortController().signal, async () => {
          const [row] = await entry.session.scan({ type: 'inbox', order: 'desc', limit: 1, lane: 'main' })
          const first = (
            row?.data as { items?: Array<{ target: string; kind?: string }> } | null
          )?.items?.find((item) => item.target === 'next-turn')
          return first?.kind === 'follow_up' || first?.kind === 'steer'
        }).catch(() => false))
      if (entry.inflight?.abort !== abort) {
        // An explicit send-now transferred this session's activity to a fresh runner.
      } else if (followUps && entry.inflight) continueFollowUps(entry, entry.inflight)
      else {
        entry.inflight = null
        cx.onPromptEnd?.(p.sessionId)
      }
    }
  }
  ep.register('session/prompt', runPrompt)
  registerSessionLoading(ep, cx, feedFor, requireOwner, throwSessionOpenRpcError, runPrompt)

  ep.register('session/cancel', async (params, c) => {
    const sessionId = (params as { sessionId: string }).sessionId
    requireOwner('session/cancel', sessionId)
    const e = cx.registry.get(sessionId)
    const receipt = pocket(params).permissionReceipt
    if (receipt !== undefined && (!e?.inflight || receipt !== e.inflight.promptId)) return
    const running = e?.inflight
    if (running && receipt !== undefined) {
      running.abort.abort()
      return
    }
    if (e) await e.session.controls.apply('cancel', connActor(c.conn), `acp-cancel:${cx.clock()}`)
    e?.inflight?.abort.abort()
  })

  // `modeId` is ACP's name for a preset. Both switch methods validate against the owning session's
  // composition, including any presets it pinned from bundles, before handing the view to Core.
  ep.register('session/set_mode', async (params) => {
    const p = params as { sessionId: string; modeId: string }
    requireOwner('session/set_mode', p.sessionId)
    const entry = cx.registry.require(p.sessionId)
    try {
      const resolved = cx.host.validatePresetSwitch(p.modeId, p.sessionId)
      await runQueued(cx.commandQueue, p.sessionId, new AbortController().signal, async () => {
        await entry.session.setPreset(resolved.view)
      })
      return {}
    } catch (e) {
      return mapCore(e)
    }
  })
}
