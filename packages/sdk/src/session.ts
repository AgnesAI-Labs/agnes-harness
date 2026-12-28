import type { ReferenceSelection, SessionReferenceSearchResult } from '@agnes/protocol'
import { PermissionGate, type PermissionHandler, type PermissionRequest } from './permission.js'
import {
  negotiatePrompt,
  promptMetadata,
  type TurnOptions,
  terminalError,
  toContentBlocks,
} from './prompt-budget.js'
import { type ReferenceSearchOptions, searchSessionReferences } from './reference-search.js'
import * as scoped from './scoped-prompt.js'

export type { PermissionOption, PermissionOutcome, PermissionRequest } from './permission.js'
export { toContentBlocks } from './prompt-budget.js'
export type { DeliverablesOptions, NavigationCardsOptions, ToolDetail } from './session-tool-records.js'

import {
  type AcpStopReason,
  AGNES_ERRORS,
  type AttachFilter,
  type ContentBlock,
  type Cursor,
  type EffectiveFromResult,
  type EventEnvelope,
  getHarnessMeta,
  type HarnessMeta,
  JSONRPC_ERRORS,
  type SessionBudgetResult,
  type SessionDeliverablesResult,
  type SessionJob,
  type SessionJobsControlParams,
  type SessionJobsControlResult,
  type SessionJobsReadResult,
  type SessionNavigationCardsResult,
  type SessionPreviewParams,
  type SessionProjectUIHistoryParams,
  type SessionProjectUIOpeningParams,
  type SessionProjectUIParams,
  type SessionProjectUIPatchParams,
  type SessionSetModelParams,
  type SessionSetModelResult,
  type SessionSetToolFilterResult,
  type SessionToolFilterRequest,
  type SessionUndoPreviewResult,
  type SessionUndoResult,
  type SessionWorkspaceChangeSummaryResult,
  type SessionWorkspaceChangesParams,
  type SessionWorkspaceListResult,
  type SessionWorkspaceReadIfChangedResult,
  type SessionWorkspaceReadResult,
  type TurnEndReason,
  toAcpPrompt,
  toAcpStopReason,
  UI_HISTORY_DEFAULT_LIMIT,
  UI_OPENING_DEFAULT_MAX_NODES,
  UI_PROJECTION_DEFAULT_MAX_BYTES,
  type UIHistoryCursor,
  type UIHistoryPage,
  type UIOpeningResult,
  type UIProjectionUpdate,
  type UITimeline,
  validateEvent,
  validateMethod,
} from '@agnes/protocol'
import type { Client } from './client.js'
import { JsonRpcError, ProtocolViolation, TransportClosed } from './errors.js'
import { notifyListeners } from './events.js'
import { SessionEventStream } from './session-event-stream.js'
import { SessionReads } from './session-reads.js'
import * as toolRecords from './session-tool-records.js'
// A handle on one conversation. It owns two things the client cannot own for it:
// the running position in that session's event stream (cursor, generation), and the
// assembly of a turn's outcome out of two independent arrivals - the prompt response
// and the terminal notification that precedes it.
import {
  type CompactOutcome,
  resendPending,
  submitCommand,
  submitCompactAware,
  submitInput,
} from './submit.js'
import { WorkspaceReadScope } from './workspace-read-scope-state.js'

type JobControlInput<P = SessionJobsControlParams> = P extends unknown
  ? Omit<P, 'sessionId' | 'commandId'> & { commandId?: string }
  : never

export type TurnResult = {
  stopReason: AcpStopReason
  error?: { code: string; message: string }
  reason: TurnEndReason
  lastSeq: number
  credits?: NonNullable<HarnessMeta['credits']>
}

export type UIOpeningOptions = Pick<SessionProjectUIOpeningParams, 'surface' | 'maxNodes' | 'maxBytes'>
export type UIHistoryOptions = Pick<SessionProjectUIHistoryParams, 'limit' | 'maxBytes'>

// Used only when a turn produced no terminal notification of its own; the ACP stop
// reason is coarser than our own vocabulary, so this is a fallback, not the mapping.
const REASON_FROM_STOP: Record<AcpStopReason, TurnEndReason> = {
  end_turn: 'completed',
  max_turn_requests: 'max_steps',
  cancelled: 'aborted',
  refusal: 'budget',
  max_tokens: 'completed',
}

export type LedgerEvent = EventEnvelope & { _meta: HarnessMeta }

const EVENT_METHOD = '_agnes/v1/session.event'
const CURSOR_EVERY = 50
const CURSOR_INTERVAL_MS = 2_000

/** Server-to-client notification carrying streamed text that is never a ledger row. */
const PREVIEW_METHOD = '_agnes/v1/session.preview'
export type SessionNotificationListener = (
  method: string,
  params: Record<string, unknown>,
  meta: HarnessMeta | undefined,
) => void

type TurnEndRecord = {
  error?: TurnResult['error']
  reason: TurnEndReason
  seq: number
  credits?: TurnResult['credits']
}

// The other direction from REASON_FROM_STOP: a turn end observed after the fact (either
// from `lastTurnEnd` or from a terminalQuiescence/parked notification reached while
// waiting one out) is turned back into the ACP shape `prompt()` promises its caller.
// `error` has no ACP stop reason of its own (protocol/codec/stop-reason.ts) - the request
// that would have carried it failed instead, so anything that reaches here as `error` is
// itself the fallback of a fallback and reported as a plain end_turn rather than thrown.
function resultFromTurnEnd(end: TurnEndRecord): TurnResult {
  return {
    stopReason: end.reason === 'error' ? 'end_turn' : toAcpStopReason(end.reason),
    reason: end.reason,
    ...(end.error ? { error: end.error } : {}),
    lastSeq: end.seq,
    ...(end.credits ? { credits: end.credits } : {}),
  }
}

function invalidUIProjection(detail: string): never {
  throw new ProtocolViolation(`invalid UI projection response: ${detail}`)
}

function encodedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

function checkOpeningResult(
  sessionId: string,
  result: UIOpeningResult,
  maxNodes = UI_OPENING_DEFAULT_MAX_NODES,
  maxBytes = UI_PROJECTION_DEFAULT_MAX_BYTES,
): void {
  const { timeline, history } = result
  if (timeline.sessionId !== sessionId) invalidUIProjection('opening session mismatch')
  if (timeline.nodes.length > maxNodes) invalidUIProjection('opening node limit exceeded')
  if (encodedBytes(result) > maxBytes) invalidUIProjection('opening byte limit exceeded')
  if (history.startIndex + timeline.nodes.length !== history.totalNodes)
    invalidUIProjection('opening window coordinates mismatch')
  if (history.hasEarlier !== history.startIndex > 0) invalidUIProjection('opening continuation mismatch')
}

function checkHistoryPage(
  sessionId: string,
  page: UIHistoryPage,
  limit = UI_HISTORY_DEFAULT_LIMIT,
  maxBytes = UI_PROJECTION_DEFAULT_MAX_BYTES,
): void {
  if (page.sessionId !== sessionId) invalidUIProjection('history session mismatch')
  if (page.nodes.length > limit) invalidUIProjection('history node limit exceeded')
  if (encodedBytes(page) > maxBytes) invalidUIProjection('history byte limit exceeded')
  if (page.startIndex + page.nodes.length > page.totalNodes)
    invalidUIProjection('history page coordinates mismatch')
  if (page.hasEarlier !== page.startIndex > 0) invalidUIProjection('history continuation mismatch')
}

export class Session {
  private readonly reads: SessionReads
  private readonly stream: SessionEventStream
  readonly #workspaceReadScope: WorkspaceReadScope
  private readonly enders = new Set<() => void>()
  private cursorDirty = 0
  private cursorTimer: ReturnType<typeof setTimeout> | null = null
  private lastTurnEnd: TurnEndRecord | null = null
  // The promptTurnId off the most recent notification carrying harness meta, regardless of
  // phase. A prompt() that loses its transport uses this to recognise the terminal
  // notification for *its own* turn once the connection comes back - never just the next
  // terminalQuiescence to come along, which could belong to a turn started after it.
  private lastPromptTurnId: string | null = null
  // One entry per prompt() parked waiting for that terminal notification, settled the
  // moment the session closes for good - a wait nothing will ever answer otherwise, once
  // reconnection itself has been given up on.
  private readonly quiescenceWaiters = new Set<(err: Error) => void>()
  // A runtime worker may be reclaimed while this client transport stays connected. Reopening the
  // durable session is only safe with the workspace supplied by session.new/load; never infer one
  // from process.cwd() in a browser-capable SDK.
  private workspace: string | null
  private restoring: { epoch: number; promise: Promise<void> } | null = null
  private readonly permission = new PermissionGate()
  withdrawPermission(requestId: string, reason: 'stopped' | 'deadline' | 'detached'): void {
    this.permission.withdraw(requestId, reason)
  }
  onPermissionRequest(handler: PermissionHandler): () => void {
    return this.permission.register(handler)
  }
  answerPermission(request: PermissionRequest) {
    return this.permission.answer(request)
  }
  readonly listeners = new Set<SessionNotificationListener>()

  constructor(
    readonly client: Client,
    readonly id: string,
    cwd?: string,
  ) {
    this.#workspaceReadScope = new WorkspaceReadScope(this, () => this.restoring !== null)
    this.reads = new SessionReads(client, () => this, this.#workspaceReadScope)
    this.stream = new SessionEventStream(client, id, this.#workspaceReadScope, (attached, grant) => {
      if (attached)
        this.#workspaceReadScope.confirmAttachment(this.restoring?.epoch !== this.stream.epoch, grant)
      else this.#workspaceReadScope.update()
    })
    this.workspace = cwd || null
  }

  /** The workspace session.new/load supplied for this session, when one did. */
  get cwd(): string | undefined {
    return this.workspace ?? undefined
  }

  /** Called when a later explicit load supplies information an older cached handle lacked. */
  rememberWorkspace(cwd: string): void {
    if (!cwd || cwd === this.workspace) return
    this.workspace = cwd
    this.#workspaceReadScope.update()
  }

  get lastSeq(): number {
    return this.stream.lastSeq
  }

  get generation(): number {
    return this.stream.generation
  }

  /** What the server reported as its own last row at the most recent attach. */
  get lastServerSeq(): number {
    return this.stream.lastServerSeq
  }

  get attached(): boolean {
    return this.stream.attached
  }

  get closed(): boolean {
    return this.stream.closed
  }

  /** A copy: the filter in force is a fact about the subscription, not a handle on it. */
  get filter(): AttachFilter {
    return this.stream.filter
  }

  cursor(): Cursor {
    return this.stream.cursor()
  }

  /** Entry point for everything the client routes to this session id. */
  onNotification(method: string, params: Record<string, unknown>): void {
    if (method === EVENT_METHOD) {
      const seq = (params.event as { seq?: unknown } | undefined)?.seq
      // Deduplicated here rather than per iterator: the wire stream belongs to the
      // session, so two iterators must agree on which rows were already delivered.
      if (typeof seq !== 'number' || seq <= this.stream.lastAdmitted) return
      // `METHODS` lists this notification, but `call()`'s validation covers what this
      // client sends, not what it receives, so the row is checked here before anyone can
      // see it as a `LedgerEvent`. Dropped rather than thrown: this runs on the
      // connection's read loop, where throwing would take every later notification down.
      const row = validateEvent(params.event)
      if (!row.ok) {
        // Dropped, but never silently: the only other symptom is a consumer parked in
        // next() forever, which is indistinguishable from an idle daemon and which under
        // `-p` is a hang rather than an exit code.
        this.client.notice({ kind: 'invalid-event', sessionId: this.id, seq, errors: row.errors })
        return
      }
      this.stream.admit(seq)
    }
    const meta = getHarnessMeta(params)
    if (meta) {
      // Latest wins, unlike the two watermarks below: this is which turn is currently in
      // flight, not a position that must never walk backwards.
      this.lastPromptTurnId = meta.promptTurnId
      // Highest wins rather than latest wins, for both positions and for the same
      // reason: a replayed prefix after a re-attach must not walk them backwards. A
      // generation that went back would be persisted as the cursor's own, and the next
      // resume would be refused as stale.
      this.stream.observe(meta)
      if (meta.turnEnd)
        this.lastTurnEnd = {
          ...terminalError(params._meta, params.event),
          reason: meta.turnEnd.reason,
          seq: meta.eventSequence,
          ...(meta.credits ? { credits: meta.credits } : {}),
        }
    }
    if (method !== PREVIEW_METHOD) this.reads.changed()
    notifyListeners(this.listeners, `session ${this.id}`, method, params, meta)
  }

  attach(opts: { cursor?: Cursor; filter?: AttachFilter } = {}): Promise<void> {
    return this.stream.attach(opts)
  }

  /** Share the current or pending event subscription, creating a default one only if needed. */
  joinEventStream(): Promise<void> {
    return this.stream.join()
  }

  /** Recover only the dropped event subscription; never resend mutations or move approvals. */
  onStreamOverloaded(): void {
    this.stream.onOverloaded(() => this.attachForRecovery())
  }

  detach(): Promise<void> {
    const detaching = this.stream.detach(() => this.flushCursor())
    this.reads.invalidate()
    return detaching
  }

  // Reconnect must replay pending writes before resuming the event stream.
  async recover(): Promise<void> {
    const epoch = this.stream.epoch
    await this.client.resendPending(this.id)
    if (!this.stream.isCurrent(epoch)) return
    try {
      await this.attachForRecovery()
    } catch (e) {
      if (!this.stream.isCurrent(epoch)) return
      if (!this.isSessionNotFound(e)) throw e
      if (!this.workspace) {
        // A handle without the workspace session.new/load supplied cannot reopen a reclaimed session.
        await this.onClosed()
        return
      }
      await this.restoreAfterReclaim()
    }
  }

  /** Cursor repairs used by reconnect and idle-worker restoration. */
  private async attachForRecovery(): Promise<void> {
    const epoch = this.stream.epoch
    const cursor = this.stream.appliedCursor()
    try {
      await this.attach({ cursor, filter: this.filter })
    } catch (error) {
      this.stream.requireCurrent(epoch)
      if (!(error instanceof JsonRpcError)) throw error
      if (error.code === AGNES_ERRORS.GENERATION_STALE) {
        const generation = Number(error.data.generation)
        if (!Number.isSafeInteger(generation) || generation < 1 || generation < this.generation) throw error
        this.stream.setGeneration(generation)
        this.client.emit('generationChanged', { sessionId: this.id, generation })
        this.stream.requireCurrent(epoch)
        if (generation < this.generation) throw error
        await this.attach({ cursor: { fromSeq: cursor.fromSeq, generation }, filter: this.filter })
        return
      }
      if (error.code === AGNES_ERRORS.CURSOR_OUT_OF_RANGE) {
        if (cursor.generation < this.generation) throw error
        const earliestSeq = Number(error.data.earliestSeq)
        this.client.emit('gap', { sessionId: this.id, earliestSeq })
        this.stream.requireCurrent(epoch)
        if (cursor.generation < this.generation) throw error
        this.stream.lastApplied = Math.max(0, earliestSeq - 1)
        await this.attach({ cursor: this.stream.appliedCursor(), filter: this.filter })
        return
      }
      throw error
    }
  }

  private isSessionNotFound(error: unknown): error is JsonRpcError {
    return error instanceof JsonRpcError && error.code === AGNES_ERRORS.SESSION_NOT_FOUND
  }

  /** One load/attach sequence per handle, even if several callers observe the reclaimed worker. */
  private restoreAfterReclaim(): Promise<void> {
    if (this.restoring) return this.restoring.promise
    const cwd = this.workspace
    if (!cwd) return Promise.reject(new Error('session workspace unavailable'))
    const wasAttached = this.attached
    const epoch = this.stream.epoch
    let restored = false
    // Publish the attempt and retire its old binding before observers can reenter or the load can start.
    const promise = Promise.resolve()
      .then(async () => {
        this.stream.requireCurrent(epoch)
        await this.client.restoreSession(this.id, cwd)
        if (wasAttached && this.stream.isCurrent(epoch)) await this.attachForRecovery()
        restored = true
      })
      .finally(() => {
        this.restoring = null
        this.#workspaceReadScope.update(restored && this.stream.isCurrent(epoch))
      })
    this.restoring = { epoch, promise }
    this.reads.invalidate()
    return promise
  }

  budget(): Promise<SessionBudgetResult> {
    return this.client.call<SessionBudgetResult>('_agnes/v1/session.budget', { sessionId: this.id })
  }

  factChain(
    anchor: import('@agnes/protocol').FactChainAnchor,
    laneId = 'main',
    options: import('./client.js').CallOptions = {},
  ): Promise<import('@agnes/protocol').FactChainResult> {
    return this.client.factChain({ sessionId: this.id, laneId, anchor }, options)
  }

  jobsRead(jobId?: string): Promise<SessionJobsReadResult> {
    return this.client.call('_agnes/v1/session.jobs.read', {
      sessionId: this.id,
      ...(jobId ? { jobId } : {}),
    })
  }

  jobsControl(input: JobControlInput): Promise<SessionJobsControlResult> {
    return this.client.call('_agnes/v1/session.jobs.control', {
      ...input,
      sessionId: this.id,
      commandId: input.commandId ?? crypto.randomUUID(),
    })
  }

  /** Runs one non-interactive shell command on the daemon host; poll `jobsRead(job.id)` for output. */
  async jobsRun(
    command: string,
    options: { timeoutMs?: number; commandId?: string } = {},
  ): Promise<SessionJob> {
    const { output } = await this.jobsControl({
      operation: 'run',
      command,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.commandId === undefined ? {} : { commandId: options.commandId }),
    })
    if (!('id' in output)) throw new Error('session.jobs.control run returned no job')
    return output
  }

  workspaceChanges(
    input: Omit<SessionWorkspaceChangesParams, 'sessionId'> = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<import('@agnes/protocol').SessionWorkspaceChangesResult> {
    return this.reads.workspaceChanges({ ...input, sessionId: this.id }, options.signal)
  }

  /** Read the count or file marks from the unfiltered session-wide change list. */
  workspaceChangeSummary(
    mode: 'count' | 'marks',
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<SessionWorkspaceChangeSummaryResult> {
    return this.reads.workspaceChangeSummary(mode, signal)
  }

  /** What undoing a turn's file changes would do (the latest file-changing turn when `turn` is omitted). Read-only. */
  undoPreview(turn?: number): Promise<SessionUndoPreviewResult> {
    return this.client.call<SessionUndoPreviewResult>('_agnes/v1/session.undo.preview', {
      sessionId: this.id,
      ...(turn === undefined ? {} : { turn }),
    })
  }

  /**
   * Put a turn's file changes back. Owner only; refused while a turn runs and, as a whole, when a file
   * changed after the turn. A retry with the same `commandId` returns the first attempt's result.
   */
  undo(turn: number, opts: { commandId?: string } = {}): Promise<SessionUndoResult> {
    return this.client.call<SessionUndoResult>('_agnes/v1/session.undo', {
      sessionId: this.id,
      turn,
      commandId: opts.commandId ?? crypto.randomUUID(),
    })
  }

  workspaceList(path = '', options: { signal?: AbortSignal } = {}): Promise<SessionWorkspaceListResult> {
    return this.reads.workspaceList(path, false, options.signal)
  }

  workspaceBrowse(path = '', options: { signal?: AbortSignal } = {}): Promise<SessionWorkspaceListResult> {
    return this.reads.workspaceList(path, true, options.signal)
  }

  searchReferences(
    query: string,
    options: ReferenceSearchOptions = {},
  ): Promise<SessionReferenceSearchResult> {
    return searchSessionReferences(this.client, this.id, query, options)
  }

  workspaceRead(
    path: string,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<SessionWorkspaceReadResult> {
    return this.reads.workspaceRead(path, signal)
  }

  /** Revalidate a complete text copy using its returned workspace path and strong revision. */
  workspaceReadIfChanged(
    path: string,
    revision: string,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<SessionWorkspaceReadIfChangedResult> {
    return this.reads.workspaceReadIfChanged(path, revision, signal)
  }

  setPreset(preset: string): Promise<EffectiveFromResult> {
    return this.client.call<EffectiveFromResult>('_agnes/v1/session.setPreset', {
      sessionId: this.id,
      preset,
    })
  }

  /**
   * Narrows the tools this session may use, for the rest of the session: `deny` is added to what is
   * already denied, `allow` is intersected with any earlier `allow`. Nothing in the session can
   * widen it again, so to get a tool back start a new session or fork from before the call. Names
   * are exact tool names from `tools()`; an unknown name refuses the whole call. Owner only. A retry
   * with the same `commandId` returns the first attempt's result. An older daemon answers
   * METHOD_NOT_FOUND (-32601): the filter was not applied.
   */
  setToolFilter(
    filter: SessionToolFilterRequest,
    opts: { commandId?: string } = {},
  ): Promise<SessionSetToolFilterResult> {
    return this.client.call<SessionSetToolFilterResult>('_agnes/v1/session.setToolFilter', {
      sessionId: this.id,
      commandId: opts.commandId ?? crypto.randomUUID(),
      ...filter,
      ...scoped.configurationReceipt(this),
    })
  }

  async setModel(sel: Omit<SessionSetModelParams, 'sessionId' | 'permissionReceipt'>) {
    const conditional = sel.ifModelSwitch !== undefined
    const result = await this.client
      .call<SessionSetModelResult>('_agnes/v1/session.setModel', {
        sessionId: this.id,
        ...sel,
        ...scoped.configurationReceipt(this),
      })
      .catch((error: unknown) => {
        if (
          conditional &&
          error instanceof JsonRpcError &&
          error.code === JSONRPC_ERRORS.INVALID_PARAMS &&
          error.data.code === 'UNKNOWN_KEY' &&
          error.data.key === 'ifModelSwitch'
        )
          error.message =
            'The daemon does not support ifModelSwitch. Upgrade the daemon to use a conditional model switch.'
        throw error
      })
    if (conditional && result.modelSwitch?.seq !== result.effectiveFromSeq)
      throw new ProtocolViolation('Missing or mismatched model switch reference')
    return result
  }

  setYolo(enabled: boolean): Promise<EffectiveFromResult> {
    return this.client.call<EffectiveFromResult>('_agnes/v1/session.setYolo', {
      sessionId: this.id,
      enabled,
    })
  }

  integrity(verify = false): Promise<import('@agnes/protocol').SessionIntegrityStatus> {
    return this.client.session.integrity(this.id, verify)
  }

  projectUI(upto?: number, opts: Pick<SessionProjectUIParams, 'surface'> = {}): Promise<UITimeline> {
    return this.reads.read<UITimeline>('_agnes/v1/session.projectUI', {
      sessionId: this.id,
      ...(upto !== undefined ? { upto } : {}),
      ...(opts.surface !== undefined ? { surface: opts.surface } : {}),
    })
  }

  projectUIPatch(
    after: number,
    upto?: number,
    opts: Pick<SessionProjectUIPatchParams, 'surface'> = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<UIProjectionUpdate> {
    return this.reads.projectUIPatch(after, upto, opts, options.signal)
  }

  /**
   * Reads a bounded tail window at one stable ledger cut. The returned opaque history cursor is
   * only for projectUIHistory(); it is deliberately unrelated to the live event attach cursor.
   */
  projectUIOpening(
    opts: UIOpeningOptions = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<UIOpeningResult> {
    const params = {
      sessionId: this.id,
      ...(opts.surface !== undefined ? { surface: opts.surface } : {}),
      ...(opts.maxNodes !== undefined ? { maxNodes: opts.maxNodes } : {}),
      ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
    }
    return this.reads.projectUIOpening(
      params,
      options.signal,
      (result) => checkOpeningResult(this.id, result, params.maxNodes, params.maxBytes),
      opts.surface === 'tui' ? this.stream.pendingInitialAttachment() : undefined,
    )
  }

  /** Reads the next older page without moving the live event/projection watermark. */
  projectUIHistory(
    cursor: UIHistoryCursor,
    opts: UIHistoryOptions = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<UIHistoryPage> {
    const params = {
      sessionId: this.id,
      cursor,
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
    }
    return this.reads.projectUIHistory(params, options.signal, (result) =>
      checkHistoryPage(this.id, result, params.limit, params.maxBytes),
    )
  }

  /** Tools and authorized resources visible in this session's pinned runtime. */
  uiAction(
    input: Omit<import('@agnes/protocol').UiActionParams, 'sessionId'>,
  ): Promise<import('@agnes/protocol').UiActionReceipt> {
    return this.client.call('_agnes/v1/ui.action', { ...input, sessionId: this.id })
  }

  uiRead(
    input: Omit<import('@agnes/protocol').UiReadParams, 'sessionId'> = {},
  ): Promise<import('@agnes/protocol').UiReadResult> {
    return this.reads.read('_agnes/v1/ui.read', { ...input, sessionId: this.id })
  }

  /** Re-queries bound data for one open surface. The stored revision stays the author's. */
  uiRefresh(
    input: Omit<import('@agnes/protocol').UiRefreshParams, 'sessionId'>,
  ): Promise<import('@agnes/protocol').UiSurfaceRecord> {
    return this.client.call('_agnes/v1/ui.refresh', { ...input, sessionId: this.id })
  }

  tools(): Promise<import('@agnes/protocol').SessionToolsResult> {
    return this.client.call('_agnes/v1/session.tools', { sessionId: this.id })
  }

  /** Same authenticated read as tools(); undefined means an older server without this snapshot. */
  async capabilities(): Promise<import('@agnes/protocol').SessionCapabilitySet | undefined> {
    return (await this.tools()).capabilities
  }

  /** Reads one durable tool call and its optional result without changing the live attach cursor. */
  readToolDetail(
    callSeq: number,
    resultSeq?: number,
    opts: { signal?: AbortSignal } = {},
  ): Promise<toolRecords.ToolDetail> {
    return toolRecords.readToolDetail(this.client, this.id, callSeq, resultSeq, opts)
  }

  /** One bounded page of durable deliverable results recorded after `afterSeq`; continue from `nextAfterSeq`. */
  deliverables(opts?: toolRecords.DeliverablesOptions): Promise<SessionDeliverablesResult> {
    return toolRecords.readDeliverables(this.reads, this.id, opts)
  }

  /** One bounded page of completed-turn navigation cards after `afterSeq`; continue from `nextAfterSeq`. */
  navigationCards(opts?: toolRecords.NavigationCardsOptions): Promise<SessionNavigationCardsResult> {
    return toolRecords.readNavigationCards(this.reads, this.id, opts)
  }

  async prompt(
    input: ContentBlock[] | string,
    opts: TurnOptions & {
      signal?: AbortSignal
      titleLocale?: 'en' | 'zh-CN'
      references?: readonly ReferenceSelection[]
    } = {},
  ): Promise<TurnResult> {
    opts.signal?.throwIfAborted()
    // Captured by identity: the outcome of *this* turn is only the record that was
    // installed while the request was in flight, never one left over from a past turn.
    const before = this.lastTurnEnd
    // Best effort: the turn's own outcome is what the caller gets either way, so a
    // cancel that cannot be sent must not become an unhandled rejection. Held for the
    // whole call, including a fallback wait on quiescence: an abort during that wait
    // still means "stop the turn", and there is still a `session/cancel` worth sending.
    const onAbort = () => {
      this.cancel().catch(() => undefined)
    }
    opts.signal?.throwIfAborted()
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      return await this.requestPrompt(input, before, false, opts.titleLocale, opts.references, opts)
    } finally {
      opts.signal?.removeEventListener('abort', onAbort)
    }
  }

  private async requestPrompt(
    input: ContentBlock[] | string,
    before: TurnEndRecord | null,
    restored = false,
    titleLocale?: 'en' | 'zh-CN',
    references?: readonly ReferenceSelection[],
    limits?: TurnOptions & { signal?: AbortSignal },
  ): Promise<TurnResult> {
    try {
      // No deadline: a turn is bounded by the transport's liveness, not by a stopwatch.
      const r = await scoped.callPrompt(
        this,
        toAcpPrompt(toContentBlocks(input)),
        promptMetadata(titleLocale, references, limits),
        { timeoutMs: null, ...negotiatePrompt(limits) },
      )
      // A queued cancellation can finish without opening a turn; an older completed turn is not its result.
      const end =
        this.lastTurnEnd !== before &&
        this.lastTurnEnd &&
        this.lastTurnEnd.reason !== 'error' &&
        toAcpStopReason(this.lastTurnEnd.reason) === r.stopReason
          ? this.lastTurnEnd
          : null
      return {
        ...(end?.error ? { error: end.error } : {}),
        ...terminalError(r._meta),
        stopReason: r.stopReason,
        reason: end?.reason ?? REASON_FROM_STOP[r.stopReason],
        lastSeq: end?.seq ?? this.lastSeq,
        ...(end?.credits ? { credits: end.credits } : {}),
      }
    } catch (e) {
      // daemon rejected before enqueue/run: the durable ledger still exists, only its idle worker
      // was reclaimed. Recreate runtime state, restore the raw-event cursor, and retry this prompt
      // exactly once. No other failure is safe to replay here.
      if (scoped.hasPromptReceipt(this)) throw e
      if (this.isSessionNotFound(e)) {
        if (!restored && this.workspace) {
          await this.restoreAfterReclaim()
          return this.requestPrompt(input, before, true, titleLocale, references, limits)
        }
        this.#workspaceReadScope.invalidateAttachment()
      }
      // The request itself failing to the transport dropping, not to a cancel or a
      // protocol error, is the one case with anything to wait for: the daemon may already
      // have finished the turn, and the reconnect loop (reattach.ts) is what brings the
      // notification that says so. `shuttingDown` and `isClosed` both mean nobody is
      // coming back to send it, so falling through to `throw e` there is deliberate.
      if (e instanceof TransportClosed && !this.client.shuttingDown && !this.client.isClosed) {
        // The terminal notification can beat the transport's own death onto the wire -
        // resolved already by the time the request rejects. Checked before registering a
        // listener, not after: a notification that already arrived is not going to arrive
        // a second time for a fresh listener to catch.
        if (this.lastTurnEnd !== before && this.lastTurnEnd) return resultFromTurnEnd(this.lastTurnEnd)
        return this.waitForQuiescence(this.lastPromptTurnId)
      }
      throw e
    }
  }

  // Parked until the notification for *this* turn's end reaches this session, or the
  // session closes for good without ever delivering one. `turnId` pins which turn: without
  // it, a `terminalQuiescence` belonging to whatever prompt happens to run next would be
  // mistaken for this one's answer.
  private waitForQuiescence(turnId: string | null): Promise<TurnResult> {
    return new Promise((resolve, reject) => {
      const listener: SessionNotificationListener = (_method, _params, meta) => {
        if (!meta || (meta.phase !== 'terminalQuiescence' && meta.phase !== 'parked')) return
        if (turnId !== null && meta.promptTurnId !== turnId) return
        cleanup()
        resolve(
          resultFromTurnEnd({
            ...terminalError(_params._meta, _params.event),
            reason: meta.turnEnd?.reason ?? 'completed',
            seq: meta.eventSequence,
            ...(meta.credits ? { credits: meta.credits } : {}),
          }),
        )
      }
      const onClose = (err: Error) => {
        cleanup()
        reject(err)
      }
      const cleanup = () => {
        this.listeners.delete(listener)
        this.quiescenceWaiters.delete(onClose)
      }
      this.listeners.add(listener)
      this.quiescenceWaiters.add(onClose)
    })
  }

  /** `unattended: true` says nobody attends the input (see `followUp`); a running turn stays as it is. */
  steer(
    input: ContentBlock[] | string,
    opts: { commandId?: string; references?: readonly ReferenceSelection[]; unattended?: boolean } = {},
  ): Promise<number> {
    return submitInput(this.client, this.id, 'steer', input, opts)
  }

  /**
   * Authoritative controls of this session's pinned Loop, and its durable pause/queue state.
   * Without `afterSeq` this is the latest window of at most 200 facts. `factsMore` then means
   * older facts may exist; use `afterSeq` (from 0) and follow `factsThrough` to read that history.
   */
  controls(
    opts: { afterSeq?: number } = {},
  ): Promise<import('@agnes/protocol/gen/agnes-v1').SessionControlStateResult> {
    return this.reads.read('_agnes/v1/session.controls', { sessionId: this.id, ...opts })
  }

  control(
    action: import('@agnes/protocol/gen/agnes-v1').SessionControlParams['action'],
    opts: { itemId?: string; childId?: string; text?: string; commandId?: string } = {},
  ): Promise<number> {
    return submitCommand(
      this.client,
      this.id,
      'control',
      {
        sessionId: this.id,
        action,
        ...(opts.itemId ? { itemId: opts.itemId } : {}),
        ...(opts.childId ? { childId: opts.childId } : {}),
        ...(opts.text !== undefined ? { text: opts.text } : {}),
      },
      opts.commandId,
    )
  }
  stopChild(childId: string, opts: { commandId?: string } = {}): Promise<number> {
    return this.control('child-stop', { ...opts, childId })
  }
  continueChild(childId: string, text: string, opts: { commandId?: string } = {}): Promise<number> {
    return this.control('child-continue', { ...opts, childId, text })
  }
  pause(opts: { commandId?: string } = {}): Promise<number> {
    return this.control('pause', opts)
  }
  resume(opts: { commandId?: string } = {}): Promise<number> {
    return this.control('resume', opts)
  }
  interrupt(itemId: string, opts: { commandId?: string } = {}): Promise<number> {
    return this.control('interrupt', { ...opts, itemId })
  }
  /** Atomically turn this existing queued item into guidance without sending a second message. */
  promoteQueued(itemId: string, opts: { commandId?: string } = {}): Promise<number> {
    return this.control('promote', { ...opts, itemId })
  }

  /** All locally owned unresolved submissions, including commands excluded from automatic replay. */
  pendingCommands() {
    return this.client.journal.pending(this.id)
  }

  /** Explicit reconciliation resends only the original command, with its original identity. */
  checkCommand(commandId: string): Promise<void> {
    return resendPending(this.client, this.id, commandId)
  }

  editQueued(
    itemId: string,
    input: ContentBlock[] | string,
    opts: { commandId?: string } = {},
  ): Promise<number> {
    return submitCommand(
      this.client,
      this.id,
      'editQueued',
      { sessionId: this.id, itemId, content: toContentBlocks(input) },
      opts.commandId,
    )
  }

  /**
   * `unattended: true` says nobody attends the input, as `prompt` does per prompt: the turn it opens offers no tool that
   * waits on a person, and a decision nobody answers there is refused back to the model unless the preset parks it.
   */
  followUp(
    input: ContentBlock[] | string,
    opts: { commandId?: string; references?: readonly ReferenceSelection[]; unattended?: boolean } = {},
  ): Promise<number> {
    return submitInput(this.client, this.id, 'followUp', input, opts)
  }

  /** Stop the current turn and run this existing inbox item first, without re-enqueuing its content. */
  sendNow(itemId: string, opts: { commandId?: string } = {}): Promise<number> {
    return submitCommand(this.client, this.id, 'sendNow', { sessionId: this.id, itemId }, opts.commandId)
  }

  /** Remove an existing pending input without stopping the current turn or starting another one. */
  removeQueued(itemId: string, opts: { commandId?: string } = {}): Promise<number> {
    return submitCommand(this.client, this.id, 'removeQueued', { sessionId: this.id, itemId }, opts.commandId)
  }

  compact(instructions?: string, opts: { commandId?: string } = {}): Promise<number> {
    return submitCommand(
      this.client,
      this.id,
      'compact',
      { sessionId: this.id, ...(instructions ? { instructions } : {}) },
      opts.commandId,
    )
  }

  compactDetailed(instructions?: string, opts: { commandId?: string } = {}): Promise<CompactOutcome> {
    return submitCompactAware(
      this.client,
      this.id,
      'compact',
      { sessionId: this.id, ...(instructions ? { instructions } : {}) },
      opts.commandId,
    ).then(({ compact }) => compact)
  }

  /** Durable cancellation ends the turn and returns pending steers on the ledger. */
  async cancel(): Promise<void> {
    if (scoped.hasPromptReceipt(this)) return scoped.cancelScopedPrompt(this)
    await this.control('cancel')
  }

  private detachForOverflow(): void {
    if (this.stream.overflowed) return
    this.stream.overflowed = true
    this.stream.loseAttachment()
    void this.client.call('_agnes/v1/session.detach', { sessionId: this.id }).catch(() => undefined)
  }

  private reattachAfterDrain(): void {
    if (!this.stream.overflowed || this.closed) return
    this.stream.overflowed = false
    const epoch = this.stream.epoch
    void this.attach({ cursor: this.stream.appliedCursor(), filter: this.filter }).catch(() => {
      if (this.stream.isCurrent(epoch)) this.stream.overflowed = true
    })
  }

  private noteApplied(seq: number): void {
    this.stream.apply(seq)
    this.cursorDirty++
    if (this.cursorDirty >= CURSOR_EVERY) {
      void this.flushCursor().catch(() => undefined)
      return
    }
    this.cursorTimer ??= setTimeout(() => {
      this.cursorTimer = null
      void this.flushCursor().catch(() => undefined)
    }, CURSOR_INTERVAL_MS)
  }

  flushCursor(): Promise<void> {
    if (this.cursorTimer) clearTimeout(this.cursorTimer)
    this.cursorTimer = null
    this.cursorDirty = 0
    if (this.generation < 1) return Promise.resolve()
    return this.client.journal.setCursor(this.id, this.stream.appliedCursor())
  }

  // The client waits for the final cursor write before finishing close().
  onClosed(): Promise<void> {
    if (this.closed) return Promise.resolve()
    this.stream.close()
    this.reads.invalidate()
    this.permission.close()
    for (const end of this.enders) end()
    const waiters = [...this.quiescenceWaiters]
    this.quiescenceWaiters.clear()
    for (const reject of waiters) reject(new TransportClosed({ reason: 'closed' }))
    return this.flushCursor().catch(() => undefined)
  }

  /**
   * Each ledger row as it arrives, those an attach replays included. Unlike `events()` it keeps nothing
   * for a slow reader, so it can watch a replay of any length.
   */
  onEvent(fn: (event: LedgerEvent) => void): () => void {
    const listener: SessionNotificationListener = (method, params, meta) => {
      if (method === EVENT_METHOD && meta) fn({ ...(params.event as EventEnvelope), _meta: meta })
    }
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Streamed model text for this session, as it arrives. It is not a ledger row: it has no seq, may
   * be lost or repeated, and is replaced by the committed answer; merge it with `PreviewMerger`.
   * Delivered only while this session is attached with `preview: true`.
   */
  onPreview(fn: (p: SessionPreviewParams) => void): () => void {
    const listener: SessionNotificationListener = (method, params) => {
      if (method !== PREVIEW_METHOD) return
      if (!validateMethod(PREVIEW_METHOD, 'params', params).ok) return
      fn(params as SessionPreviewParams)
    }
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  events({
    cursor,
    ...requestedFilter
  }: {
    types?: string[]
    lanes?: string[]
    preview?: boolean
    cursor?: Cursor
  } = {}): AsyncIterable<LedgerEvent> {
    const session = this
    const stream = this.stream
    const limit = this.client.bufferLimit
    const drainMark = Math.floor(limit / 2)
    return {
      [Symbol.asyncIterator]() {
        const epoch = stream.epoch
        const queue: LedgerEvent[] = []
        const waiters: Array<() => void> = []
        let done = false
        const wakeAll = () => {
          for (const wake of waiters.splice(0)) wake()
        }
        let ended = false
        const listener: SessionNotificationListener = (method, params, meta) => {
          if (method !== EVENT_METHOD || !meta) return
          queue.push({ ...(params.event as EventEnvelope), _meta: meta })
          if (queue.length > limit) session.detachForOverflow()
          wakeAll()
        }
        // End delivery but let an iterator drain the rows it already has.
        const end = () => {
          ended = true
          session.listeners.delete(listener)
          session.enders.delete(end)
          wakeAll()
        }
        session.listeners.add(listener)
        session.enders.add(end)
        if (stream.closed) end()
        const ensure = stream.ensureAttached({ ...requestedFilter, acpUpdates: false }, cursor)
        const stopInitialReads = stream.initialAttachmentConsumer(ensure)
        void ensure.catch(end)
        const finish = async (): Promise<IteratorResult<LedgerEvent>> => {
          done = true
          stopInitialReads?.()
          end()
          if (stream.epoch === epoch || stream.closed) await session.flushCursor().catch(() => undefined)
          return { value: undefined as never, done: true }
        }
        return {
          async next(): Promise<IteratorResult<LedgerEvent>> {
            await ensure
            while (!done) {
              const event = queue.shift()
              if (event) {
                session.noteApplied(event.seq)
                if (queue.length <= drainMark) session.reattachAfterDrain()
                return { value: event, done: false }
              }
              if (ended) break
              await new Promise<void>((resolve) => {
                waiters.push(resolve)
              })
            }
            return { value: undefined as never, done: true }
          },
          return: finish,
          async throw(error: unknown): Promise<IteratorResult<LedgerEvent>> {
            await finish()
            throw error
          },
        }
      },
    }
  }
}
