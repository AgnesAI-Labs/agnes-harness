import { randomUUID } from 'node:crypto'
import type { PreviewSnapshotEntry } from '@agnes/daemon-foundation/registry'
import type { WorkspaceBindingEnvelope } from '@agnes/daemon-foundation/storage/workspaces'
import { FEEDBACK_PROVIDER_ID, type HostSession } from '@agnes/host'
import {
  type Actor,
  type EventEnvelope,
  rpcError,
  type SessionToolFilter,
  VOICE_LINK_TIMEOUT_MS,
} from '@agnes/protocol'
import type {
  DeliverablesRead,
  DeliverablesReadResult,
  NavigationCardsRead,
  NavigationCardsReadResult,
  ToolDetailRead,
  ToolDetailReadResult,
} from '@agnes/worker-runtime'
import {
  type HistoryCutAccess,
  type HistoryCutOptions,
  historyCutParams,
  historyCutReaderUnavailable,
} from './worker-history-read.js'
import type { WorkerSessionChannel } from './worker-link.js'
import type { UIOpeningOptions } from './worker-ui-opening-read.js'
import type { UIPatchReadCommand } from './worker-ui-patch-read.js'
import type { WorkspaceListBatchAccess, WorkspaceListBatchInput } from './worker-workspace-list-batch.js'
import {
  type SessionReadCancellationMethod,
  type SessionReadCancellationOptions,
  type WorkspaceChangeSummaryInput,
  type WorkspaceChangesInput,
  type WorkspaceReadCondition,
  workspaceChangeSummaryMethod,
  workspaceListBatchMethod,
  workspaceReadCancellationMethod,
  workspaceReadCancellationUnavailable,
  workspaceReadIfChangedMethod,
} from './workspace-read-cancellation.js'

/**
 * The event types whose register a daemon reader takes from `latest()`: `budget.state` is read by
 * `session.budget`. `op.state` is read too, but no ledger row carries it (the log materializes it
 * itself), so no frame ever filled it and there is nothing to prime.
 */
export const REGISTER_CACHE_EVENT_TYPES: readonly string[] = ['budget.state']

/** How long a viewer's live previews may wait on a worker's snapshot. */
export const PREVIEW_SNAPSHOT_TIMEOUT_MS = 2_000
const REFERENCE_ABORT_TIMEOUT_MS = 10_000

/**
 * A core `Session`-shaped subset a worker-backed session exposes to daemon's in-process RPC
 * handlers: every method is one round trip over `WorkerLink.command()`. This side holds no ledger
 * of its own - the worker holds the real `HostSession` and its storage-backed ledger - so `latest()`
 * only ever answers with what `observeRegister()` has folded from event frames actually observed on
 * the wire; a register nobody has emitted yet since this session opened reads as `undefined` here
 * even if the worker's own ledger has an older value for it.
 */
export class RemoteSession {
  lastSeq = 0
  private runSeq = 0
  private activeRuns = 0
  /** A manual compaction persists a turn before its following `run()` command starts. */
  private manualTurnReserved = false
  /** External admission may enqueue a prompt before it can call `run()`. */
  private activityLeases = 0
  private queuedInputReservation = 0
  private readonly latestCache = new Map<string, unknown>()
  private historyBinding?: { channel: symbol; session: symbol }
  private historyCancellation?: { channel: symbol; session: symbol }
  private readonly patchBinding = Symbol()

  constructor(
    readonly key: string,
    readonly writerRunId: string,
    readonly generation: number,
    private readonly link: WorkerSessionChannel,
    readonly cwd: string,
    private readonly onTurnBoundary?: () => void,
  ) {}

  get running(): boolean {
    return (
      this.activeRuns > 0 ||
      this.manualTurnReserved ||
      this.queuedInputReservation > 0 ||
      this.activityLeases > 0
    )
  }

  /**
   * Hold a worker generation across a caller's enqueue → run gap. This is deliberately separate
   * from ACP's client-visible `inflight` marker: scheduled work has no prompt id or cancel route.
   */
  beginActivity(): () => void {
    this.activityLeases++
    let released = false
    return () => {
      if (released) return
      released = true
      this.activityLeases--
      this.onTurnBoundary?.()
    }
  }

  observe(e: EventEnvelope): void {
    if (e.seq > this.lastSeq) this.lastSeq = e.seq
  }

  /**
   * Fills the register cache from the ledger rather than from frames: a session that opens is not
   * replayed its history, so the newest row of each type that feeds a cached register is read once.
   */
  async primeRegisters(head: number): Promise<void> {
    if (head < 1) return
    for (const type of REGISTER_CACHE_EVENT_TYPES) {
      const rows = await this.scan({ toSeq: head, type, order: 'desc', limit: 1 })
      const newest = rows[0]
      if (newest) this.observeRegister(newest)
    }
  }

  observeRegister(e: EventEnvelope): void {
    if (!e.register) return
    const dataKey = (e.data as { key?: string } | null)?.key ?? ''
    this.latestCache.set(`${e.register}/${dataKey}`, e.data)
  }

  readonly intelligentUi = {
    actionFromCredential: async (
      input: import('@agnes/protocol').UiActionParams,
      credential: unknown,
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted()
      const result = await this.link.command('ui.action', { input, credential })
      signal.throwIfAborted()
      return result as import('@agnes/protocol').UiActionReceipt
    },
    read: async (input: import('@agnes/protocol').UiReadParams, signal: AbortSignal) => {
      signal.throwIfAborted()
      const result = await this.link.command('ui.read', { input })
      signal.throwIfAborted()
      return result as import('@agnes/protocol').UiReadResult
    },
    refresh: async (input: import('@agnes/protocol').UiRefreshParams, signal: AbortSignal) => {
      signal.throwIfAborted()
      const result = await this.link.command('ui.refresh', { input })
      signal.throwIfAborted()
      return result as import('@agnes/protocol').UiSurfaceRecord
    },
  }

  async draftFeedback(
    feedback: import('@agnes/protocol/gen/app-server').FeedbackItem,
    evidence: readonly EventEnvelope[],
    signal: AbortSignal,
  ): Promise<readonly { path: string; content: string }[]> {
    signal.throwIfAborted()
    const runId = `feedback:${randomUUID()}`
    const release = this.beginActivity()
    const abort = () => {
      void this.link.command('abort', { runId }).catch(() => undefined)
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const files = await this.link.command(
        'feedback.draft',
        { feedback, evidence, runId, providerId: FEEDBACK_PROVIDER_ID },
        { timeoutMs: 35_000 },
      )
      signal.throwIfAborted()
      return files as readonly { path: string; content: string }[]
    } finally {
      signal.removeEventListener('abort', abort)
      abort()
      release()
    }
  }

  /** `session.btw` on the worker that holds the real session; the daemon's abort reaches it by run id. */
  sideQuestion(question: string, signal: AbortSignal): Promise<import('@agnes/protocol').SessionBtwResult> {
    return this.askSideQuestion('btw', question, signal)
  }

  /** Answers only the verified public question, outside this session's transcript and tools. */
  async answerChannelGroup(
    question: string,
    signal: AbortSignal,
  ): Promise<import('@agnes/protocol').SessionBtwResult> {
    const answer = await this.askSideQuestion('channels.group.answer', question, signal)
    signal.throwIfAborted()
    return answer
  }

  private async askSideQuestion(
    method: 'btw' | 'channels.group.answer',
    question: string,
    signal: AbortSignal,
  ): Promise<import('@agnes/protocol').SessionBtwResult> {
    signal.throwIfAborted()
    const runId = `${method === 'btw' ? 'btw' : 'channel-group'}:${randomUUID()}`
    const release = this.beginActivity()
    const abort = () => {
      void this.link.command('abort', { runId }).catch(() => undefined)
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      return (await this.link.command(
        method,
        { question, runId },
        { timeoutMs: 65_000 },
      )) as import('@agnes/protocol').SessionBtwResult
    } finally {
      signal.removeEventListener('abort', abort)
      release()
    }
  }

  /** `session.refine` on the worker that holds the real session: it only queues, so it returns at once. */
  async refine(
    focus: string | undefined,
    saveTo?: 'workspace' | 'user',
    allowUnpriced?: true,
  ): Promise<import('@agnes/protocol').SessionRefineResult> {
    return (await this.link.command('refine', {
      ...(focus === undefined ? {} : { focus }),
      ...(saveTo === undefined ? {} : { saveTo }),
      ...(allowUnpriced === true ? { allowUnpriced } : {}),
    })) as import('@agnes/protocol').SessionRefineResult
  }

  /** `session.refine.save` on the worker that holds the real session: one entry, no model call. */
  async refineSave(
    kind: import('@agnes/protocol').SessionRefineSaveParams['kind'],
    id: string,
    target?: 'user',
  ): Promise<import('@agnes/protocol').SessionRefineSaveResult> {
    return (await this.link.command('refineSave', {
      kind,
      id,
      ...(target === undefined ? {} : { target }),
    })) as import('@agnes/protocol').SessionRefineSaveResult
  }

  /** `session.refine.rollback` on the worker that holds the real session. */
  async refineRollback(appliedSeq: number): Promise<import('@agnes/protocol').SessionRefineRollbackResult> {
    return (await this.link.command('refineRollback', {
      appliedSeq,
    })) as import('@agnes/protocol').SessionRefineRollbackResult
  }

  /** One voice call on the worker that holds the real session; the daemon's abort reaches it by run id. */
  async voice(
    method: 'voice.transcribe' | 'voice.speak',
    input: Readonly<Record<string, unknown>> & { route: string },
    signal: AbortSignal,
  ): Promise<unknown> {
    signal.throwIfAborted()
    const runId = `voice:${randomUUID()}`
    const release = this.beginActivity()
    const abort = () => {
      void this.link.command('abort', { runId }).catch(() => undefined)
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await this.link.command(method, { ...input, runId }, { timeoutMs: VOICE_LINK_TIMEOUT_MS })
    } finally {
      signal.removeEventListener('abort', abort)
      release()
    }
  }

  workspaceChanges(
    input: WorkspaceChangesInput,
    cancellation?: SessionReadCancellationOptions,
  ): Promise<unknown> {
    return cancellation === undefined
      ? this.link.command('workspaceChanges', input)
      : this.link.readWorkspace('session.workspace.changes', input, cancellation)
  }

  readonly workspaceChangeSummaryAccess = (binding: symbol) =>
    this.link.workspaceProjectionAccess(binding, workspaceChangeSummaryMethod)

  workspaceChangeSummary(input: WorkspaceChangeSummaryInput, access: SessionReadCancellationOptions) {
    return this.link.readWorkspace(workspaceChangeSummaryMethod, input, access)
  }

  readonly workspaceListBatchAccess = (binding: symbol) =>
    this.link.workspaceProjectionAccess(binding, workspaceListBatchMethod)

  workspaceListBatch(input: WorkspaceListBatchInput, access: WorkspaceListBatchAccess) {
    return this.link.readWorkspaceListBatch(input, access)
  }

  undoPreview(input: { turn?: number }): Promise<unknown> {
    return this.link.command('undoPreview', input)
  }

  undo(input: { turn: number; commandId: string; admissionId: string; actor: Actor }): Promise<unknown> {
    return this.link.command('undo', input)
  }

  get referenceFoldersBinding(): symbol | undefined {
    return this.link.referenceFoldersBinding
  }

  async references(operation: 'search' | 'resolve', input: unknown, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted()
    const combined =
      operation === 'search' &&
      typeof input === 'object' &&
      input !== null &&
      'includeFolders' in input &&
      input.includeFolders === true
    if (combined && this.referenceFoldersBinding === undefined)
      throw rpcError('SEMANTIC_REJECTED', { code: 'SESSION_REFERENCE_FOLDERS_UNAVAILABLE' })
    const runId = signal ? `reference:${randomUUID()}` : undefined
    const abort = () => {
      if (runId)
        void this.link
          .command('abort', { runId }, combined ? { timeoutMs: REFERENCE_ABORT_TIMEOUT_MS } : undefined)
          .catch(() => undefined)
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      return await this.link.command(
        'references',
        { operation, input, ...(runId ? { runId } : {}) },
        combined && signal ? { signal } : undefined,
      )
    } finally {
      signal?.removeEventListener('abort', abort)
      if (!combined) abort()
    }
  }

  get sessionReadCancellationBinding(): symbol | undefined {
    return this.link.sessionReadCancellationBinding
  }

  get sessionReadCancellationMethods(): readonly SessionReadCancellationMethod[] | undefined {
    return this.link.sessionReadCancellationMethods
  }

  readonly workspaceReadIfChangedAccess = (binding: symbol) =>
    this.link.workspaceProjectionAccess(binding, workspaceReadIfChangedMethod)

  workspaceReadIfChanged(condition: WorkspaceReadCondition, access: SessionReadCancellationOptions) {
    return this.link.readWorkspace(workspaceReadIfChangedMethod, condition, access)
  }

  workspaceFiles(
    operation: 'list' | 'read',
    path: string,
    browse = false,
    cancellation?: SessionReadCancellationOptions,
  ): Promise<unknown> {
    if (cancellation !== undefined) {
      const method = workspaceReadCancellationMethod(operation, browse)
      if (method === undefined) return Promise.reject(workspaceReadCancellationUnavailable())
      return this.link.readWorkspace(method, path, cancellation)
    }
    return this.link.command('workspaceFiles', { operation, path, browse })
  }

  readonly controls = {
    state: (afterSeq?: number) =>
      this.link.command('controlState', afterSeq === undefined ? {} : { afterSeq }) as Promise<
        import('@agnes/protocol/gen/agnes-v1').SessionControlStateResult
      >,
    apply: (
      action: 'pause' | 'resume' | 'cancel' | 'interrupt' | 'promote' | 'child-stop' | 'child-continue',
      actor: Actor,
      admissionId: string,
      itemId?: string,
      child?: { id: string; text?: string },
    ) => {
      const release = this.beginActivity()
      return (
        this.link.command('control', {
          action,
          actor,
          admissionId,
          ...(itemId ? { itemId } : {}),
          ...(child ? { childId: child.id, ...(child.text !== undefined ? { text: child.text } : {}) } : {}),
        }) as Promise<number>
      )
        .then((seq) => {
          if (action === 'resume' || action === 'interrupt') this.queuedInputReservation = this.runSeq + 1
          return seq
        })
        .finally(release)
    },
    edit: (
      itemId: string,
      content: import('@agnes/protocol').ContentBlock[],
      actor: Actor,
      admissionId: string,
    ) => this.link.command('editQueuedInput', { itemId, content, actor, admissionId }) as Promise<number>,
  }

  fileUpload(input: import('@agnes/protocol').FileUploadRequest): Promise<unknown> {
    return this.link.command('fileUpload', input)
  }

  deliverSystemInput(
    params: Record<string, unknown> & {
      navigationCard?: { packageId: string; card: import('@agnes/protocol').NavigationCardPayload }
    },
  ): Promise<number> {
    return this.link.command('deliverSystemInput', params) as Promise<number>
  }

  async inspectHandoffInput(): Promise<{ seq: number; commandId?: string; pending: boolean } | null> {
    return (await this.link.command('inspectHandoffInput', {})) as {
      seq: number
      commandId?: string
      pending: boolean
    } | null
  }

  /** Whether the session's live policy holds outward calls for a person (see `outwardCheckpointEnforced`). */
  async outwardCheckpoint(): Promise<boolean> {
    return (
      ((await this.link.command('outwardCheckpoint', {})) as { enforced?: unknown } | null)?.enforced === true
    )
  }

  enqueue(
    target: 'next-turn' | 'next-step',
    msg: unknown,
    options?: { dedupeByCommandId?: boolean },
  ): Promise<number> {
    return this.link.command('enqueue', {
      target,
      msg,
      ...(options?.dedupeByCommandId ? { dedupeByCommandId: true } : {}),
    }) as Promise<number>
  }

  removeQueuedInput(itemId: string, actor: Actor, admissionId: string): Promise<number> {
    return this.link.command('removeQueuedInput', { itemId, actor, admissionId }) as Promise<number>
  }

  async sendQueuedNow(itemId: string, actor: Actor, admissionId: string): Promise<number> {
    const release = this.beginActivity()
    try {
      const seq = (await this.link.command('sendQueuedNow', { itemId, actor, admissionId })) as number
      this.queuedInputReservation = this.runSeq + 1
      return seq
    } finally {
      release()
    }
  }

  async run(o: {
    until: 'turn-end' | 'idle'
    signal: AbortSignal
  }): Promise<{ reason: string; lastSeq: number; error?: unknown }> {
    const runNumber = ++this.runSeq
    const runId = `${this.key}#${runNumber}`
    const onAbort = (): void => void this.link.command('abort', { runId }).catch(() => undefined)
    // A registry caller may still hold this proxy after its entry was removed on socket close.
    // Never create a fresh durable turn lease for a worker generation already known dead.
    if (!this.link.alive) throw new Error('worker link closed')
    // Mark busy before the first await. Scheduler jobs do not have ACP's `entry.inflight` guard,
    // and a resource snapshot can publish while their durable lease is being acquired.
    this.activeRuns++
    o.signal.addEventListener('abort', onAbort, { once: true })
    let completed = false
    try {
      const running = this.link.command('run', { runId, until: o.until })
      // A cancel that landed while the prompt was still being enqueued fired before the listener
      // above existed, and an abort event is never replayed. Deliver it now, behind the run frame
      // it refers to, or the turn would never hear it and a second cancel could not help either.
      if (o.signal.aborted) onAbort()
      const result = (await running) as {
        reason: string
        lastSeq: number
        error?: unknown
      }
      if (result.lastSeq > this.lastSeq) this.lastSeq = result.lastSeq
      completed = true
      return result
    } catch (error) {
      // The terminal ledger commit can succeed while its RPC reply is lost. If this worker is
      // still queryable and op.state is already tombstoned, converge the lease now. A dead link
      // retains it for startup recovery, where session.resume() makes the same decision.
      try {
        if ((await this.link.command('latest', { register: 'op.state', key: 'main' })) == null)
          completed = true
      } catch {
        // A lost reply leaves the lease for startup recovery.
      }
      throw error
    } finally {
      o.signal.removeEventListener('abort', onAbort)
      this.activeRuns--
      if (completed) this.manualTurnReserved = false
      if (completed && runNumber >= this.queuedInputReservation) this.queuedInputReservation = 0
      this.onTurnBoundary?.()
    }
  }

  async status(): Promise<{
    lastSeq: number
    preset: string | null
    permission?: string
    parent?: { key: string; boundarySeq: number }
  }> {
    const state = (await this.link.command('ping', {})) as {
      lastSeq?: number
      preset?: string | null
      permission?: unknown
      parent?: { key?: unknown; boundarySeq?: unknown }
    }
    if (typeof state.lastSeq === 'number' && state.lastSeq > this.lastSeq) this.lastSeq = state.lastSeq
    const parent =
      typeof state.parent?.key === 'string' && typeof state.parent.boundarySeq === 'number'
        ? { key: state.parent.key, boundarySeq: state.parent.boundarySeq }
        : undefined
    return {
      lastSeq: this.lastSeq,
      preset: typeof state.preset === 'string' ? state.preset : null,
      ...(typeof state.permission === 'string' ? { permission: state.permission } : {}),
      ...(parent ? { parent } : {}),
    }
  }

  async currentPreset(): Promise<string | null> {
    return (await this.status()).preset
  }

  async systemPromptPreview(): Promise<import('@agnes/protocol').SystemPromptSnapshot> {
    return (await this.link.command(
      'systemPrompt.preview',
      {},
    )) as import('@agnes/protocol').SystemPromptSnapshot
  }

  verifyHistory(
    options: {
      signal?: AbortSignal
      onProgress?: (progress: { verifiedSeq: number; lastSeq: number }) => void
    } = {},
  ): Promise<number> {
    return this.link.command(
      'verifyHistory',
      {},
      {
        ...(options.signal ? { historySignal: options.signal } : {}),
        ...(options.onProgress ? { onHistoryProgress: options.onProgress } : {}),
      },
    ) as Promise<number>
  }

  integrityStatus(): Promise<import('@agnes/protocol').SessionIntegrityStatus> {
    return this.link.command('integrityStatus', {}) as Promise<
      import('@agnes/protocol').SessionIntegrityStatus
    >
  }

  async auditHistory(signal?: AbortSignal): Promise<import('@agnes/protocol').SessionIntegrityStatus> {
    signal?.throwIfAborted()
    const work = this.link.command('auditHistory', {}, { timeoutMs: 600_000 })
    let abort: (() => void) | undefined
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(signal?.reason ?? new Error('audit wait cancelled'))
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
    })
    try {
      return (await Promise.race([work, stopped])) as import('@agnes/protocol').SessionIntegrityStatus
    } finally {
      if (abort) signal?.removeEventListener('abort', abort)
    }
  }

  async requireVerifiedHistory(): Promise<void> {
    await this.link.command('requireVerifiedHistory', {}, { timeoutMs: 600_000 })
  }

  async scan(q: unknown): Promise<EventEnvelope[]> {
    const query = q as Record<string, unknown>
    try {
      return (await this.link.command('scan', query)) as EventEnvelope[]
    } catch (error) {
      if ((error as { data?: { code?: string } } | null)?.data?.code !== 'SCAN_PAGE_TOO_LARGE') throw error
      const { fromSeq, toSeq } = query
      if (
        typeof fromSeq !== 'number' ||
        typeof toSeq !== 'number' ||
        !Number.isSafeInteger(fromSeq) ||
        !Number.isSafeInteger(toSeq) ||
        fromSeq >= toSeq
      )
        throw error
      // Keep the caller's complete page and order; only the private worker reads are split.
      const mid = fromSeq + Math.floor((toSeq - fromSeq) / 2)
      const ranges = [
        { fromSeq, toSeq: mid },
        { fromSeq: mid + 1, toSeq },
      ]
      if (query.order === 'desc') ranges.reverse()
      const firstQuery = { ...query, ...ranges[0] }
      const first = await this.scan(firstQuery)
      const limit = typeof query.limit === 'number' ? query.limit : Infinity
      if (first.length >= limit) return first.slice(0, limit)
      const restQuery = {
        ...query,
        ...ranges[1],
        ...(Number.isFinite(limit) ? { limit: limit - first.length } : {}),
      }
      const rest = await this.scan(restQuery)
      return [...first, ...rest]
    }
  }

  approvalGrants(): Promise<import('@agnes/protocol').ApprovalGrantSessionResult> {
    return this.link.command('approvalGrants', {}) as Promise<
      import('@agnes/protocol').ApprovalGrantSessionResult
    >
  }
  revokeApprovalGrant(
    grantId: string,
    revokedAt: string,
  ): Promise<import('@agnes/protocol').SessionApprovalGrant | null> {
    return this.link.command('revokeApprovalGrant', { grantId, revokedAt }) as Promise<
      import('@agnes/protocol').SessionApprovalGrant | null
    >
  }
  toolCatalog(): Promise<import('@agnes/protocol').SessionToolsResult> {
    return this.link.command('toolCatalog', {}) as Promise<import('@agnes/protocol').SessionToolsResult>
  }
  readToolDetailPage(input: ToolDetailRead): Promise<ToolDetailReadResult> {
    return this.link.command('readToolDetail', input) as Promise<ToolDetailReadResult>
  }
  readDeliverablesPage(input: DeliverablesRead): Promise<DeliverablesReadResult> {
    return this.link.command('readDeliverables', input) as Promise<DeliverablesReadResult>
  }
  readNavigationCardsPage(input: NavigationCardsRead): Promise<NavigationCardsReadResult> {
    return this.link.command('readNavigationCardsPage', input) as Promise<NavigationCardsReadResult>
  }

  /**
   * A hibernated worker session answers with nothing rather than waking. Bounded, because a viewer
   * holds its live previews until the snapshot answers; a failure releases them without it.
   */
  async previewSnapshot(): Promise<PreviewSnapshotEntry[]> {
    const got = await this.link.command('previewSnapshot', {}, { timeoutMs: PREVIEW_SNAPSHOT_TIMEOUT_MS })
    return Array.isArray(got) ? (got as PreviewSnapshotEntry[]) : []
  }

  latest(register: string, key?: string): unknown {
    return this.latestCache.get(`${register}/${key ?? ''}`)
  }

  get uiPatchCancellationBinding(): symbol | undefined {
    return this.link.uiPatchCancellationBinding === undefined ? undefined : this.patchBinding
  }

  projectUI(
    upto?: number,
    o: { surface?: string } = {},
    access?: SessionReadCancellationOptions,
  ): Promise<unknown> {
    if (access === undefined) return this.link.command('projectUI', { upto, ...o })
    return this.readUIPatch(
      { method: 'projectUI', params: { upto, surface: o.surface }, patchFallback: true },
      access,
    )
  }

  projectUIPatch(
    after: number,
    upto?: number,
    o: { surface?: string } = {},
    access?: SessionReadCancellationOptions,
  ): Promise<unknown> {
    const params = { after, upto, surface: o.surface }
    if (access === undefined) return this.link.command('projectUIPatch', params)
    return this.readUIPatch({ method: 'projectUIPatch', params }, access)
  }

  private readUIPatch(command: UIPatchReadCommand, access: SessionReadCancellationOptions): Promise<unknown> {
    const binding = this.link.uiPatchCancellationBinding
    if (binding === undefined || access?.binding !== this.patchBinding)
      return Promise.reject(workspaceReadCancellationUnavailable())
    return this.link.readUIPatch(command, { binding, signal: access.signal })
  }

  projectUIOpening(opts: UIOpeningOptions = {}, access?: SessionReadCancellationOptions): Promise<unknown> {
    return this.link.projectUIOpening(opts, access)
  }

  /** A registry session has its own binding even when the pool reuses a channel. */
  get historyCutReaderBinding(): symbol | undefined {
    const channel = this.link.historyCutReaderBinding
    if (channel === undefined) return undefined
    if (this.historyBinding?.channel !== channel) this.historyBinding = { channel, session: Symbol() }
    return this.historyBinding.session
  }

  get historyReadCancellationBinding(): symbol | undefined {
    const channel = this.link.historyReadCancellationBinding
    if (channel === undefined) return undefined
    if (this.historyCancellation?.channel !== channel)
      this.historyCancellation = { channel, session: Symbol() }
    return this.historyCancellation.session
  }

  projectUIHistory(
    cut: number,
    beforeIndex: number,
    opts: HistoryCutOptions = {},
    access?: HistoryCutAccess,
  ): Promise<unknown> {
    const params = historyCutParams(cut, beforeIndex, opts)
    if (access === undefined) return this.link.command('projectUIHistory', params)
    if (!access || typeof access !== 'object') return Promise.reject(historyCutReaderUnavailable())
    const { signal, reader, binding, cancelBinding } = access
    let channelCancellation: symbol | undefined
    if (cancelBinding !== undefined) {
      if (cancelBinding !== this.historyReadCancellationBinding)
        return Promise.reject(workspaceReadCancellationUnavailable())
      channelCancellation = this.historyCancellation?.channel
    }
    if ('reader' in access || 'binding' in access) {
      if (
        reader === undefined ||
        binding === undefined ||
        binding !== this.historyCutReaderBinding ||
        !this.historyBinding
      )
        return Promise.reject(historyCutReaderUnavailable())
      return this.link.readHistory(params, {
        reader,
        binding: this.historyBinding.channel,
        signal,
        ...(channelCancellation === undefined ? {} : { cancelBinding: channelCancellation }),
      })
    }
    if (channelCancellation === undefined) return Promise.reject(workspaceReadCancellationUnavailable())
    return this.link.readHistory(params, { signal, cancelBinding: channelCancellation })
  }

  append(tx: unknown[]): Promise<{ seqs: number[] }> {
    return this.link.command('append', { tx }) as Promise<{ seqs: number[] }>
  }

  async setPreset(preset: string): Promise<number> {
    const result = (await this.link.command('setPreset', { preset })) as { effectiveFromSeq: number }
    this.lastSeq = Math.max(this.lastSeq, result.effectiveFromSeq)
    return result.effectiveFromSeq
  }

  /** The worker holds the session and its ledger; a refused request comes back as the public rejection. */
  async setToolFilter(filter: unknown): Promise<{ seq: number; filter: SessionToolFilter }> {
    const result = (await this.link.command('setToolFilter', { filter })) as {
      effectiveFromSeq: number
      filter: SessionToolFilter
    }
    this.lastSeq = Math.max(this.lastSeq, result.effectiveFromSeq)
    return { seq: result.effectiveFromSeq, filter: result.filter }
  }

  async setModel(sel: Parameters<HostSession['setModel']>[0]): Promise<number> {
    // Older workers accept setModel but ignore its condition.
    const method = sel.ifModelSwitch === undefined ? 'setModel' : 'setModelIfCurrent'
    const result = (await this.link.command(method, { sel })) as { effectiveFromSeq: number }
    this.lastSeq = Math.max(this.lastSeq, result.effectiveFromSeq)
    return result.effectiveFromSeq
  }

  async setYolo(enabled: boolean, actor: Actor): Promise<number> {
    const result = (await this.link.command('setYolo', { enabled, actor })) as { effectiveFromSeq: number }
    this.lastSeq = Math.max(this.lastSeq, result.effectiveFromSeq)
    return result.effectiveFromSeq
  }

  async requestCompaction(input: {
    actor: Actor
    admissionId: string
    instructions?: string
  }): Promise<number> {
    // manualCompact persists turn/start + op.state before run() is entered. Bind the revision first,
    // otherwise a worker loss after the marker reply can leave a resumable turn with no old-runtime
    // lease while activation publishes and releases that runtime.
    if (!this.link.alive) throw new Error('worker link closed')
    this.manualTurnReserved = true
    try {
      return (await this.link.command('manualCompact', input)) as number
    } catch (error) {
      let released = false
      try {
        if ((await this.link.command('latest', { register: 'op.state', key: 'main' })) == null) {
          released = true
        }
      } catch {
        // A lost reply leaves the lease for startup recovery.
      }
      if (released) {
        this.manualTurnReserved = false
        this.onTurnBoundary?.()
      }
      throw error
    }
  }

  decideApproval(p: unknown): Promise<import('@agnes/protocol').DecisionCommandReceipt> {
    return this.link.command('decideApproval', p as Record<string, unknown>) as Promise<
      import('@agnes/protocol').DecisionCommandReceipt
    >
  }

  listDecisions(): Promise<import('@agnes/protocol').DecisionSnapshot[]> {
    return this.link.command('listDecisions', {}) as Promise<import('@agnes/protocol').DecisionSnapshot[]>
  }

  /** Identity resolution belongs to the worker's assembled Host, not the kernel-less supervisor. */
  resolveActor(credential: unknown, surface: 'session' | 'approval'): Promise<Actor> {
    return this.link.command('resolveActor', { credential, surface }) as Promise<Actor>
  }

  fork(
    at: number,
    childKey: string,
    credential: unknown,
    binding: WorkspaceBindingEnvelope,
  ): Promise<unknown> {
    return this.link.command('fork', { at, childKey, credential, binding })
  }

  resume(): Promise<unknown> {
    return this.link.command('resume', {})
  }

  async close(): Promise<void> {
    if (this.link.permissionScoped) await this.link.closeSession()
    else await this.link.closeSession().catch(() => undefined)
  }
}
