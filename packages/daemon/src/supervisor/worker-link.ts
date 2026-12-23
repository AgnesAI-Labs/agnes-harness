import { addAbortListener } from 'node:events'
import type { Duplex } from 'node:stream'
import type { PreviewUpdate } from '@agnes/daemon-foundation/registry'
import type {
  DaemonNotice,
  EventEnvelope,
  LoopSelection,
  McpStatus,
  RuntimeTargetArtifact,
} from '@agnes/protocol'
import { rpcError } from '@agnes/protocol'
import type {
  RequestFrame,
  SessionCommandFrame,
  SessionMethod,
  SessionOpenResult,
  WorkerHello,
  WorkerMethod,
  WorkerToSupervisor,
  WorkspaceBindingFrame,
} from './frames.js'
import { parseWorkerHello } from './frames.js'
import { encodeFrame, JsonlDecoder } from './framing.js'
import { managedSessionReplyError } from './managed-session-error.js'
import { packageManageReplyError } from './package-manage-error.js'
import { PermissionFence } from './permission-fence.js'
import { PermissionRequestFailure } from './permission-requests.js'
import { skillInstallReplyError } from './skill-install-error.js'
import {
  type HistoryCutAccess,
  type HistoryCutParams,
  historyCutCommand,
  historyCutReaderUnavailable,
  WorkerHistoryReaders,
} from './worker-history-read.js'
import { isMediaRelease } from './worker-media-permits.js'
import {
  type SessionReadCancellationMethod,
  type WorkspaceReadRequest,
  workspaceReadCancellationOffer,
  workspaceReadCancellationUnavailable,
  workspaceReadModes,
} from './workspace-read-cancellation.js'

/** What a session open asks the worker for: the params of its `session.open` frame. */
export type SessionOpenParams = Readonly<{
  binding: WorkspaceBindingFrame
  preset?: string
  permission?: string
  resumePermission?: string
  agent?: string
  agentDigest?: string
  bundles?: readonly string[]
  systemPromptAppend?: string
  loop?: LoopSelection
  resume?: boolean
  parent?: { key: string; boundarySeq: number }
  outwardCommandRules?: true
}>

/** Select only wire fields from the pool acquisition, which also carries process-local controls. */
export const sessionOpenFrame = (opts: SessionOpenParams): SessionOpenParams => ({
  binding: opts.binding,
  ...(opts.preset ? { preset: opts.preset } : {}),
  ...(opts.permission ? { permission: opts.permission } : {}),
  ...(opts.resumePermission ? { resumePermission: opts.resumePermission } : {}),
  ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
  ...(opts.agentDigest !== undefined ? { agentDigest: opts.agentDigest } : {}),
  ...(opts.bundles !== undefined ? { bundles: opts.bundles } : {}),
  ...(opts.systemPromptAppend !== undefined ? { systemPromptAppend: opts.systemPromptAppend } : {}),
  ...(opts.loop ? { loop: opts.loop } : {}),
  ...(opts.resume ? { resume: true } : {}),
  ...(opts.parent ? { parent: opts.parent } : {}),
  ...(opts.outwardCommandRules ? { outwardCommandRules: true as const } : {}),
})

export type WorkerCommandOptions = {
  historySignal?: AbortSignal
  signal?: AbortSignal
  timeoutMs?: number
  onHistoryProgress?: (progress: { verifiedSeq: number; lastSeq: number }) => void
}

export type SessionReadCancellationOptions = Readonly<{ signal: AbortSignal; binding: symbol }>
type CancellableWorkspaceRead = [
  ...WorkspaceReadRequest,
  cancellation: SessionReadCancellationOptions,
  timeoutMs?: number,
]

type PendingWorkerRequest = {
  sessionKey?: string
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  onHistoryProgress?: WorkerCommandOptions['onHistoryProgress']
  timer?: ReturnType<typeof setTimeout>
  cancellableRead?: true
  cancelOnSessionEnd?: (error: unknown) => void
  cleanup?: () => void
}

/** Session-scoped view of the shared process connection. */
export class WorkerSessionChannel {
  readonly hello: Promise<SessionOpenResult>
  /** Whether the worker was asked to open the session with outward command rules on. */
  readonly outwardCommandRules: boolean
  readonly permissionScoped: boolean
  private closing: Promise<void> | undefined
  private closed = false
  private opened = false

  constructor(
    readonly sessionKey: string,
    private readonly worker: WorkerLink,
    open: SessionOpenParams,
    private readonly onClosed?: () => void,
    onHistoryProgress?: WorkerCommandOptions['onHistoryProgress'],
    historySignal?: AbortSignal,
    private readonly fenceProcess?: () => Promise<void>,
  ) {
    this.outwardCommandRules = open.outwardCommandRules === true
    this.permissionScoped = !!open.resumePermission
    this.hello = worker.openSession(sessionKey, open, {
      ...(this.permissionScoped ? { timeoutMs: 60_000 } : {}),
      ...(onHistoryProgress ? { onHistoryProgress } : {}),
      ...(historySignal ? { historySignal } : {}),
    })
    void this.hello.then(
      () => {
        this.opened = true
      },
      () => undefined,
    )
  }

  assertReusable(options: Pick<SessionOpenParams, 'resumePermission' | 'outwardCommandRules'>) {
    if (this.permissionScoped || options.resumePermission) throw rpcError('CAPABILITY_DENIED')
    if (options.outwardCommandRules && !this.outwardCommandRules)
      throw rpcError('CAPABILITY_DENIED', { reason: 'OUTWARD_COMMAND_RULES_OFF', sessionId: this.sessionKey })
  }

  get alive(): boolean {
    return !this.closed && this.worker.alive
  }

  get referenceFoldersBinding(): symbol | undefined {
    return this.alive ? this.worker.referenceFoldersBinding : undefined
  }

  get sessionReadCancellationBinding(): symbol | undefined {
    return this.opened && !this.closed
      ? this.worker.sessionReadCancellationBindingFor(this.sessionKey)
      : undefined
  }

  get sessionReadCancellationMethods(): readonly SessionReadCancellationMethod[] | undefined {
    return this.sessionReadCancellationBinding === undefined
      ? undefined
      : this.worker.sessionReadCancellationMethods
  }

  readWorkspace(...read: CancellableWorkspaceRead): Promise<unknown> {
    return this.worker.commandCancellableWorkspaceRead(this, ...read)
  }

  get historyCutReaderBinding(): symbol | undefined {
    return this.opened && !this.closed ? this.worker.historyCutReaderBindingFor(this) : undefined
  }

  readHistory(params: HistoryCutParams, access: HistoryCutAccess): Promise<unknown> {
    return this.worker.commandCancellableHistoryRead(this, params, access)
  }

  command(
    method: SessionMethod,
    params: Record<string, unknown>,
    options: WorkerCommandOptions = {},
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('worker session channel closed'))
    return this.worker.commandForSession(this.sessionKey, method, params, options)
  }

  close(_reason = 'session closed'): void {
    void this.closeSession(_reason).catch(() => undefined)
  }

  tail(fromSeq: number): Promise<void> {
    if (this.closed) return Promise.reject(new Error('worker session channel closed'))
    return this.worker.tailSession(this.sessionKey, fromSeq)
  }

  closeSession(reason = 'session closed'): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    this.closing = this.worker
      .closeSession(this.sessionKey, reason, this.permissionScoped ? { timeoutMs: 5000 } : {})
      .catch(async (error) => {
        if (!this.permissionScoped || !this.fenceProcess) throw error
        await this.fenceProcess()
      })
      .then(
        () => {
          this.onClosed?.()
        },
        (error: unknown) => {
          if (this.permissionScoped) this.closing = undefined
          else this.onClosed?.()
          throw error
        },
      )
    return this.closing
  }

  onExit(handler: () => void): void {
    this.worker.onExit(handler)
  }
}

/** One process-wide connection. Session routing remains explicit on every session frame. */
export class WorkerLink {
  readonly permissionFence = new PermissionFence()
  private readonly requestsLifetime = new AbortController()
  private readonly sessionRequests = new Map<string, AbortController>()
  readonly hello: Promise<WorkerHello>
  private resolveHello: ((hello: WorkerHello) => void) | undefined
  private readonly pending = new Map<string, PendingWorkerRequest>()
  private nextId = 1
  alive = true
  private admittedReferenceFolders: symbol | undefined
  private admittedSessionReadCancellation: symbol | undefined
  private offeredSessionReads?: { hello: WorkerHello; methods: readonly SessionReadCancellationMethod[] }
  private readonly historyReaders = new WorkerHistoryReaders()
  private readonly exitHandlers: Array<() => void> = []
  private readonly frameChains = new Map<string, Promise<void>>()
  private readonly failedSessions = new Set<string>()

  /** Publish capabilities from the hello verified by the pool after boot admission. */
  admit(hello: WorkerHello): this {
    if (
      hello.workerKey === '@shared' &&
      hello.workerKind === 'session' &&
      hello.sessionReferenceFolders === true
    )
      this.admittedReferenceFolders ??= Symbol()
    if (this.offeredSessionReads?.hello === hello) this.admittedSessionReadCancellation ??= Symbol()
    this.historyReaders.admit(hello)
    return this
  }

  get referenceFoldersBinding(): symbol | undefined {
    return this.alive ? this.admittedReferenceFolders : undefined
  }

  get sessionReadCancellationBinding(): symbol | undefined {
    return this.writable ? this.admittedSessionReadCancellation : undefined
  }

  private get writable(): boolean {
    return this.alive && !this.socket.destroyed && !this.socket.writableEnded
  }

  historyCutReaderBindingFor(channel: WorkerSessionChannel): symbol | undefined {
    return this.writable ? this.historyReaders.bindingFor(channel) : undefined
  }

  get sessionReadCancellationMethods(): readonly SessionReadCancellationMethod[] | undefined {
    return this.sessionReadCancellationBinding === undefined ? undefined : this.offeredSessionReads?.methods
  }

  sessionReadCancellationBindingFor(sessionKey: string): symbol | undefined {
    return this.failedSessions.has(sessionKey) ? undefined : this.sessionReadCancellationBinding
  }

  constructor(
    private readonly socket: Duplex,
    private readonly options: {
      onEvent: (sessionKey: string, event: EventEnvelope) => void | Promise<void>
      onPreview?: (sessionKey: string, update: PreviewUpdate) => void
      onDecisionsChanged?: (detail: Extract<DaemonNotice, { kind: 'decisions_changed' }>['detail']) => void
      onResourceStatus?: (serverId: string, status: McpStatus) => void
      onRequest: (frame: RequestFrame, signal: AbortSignal) => Promise<unknown>
      onLog?: (
        sessionKey: string,
        level: 'debug' | 'info' | 'warn' | 'error',
        message: string,
        correlation?: { traceId: string; spanId: string },
      ) => void
      onActivity?: (sessionKey: string) => void
      onSessionFailure?: (sessionKey: string, error: unknown) => void
      onRuntimeFrame?: (frame: unknown) => void
    },
  ) {
    this.hello = new Promise((resolve) => {
      this.resolveHello = resolve
    })
    const decoder = new JsonlDecoder()
    socket.on('data', (chunk: Buffer) => {
      let frames: WorkerToSupervisor[]
      try {
        frames = decoder.feed(chunk) as WorkerToSupervisor[]
      } catch {
        this.close('invalid worker frame')
        return
      }
      for (const frame of frames) this.enqueue(frame)
    })
    socket.on('close', () => this.markDead())
    socket.on('error', () => this.markDead())
  }

  private enqueue(frame: WorkerToSupervisor): void {
    const runtimeType =
      frame && typeof frame === 'object' && 'type' in frame ? (frame as { type?: unknown }).type : undefined
    if (typeof runtimeType === 'string') {
      if (
        runtimeType === 'runtime.boot_ready' ||
        runtimeType === 'runtime.converged' ||
        runtimeType === 'runtime.apply_failed'
      ) {
        this.options.onRuntimeFrame?.(frame)
        return
      }
      this.close('unknown worker frame')
      return
    }
    if (!frame || typeof frame !== 'object' || typeof (frame as { kind?: unknown }).kind !== 'string') {
      this.close('invalid worker frame')
      return
    }
    const sessionKinds = new Set([
      'event',
      'preview',
      'request',
      'session.interrupted',
      'session.loading',
      'log',
    ])
    const candidate = frame as WorkerToSupervisor & { sessionKey?: unknown }
    if (
      sessionKinds.has(frame.kind) &&
      (typeof candidate.sessionKey !== 'string' || candidate.sessionKey.length === 0)
    ) {
      this.close('session frame missing session key')
      return
    }
    const knownKinds = new Set([
      'hello',
      'event',
      'preview',
      'resourceStatus',
      'decisionsChanged',
      'reply',
      'request',
      'session.interrupted',
      'session.loading',
      'log',
    ])
    if (!knownKinds.has(frame.kind)) {
      this.close('unknown worker frame')
      return
    }
    const sessionKey = 'sessionKey' in frame ? frame.sessionKey : undefined
    const chainKey = sessionKey || '@worker'
    const chain = this.frameChains.get(chainKey) ?? Promise.resolve()
    const next = chain
      .then(() => {
        if (
          sessionKey &&
          this.failedSessions.has(sessionKey) &&
          frame.kind !== 'reply' &&
          !(frame.kind === 'request' && isMediaRelease(frame))
        )
          return
        return this.processFrame(frame)
      })
      .catch((error) => {
        if (!sessionKey) {
          this.close('worker frame projection failed')
          return
        }
        this.failSession(sessionKey, error)
      })
    this.frameChains.set(chainKey, next)
  }

  /**
   * Marks the session failed and tells the observer, once. The observer's own failure stays here:
   * this runs on the frame chain's rejection handler, which nothing awaits, so an exception escaping
   * it would be an unhandled rejection (fatal to the daemon) and would re-run the handler for the
   * session's next queued frame.
   */
  revokeSessionRequests(sessionKey: string): void {
    let lifetime = this.sessionRequests.get(sessionKey)
    if (!lifetime) {
      lifetime = new AbortController()
      this.sessionRequests.set(sessionKey, lifetime)
    }
    lifetime.abort('stopped')
  }

  resetSessionRequests(sessionKey: string): void {
    // Keep live controllers: a delayed turn/start must not orphan an offer from a later stop.
    if (this.sessionRequests.get(sessionKey)?.signal.aborted) this.sessionRequests.delete(sessionKey)
  }

  private failSession(sessionKey: string, error: unknown): void {
    this.permissionFence.closeSession(sessionKey)
    this.failedSessions.add(sessionKey)
    this.rejectSessionReads(sessionKey, error)
    this.sessionRequests.get(sessionKey)?.abort('stopped')
    this.sessionRequests.delete(sessionKey)
    try {
      this.options.onSessionFailure?.(sessionKey, error)
    } catch (observerError) {
      this.options.onLog?.(
        sessionKey,
        'error',
        `session failure handler threw: ${observerError instanceof Error ? observerError.name : typeof observerError}`,
      )
    }
  }

  private processFrame(frame: WorkerToSupervisor): void | Promise<void> {
    if (frame.kind === 'hello') {
      const hello = parseWorkerHello(frame)
      const methods = workspaceReadCancellationOffer(hello)
      this.historyReaders.observeHello(frame, hello, this.resolveHello !== undefined)
      if (this.resolveHello) {
        // A link offers a single immutable method set, published only when the pool admits this hello.
        if (methods) this.offeredSessionReads = { hello, methods }
        this.resolveHello(hello)
        this.resolveHello = undefined
      }
      return
    }
    if (frame.kind === 'event') {
      return Promise.resolve(this.options.onEvent(frame.sessionKey, frame.event)).then(() => {
        this.options.onActivity?.(frame.sessionKey)
      })
    }
    if (frame.kind === 'preview') {
      const { kind: _kind, sessionKey, ...update } = frame
      this.options.onPreview?.(sessionKey, update)
      return
    }
    if (frame.kind === 'decisionsChanged') {
      const { detail } = frame
      if (
        !detail ||
        typeof detail.profile !== 'string' ||
        !detail.principal ||
        typeof detail.principal.id !== 'string' ||
        typeof detail.principal.org !== 'string'
      )
        throw new Error('invalid decision invalidation')
      // Reconstruct the signal, never forward unrecognized worker payload fields.
      this.options.onDecisionsChanged?.({
        profile: detail.profile,
        principal: { id: detail.principal.id, org: detail.principal.org },
      })
      return
    }
    if (frame.kind === 'resourceStatus') {
      this.options.onResourceStatus?.(frame.serverId, frame.status)
      return
    }
    if (frame.kind === 'session.interrupted') {
      this.failSession(frame.sessionKey, new Error(frame.reason))
      return
    }
    if (frame.kind === 'session.loading') {
      const pending = this.pending.get(frame.requestId)
      if (
        pending?.sessionKey === frame.sessionKey &&
        Number.isSafeInteger(frame.verifiedSeq) &&
        frame.verifiedSeq >= 0 &&
        Number.isSafeInteger(frame.lastSeq) &&
        frame.lastSeq >= frame.verifiedSeq
      )
        pending.onHistoryProgress?.({ verifiedSeq: frame.verifiedSeq, lastSeq: frame.lastSeq })
      return
    }
    if (frame.kind === 'log') {
      this.options.onLog?.(
        frame.sessionKey,
        frame.level,
        frame.message,
        typeof frame.traceId === 'string' &&
          /^[a-f0-9]{32}$/.test(frame.traceId) &&
          typeof frame.spanId === 'string' &&
          /^[a-f0-9]{16}$/.test(frame.spanId)
          ? { traceId: frame.traceId, spanId: frame.spanId }
          : undefined,
      )
      this.options.onActivity?.(frame.sessionKey)
      return
    }
    if (frame.kind === 'reply') {
      const replySessionKey = 'sessionKey' in frame ? frame.sessionKey : undefined
      this.settle(frame.requestId, (pending) => {
        if (pending.sessionKey !== replySessionKey)
          return pending.reject(new Error('worker reply session mismatch'))
        if (frame.error) pending.reject(frame.error)
        else pending.resolve(frame.result)
      })
      if (replySessionKey) this.options.onActivity?.(replySessionKey)
      return
    }
    if (frame.method === 'permission-revoke') {
      const context = frame.params as { sessionId?: unknown; epoch?: unknown } | null
      if (typeof context?.sessionId !== 'string' || typeof context.epoch !== 'number')
        throw new Error('Invalid permission revocation')
      this.permissionFence.revoke(frame.sessionKey, context.sessionId, context.epoch)
      this.send({ kind: 'reply', sessionKey: frame.sessionKey, requestId: frame.requestId, result: null })
      return
    }
    let sessionLifetime = this.sessionRequests.get(frame.sessionKey)
    if (!sessionLifetime) {
      sessionLifetime = new AbortController()
      this.sessionRequests.set(frame.sessionKey, sessionLifetime)
    }
    void this.options
      .onRequest(frame, AbortSignal.any([this.requestsLifetime.signal, sessionLifetime.signal]))
      .then(
        (result) =>
          this.send({
            kind: 'reply',
            requestId: frame.requestId,
            sessionKey: frame.sessionKey,
            result,
          }),
        (failure) => {
          const error = failure instanceof PermissionRequestFailure ? failure.cause : failure
          this.send({
            kind: 'reply',
            ...(failure instanceof PermissionRequestFailure ? { permissionEvidence: failure.evidence } : {}),
            requestId: frame.requestId,
            sessionKey: frame.sessionKey,
            error:
              frame.method === 'plugin-manage'
                ? packageManageReplyError(error)
                : frame.method === 'mcp-manage'
                  ? {
                      code:
                        typeof (error as { data?: { code?: unknown } })?.data?.code === 'string'
                          ? (error as { data: { code: string } }).data.code
                          : 'HELPER_MANAGEMENT_FAILED',
                      message:
                        'The AGH extension operation did not finish. Check its status or policy in Settings.',
                    }
                  : frame.method === 'skill-install'
                    ? skillInstallReplyError(error)
                    : ((frame.method === 'managed-session' || frame.method === 'bound-wake'
                        ? managedSessionReplyError(error)
                        : undefined) ?? {
                        code: 'E_REQUEST',
                        message: String(error),
                      }),
          })
        },
      )
    this.options.onActivity?.(frame.sessionKey)
  }

  private markDead(): void {
    if (!this.alive) return
    this.alive = false
    this.historyReaders.clear()
    this.permissionFence.close()
    this.requestsLifetime.abort('stopped')
    for (const requestId of [...this.pending.keys()])
      this.settle(requestId, (pending) => pending.reject(new Error('worker link closed')))
    for (const handler of this.exitHandlers) handler()
  }

  private settle(requestId: string, complete: (pending: PendingWorkerRequest) => void): boolean {
    const pending = this.pending.get(requestId)
    if (!pending) return false
    this.pending.delete(requestId)
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pending.cleanup?.()
    complete(pending)
    return true
  }

  private rejectSessionReads(sessionKey: string, error: unknown, onlyHistory = false): void {
    if (!this.historyReaders.retire(sessionKey) && onlyHistory) return
    for (const [requestId, pending] of this.pending) {
      if (pending.sessionKey !== sessionKey) continue
      if (pending.cancelOnSessionEnd) pending.cancelOnSessionEnd(error)
      else if (!onlyHistory && pending.cancellableRead)
        this.settle(requestId, (request) => request.reject(error))
    }
  }

  private send(frame: unknown): void {
    if (this.alive) this.socket.write(encodeFrame(frame))
  }

  offerRuntimeTarget(artifact: RuntimeTargetArtifact): void {
    this.send({ type: 'runtime.stale', artifact })
  }

  command(
    method: WorkerMethod,
    params: Record<string, unknown>,
    options: WorkerCommandOptions = {},
  ): Promise<unknown> {
    return this.sendCommand(undefined, method, params, options)
  }

  commandForSession(
    sessionKey: string,
    method: SessionMethod,
    params: Record<string, unknown>,
    options: WorkerCommandOptions = {},
  ): Promise<unknown> {
    if (!sessionKey) return Promise.reject(new Error('session key is required'))
    return this.sendCommand(sessionKey, method, params, options)
  }

  openSession(
    sessionKey: string,
    params: SessionOpenParams,
    options: WorkerCommandOptions = {},
  ): Promise<SessionOpenResult> {
    if (!this.alive) return Promise.reject(new Error('worker link closed'))
    this.rejectSessionReads(sessionKey, new Error('worker session replaced'), true)
    this.permissionFence.openSession(sessionKey)
    const requestId = `s${this.nextId++}`
    const signal = options.historySignal
    const cancel = () => {
      if (this.alive) this.send({ kind: 'session.open.cancel', requestId, sessionKey })
    }
    const result = new Promise<SessionOpenResult>((resolve, reject) => {
      const pending: PendingWorkerRequest = {
        sessionKey,
        resolve: (value) => resolve(value as SessionOpenResult),
        reject,
        ...(options.onHistoryProgress ? { onHistoryProgress: options.onHistoryProgress } : {}),
      }
      this.pending.set(requestId, pending)
      if (options.timeoutMs) {
        pending.timer = setTimeout(() => {
          this.settle(requestId, (current) => current.reject(new Error('worker session.open timed out')))
        }, options.timeoutMs)
        pending.timer.unref()
      }
      this.send({ kind: 'session.open', requestId, sessionKey, params })
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) cancel()
    })
    return result.finally(() => signal?.removeEventListener('abort', cancel))
  }

  tailSession(sessionKey: string, fromSeq: number, options: WorkerCommandOptions = {}): Promise<void> {
    return this.sendSessionLifecycle('session.tail', sessionKey, { fromSeq }, options) as Promise<void>
  }

  async closeSession(sessionKey: string, reason: string, options: WorkerCommandOptions = {}): Promise<void> {
    this.rejectSessionReads(sessionKey, new Error(reason))
    this.permissionFence.closeSession(sessionKey)
    this.revokeSessionRequests(sessionKey)
    try {
      await this.sendSessionLifecycle('session.close', sessionKey, { reason }, options)
    } finally {
      this.failedSessions.delete(sessionKey)
      this.frameChains.delete(sessionKey)
    }
  }

  private sendSessionLifecycle(
    kind: 'session.tail' | 'session.close',
    sessionKey: string,
    payload: { fromSeq?: number; reason?: string },
    options: WorkerCommandOptions,
  ): Promise<unknown> {
    if (!this.alive) return Promise.reject(new Error('worker link closed'))
    const requestId = `s${this.nextId++}`
    return new Promise((resolve, reject) => {
      const pending: PendingWorkerRequest = { sessionKey, resolve, reject }
      this.pending.set(requestId, pending)
      if (options.timeoutMs) {
        pending.timer = setTimeout(() => {
          this.settle(requestId, (current) => current.reject(new Error(`worker ${kind} timed out`)))
        }, options.timeoutMs)
        pending.timer.unref()
      }
      this.send({ kind, requestId, sessionKey, ...payload })
    })
  }

  session(
    sessionKey: string,
    open: SessionOpenParams,
    onClosed?: () => void,
    onHistoryProgress?: WorkerCommandOptions['onHistoryProgress'],
    historySignal?: AbortSignal,
    fenceProcess?: () => Promise<void>,
  ): WorkerSessionChannel {
    const channel = new WorkerSessionChannel(
      sessionKey,
      this,
      open,
      onClosed,
      onHistoryProgress,
      historySignal,
      fenceProcess,
    )
    if (this.alive) this.historyReaders.open(channel)
    return channel
  }

  async commandCancellableWorkspaceRead(
    channel: WorkerSessionChannel,
    ...[method, input, { signal, binding }, timeoutMs]: CancellableWorkspaceRead
  ): Promise<unknown> {
    const isAdmitted = () =>
      typeof binding === 'symbol' &&
      binding === this.sessionReadCancellationBinding &&
      binding === channel.sessionReadCancellationBinding &&
      this.sessionReadCancellationMethods?.includes(method) === true
    const isChanges = method === 'session.workspace.changes'
    const params = isChanges ? input : { ...workspaceReadModes[method], path: input }
    const options = { signal, isAdmitted, unavailable: workspaceReadCancellationUnavailable }
    return this.sendCancellableRead(
      channel.sessionKey,
      { method: isChanges ? 'workspaceChanges' : 'workspaceFiles', params },
      options,
      timeoutMs,
    )
  }

  async commandCancellableHistoryRead(
    channel: WorkerSessionChannel,
    params: HistoryCutParams,
    access: HistoryCutAccess,
  ): Promise<unknown> {
    const { binding, signal, command } = historyCutCommand(params, access)
    const isAdmitted = () =>
      binding === channel.historyCutReaderBinding && binding === this.historyCutReaderBindingFor(channel)
    return this.sendCancellableRead(channel.sessionKey, command, {
      signal,
      isAdmitted,
      unavailable: historyCutReaderUnavailable,
    })
  }

  private async sendCancellableRead(
    sessionKey: string,
    command: Pick<SessionCommandFrame, 'method' | 'params' | 'historyCutReader'>,
    {
      signal,
      isAdmitted,
      unavailable,
    }: { signal: AbortSignal; isAdmitted: () => boolean; unavailable: () => unknown },
    timeoutMs?: number,
  ): Promise<unknown> {
    if (!isAdmitted()) throw unavailable()
    signal.throwIfAborted()
    const requestId = `s${this.nextId++}`
    const frame = encodeFrame({ kind: 'command', requestId, sessionKey, ...command, cancellableRead: true })
    return new Promise((resolve, reject) => {
      let sent = false
      let cancelAfterWrite = false
      const sendCancel = () => {
        // History invalidation may retire the binding before its original link sends the cancel.
        if (command.historyCutReader ? !this.writable : !isAdmitted()) return
        try {
          this.send({ kind: 'session.read.cancel', requestId, sessionKey })
        } catch {
          // Local settlement is final even if the worker can no longer receive the control frame.
        }
      }
      const cancel = (error: unknown) => {
        if (!this.settle(requestId, (request) => request.reject(error))) return
        // A synchronous abort inside write must follow the command on the wire.
        if (sent) sendCancel()
        else cancelAfterWrite = true
      }
      const listener = addAbortListener(signal, () => cancel(signal.reason))
      const pending: PendingWorkerRequest = {
        sessionKey,
        resolve,
        reject,
        cancellableRead: true,
        ...(command.historyCutReader ? { cancelOnSessionEnd: cancel } : {}),
        cleanup: () => listener[Symbol.dispose](),
      }
      this.pending.set(requestId, pending)
      if (timeoutMs) {
        pending.timer = setTimeout(
          () => cancel(new Error(`worker command ${command.method} timed out`)),
          timeoutMs,
        )
        pending.timer.unref()
      }
      try {
        if (!isAdmitted()) throw unavailable()
        signal.throwIfAborted()
        this.socket.write(frame)
        sent = true
        if (cancelAfterWrite) sendCancel()
      } catch (error) {
        this.settle(requestId, (request) => request.reject(error))
      }
    })
  }

  private sendCommand(
    sessionKey: string | undefined,
    method: WorkerMethod | SessionMethod,
    params: Record<string, unknown>,
    options: WorkerCommandOptions,
  ): Promise<unknown> {
    if (!this.alive) return Promise.reject(new Error('worker link closed'))
    const requestSignal = options.signal
    if (requestSignal?.aborted) return Promise.reject(requestSignal.reason)
    const requestId = `s${this.nextId++}`
    const signal = options.historySignal
    const cancel = () => {
      if (this.alive && sessionKey) this.send({ kind: 'session.open.cancel', requestId, sessionKey })
    }
    const cancelCommand = () => {
      this.settle(requestId, (pending) => pending.reject(requestSignal?.reason))
    }
    const result = new Promise<unknown>((resolve, reject) => {
      const pending: PendingWorkerRequest = {
        ...(sessionKey ? { sessionKey } : {}),
        resolve,
        reject,
        ...(options.onHistoryProgress ? { onHistoryProgress: options.onHistoryProgress } : {}),
      }
      this.pending.set(requestId, pending)
      if (options.timeoutMs) {
        pending.timer = setTimeout(() => {
          this.settle(requestId, (current) => current.reject(new Error(`worker command ${method} timed out`)))
        }, options.timeoutMs)
        pending.timer.unref()
      }
      requestSignal?.addEventListener('abort', cancelCommand, { once: true })
      this.send({ kind: 'command', requestId, ...(sessionKey ? { sessionKey } : {}), method, params })
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) cancel()
    })
    return result.finally(() => {
      signal?.removeEventListener('abort', cancel)
      requestSignal?.removeEventListener('abort', cancelCommand)
    })
  }

  close(reason: string): void {
    if (!this.alive) return
    this.admittedSessionReadCancellation = undefined
    this.historyReaders.clear()
    this.send({ kind: 'close', reason })
    this.socket.end()
    this.markDead()
  }

  onExit(handler: () => void): void {
    if (!this.alive) {
      handler()
      return
    }
    this.exitHandlers.push(handler)
  }
}
