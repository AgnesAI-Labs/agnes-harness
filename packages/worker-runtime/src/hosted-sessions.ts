import {
  HANDOFF_SESSION_PREFIX,
  type Host,
  type HostSession,
  sameWorkspaceBindingAuthority,
  type WorkspaceBinding,
  workerHistoryContext,
} from '@agnes/host'
import { type Provider, rpcError, type WorkerGeneration } from '@agnes/protocol'
import { handleCommand, type WorkerResourceSlot } from './commands.js'
import { closeSessionFileUploads } from './file-upload.js'
import {
  type EventFrame,
  type PreviewFrame,
  parseWorkspaceBinding,
  type SessionCommandFrame,
  type SessionOpenFrame,
  type SessionOpenResult,
} from './frames.js'
import { SessionReadCancellation } from './session-read-cancellation.js'
import type { SharedSessionChannel } from './shared-session-channel.js'
import { type TailHandle, tailSession } from './tail.js'

/** Keep the adapter's drain proof with a paid reservation even when an intermediate
 * authorization wrapper exposes only the attempt. The Host still acquires and releases the permit. */
export function withCompactionDrain(context: ReturnType<typeof workerHistoryContext>): typeof context {
  const proofs = new Map<string, Promise<void>>()
  const { forChild } = context
  return {
    ...context,
    ...(forChild ? { forChild: (key, at) => withCompactionDrain(forChild(key, at)) } : {}),
    provider(source) {
      const provider = context.provider!(source)
      return new Proxy(provider, {
        get(target, key) {
          if (key !== 'infer') {
            const value = Reflect.get(target, key, target)
            return typeof value === 'function' ? value.bind(target) : value
          }
          return (wire: Parameters<Provider['infer']>[0], opts: Parameters<Provider['infer']>[1]) =>
            target.infer(wire, {
              ...opts,
              ...(opts.beforePhysicalSend
                ? {
                    beforePhysicalSend: async (attempt, transport) => {
                      if (!transport?.drained || proofs.has(attempt.attemptId))
                        throw new Error('missing or duplicate transport drain')
                      proofs.set(attempt.attemptId, transport.drained)
                      try {
                        return await opts.beforePhysicalSend!(attempt, transport)
                      } finally {
                        proofs.delete(attempt.attemptId)
                      }
                    },
                  }
                : {}),
            })
        },
      })
    },
    ports() {
      const ports = context.ports()
      const reserve = ports.sideCallQuota
      return {
        ...ports,
        ...(reserve
          ? {
              sideCallQuota: Object.assign(async (attempt: Parameters<typeof reserve>[0]) => {
                const proof = proofs.get(attempt.attemptId)
                if (!proof) throw new Error('physical transport drain unavailable')
                const release = await reserve(attempt)
                // Rejection cannot prove drain. Keep the job visible to the bounded shutdown wait.
                const drained = new Promise<void>((resolve) => {
                  void proof.then(resolve, () => undefined)
                })
                return Object.assign(() => release?.(), { drained })
              }, reserve),
            }
          : {}),
      }
    },
  }
}

type HistoryOpening = Pick<Parameters<Host['createSession']>[0], 'historySignal' | 'onHistoryProgress'>

// The map belongs to one logical open, including its dormant and waking states.
type WakeRuns = Map<string, { cancelled: boolean }>

type HostedSession = {
  readonly session: HostSession
  readonly aborts: Map<string, AbortController>
  readonly wakeRuns: WakeRuns
  tail?: AbortController
  following?: TailHandle
  /** Entries still working on this session, including those that woke it. */
  inflight: number
  lastActivityAt: number
}

/** What a hibernated session keeps: enough to reopen it, and nothing that grants authority. */
type HibernatedStub = {
  readonly wakeRuns: WakeRuns
  pluginGenerationId?: string
  binding: WorkspaceBinding
  parent?: { key: string; boundarySeq: number }
  preset: string
  /** Kept so a woken session reopens under the level it slept with, not the legacy default. */
  permission?: string
  /** Not persisted with the session: a woken session gets it back from here. */
  outwardCommandRules?: true
  lastSeq: number
  /** The ledger head read from storage: another writer may append while the session sleeps. */
  head(): Promise<number>
  tailFrom?: number
}

function hasTurnWork(session: HostSession): boolean {
  return (
    session.turn !== null ||
    session.op() !== null ||
    ((session.latest('inbox') as { items?: unknown[] } | undefined)?.items?.length ?? 0) > 0
  )
}

/**
 * `worker.session_idle_close_ms` from a profile's limits: a non-negative whole number of
 * milliseconds, 0 turning hibernation off. Anything else falls back to the default rather than,
 * say, a string becoming a sweep every few milliseconds.
 */
export function sessionIdleCloseMs(limits: Readonly<Record<string, unknown>> | undefined): number {
  const value = limits?.['worker.session_idle_close_ms']
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 600_000
}

/** The session a worker-level command names, under either parameter name commands use for it. */
export function sessionScopedKey(params: Readonly<Record<string, unknown>>): string | undefined {
  const key = params.sessionKey ?? params.sessionId
  return typeof key === 'string' ? key : undefined
}

/** Worker-level commands whose parameters name a session; each wakes that session first. */
export const SESSION_SCOPED_WORKER_METHODS: readonly string[] = [
  'callService',
  'inspectService',
  'resolveService',
]

// Commands that change or run a session count as activity; reads, `ping` and a run-less `abort` do not.
const ACTIVE_METHODS = new Set([
  'deliverSystemInput',
  'enqueue',
  'run',
  'append',
  'setPreset',
  'setToolFilter',
  'setModel',
  'setModelIfCurrent',
  'setYolo',
  'manualCompact',
  'decideApproval',
  'fork',
  'resume',
  'callService',
])

/** Owns every HostSession in the single shared business worker. */
export class HostedSessions {
  readonly readCancellation = new SessionReadCancellation()
  private readonly sessions = new Map<string, HostedSession>()
  private readonly opening = new Map<string, Promise<HostedSession>>()
  private readonly closing = new Map<string, Promise<void>>()
  private readonly closeAdmissions = new Map<string, number>()
  private readonly stubs = new Map<string, HibernatedStub>()
  private readonly hibernating = new Map<string, Promise<void>>()
  private readonly waking = new Map<string, Promise<HostedSession>>()
  private readonly cancelledOpens = new Set<string>()
  private readonly openingAborts = new Map<string, { key: string; controller: AbortController }>()
  private closingAll = false
  private readonly clock: () => number
  private readonly sweeper: ReturnType<typeof setInterval> | undefined

  constructor(
    private readonly options: {
      host: Host
      /** Trusted supervisor admission for new ledgers. No worker frame can enable a format. */
      contextPipeline?: NonNullable<import('@agnes/protocol').SessionStart['contextPipeline']>
      channel: SharedSessionChannel
      send(frame: unknown): void
      workerGeneration: WorkerGeneration
      workspaceRoot: string
      workerResourcesInput?: Parameters<typeof handleCommand>[2]['workerResourcesInput']
      resources?: WorkerResourceSlot
      /** A session idle this long is hibernated; 0 or absent never hibernates. */
      idleCloseMs?: number
      clock?: () => number
      /** Called after a tailed session's `turn/end` row has been forwarded. */
      onTurnEnd?: () => void
    },
  ) {
    this.clock = options.clock ?? (() => Date.now())
    const idle = options.idleCloseMs ?? 0
    if (idle > 0) {
      this.sweeper = setInterval(() => void this.sweep(), Math.min(60_000, Math.max(5_000, idle / 4)))
      this.sweeper.unref()
    }
  }

  keys(): string[] {
    return [...this.sessions.keys()]
  }

  openSessionInstance(key: string): object | undefined {
    // Each physical open has its own abort registry. A waiter need not retain the HostSession.
    return this.sessions.get(key)?.aborts
  }

  private readonly singleTurn = new WeakSet<HostSession>()
  async open(frame: SessionOpenFrame): Promise<SessionOpenResult> {
    if (this.closingAll) throw new Error('shared worker is closing')
    const envelope = parseWorkspaceBinding(frame.params.binding, frame.sessionKey)
    const binding = this.options.host.acceptWorkspaceBinding(envelope, frame.sessionKey)
    const parent = frame.params.parent
    if (
      parent !== undefined &&
      (typeof parent.key !== 'string' ||
        parent.key.length === 0 ||
        !Number.isSafeInteger(parent.boundarySeq) ||
        parent.boundarySeq < 1)
    )
      throw new Error('invalid fork parent')
    const closing = this.closing.get(frame.sessionKey)
    if (closing) await closing
    if (this.closingAll) throw new Error('shared worker is closing')
    const controller = new AbortController()
    if (this.cancelledOpens.delete(`${frame.sessionKey}\0${frame.requestId}`)) controller.abort()
    this.openingAborts.set(frame.requestId, { key: frame.sessionKey, controller })
    const history: HistoryOpening = {
      historySignal: controller.signal,
      onHistoryProgress: (progress) =>
        this.options.send({
          kind: 'session.loading',
          requestId: frame.requestId,
          sessionKey: frame.sessionKey,
          ...progress,
        }),
    }
    try {
      controller.signal.throwIfAborted()
      const rules = frame.params.outwardCommandRules === true
      if (
        frame.params.resumePermission &&
        (this.dormant(frame.sessionKey) ||
          this.sessions.has(frame.sessionKey) ||
          this.opening.has(frame.sessionKey))
      )
        throw new Error('permission resume requires an exclusive cold session')
      if (this.dormant(frame.sessionKey)) {
        const woken = await this.acquire(frame.sessionKey, history)
        this.assertAuthority(woken.session, binding, parent, rules)
        return this.describe(woken.session)
      }
      const existing = this.sessions.get(frame.sessionKey)
      if (existing) {
        if (this.singleTurn.has(existing.session)) throw rpcError('CAPABILITY_DENIED')
        this.assertAuthority(existing.session, binding, parent, rules)
        return this.describe(existing.session)
      }
      const pending = this.opening.get(frame.sessionKey)
      if (pending) {
        const hosted = await pending
        if (this.singleTurn.has(hosted.session)) throw rpcError('CAPABILITY_DENIED')
        this.assertAuthority(hosted.session, binding, parent, rules)
        return this.describe(hosted.session)
      }
      const opening = this.options.channel.run(frame.sessionKey, async () => {
        const session = await this.options.host
          .createSession({
            ...this.inputAdmission(frame.sessionKey),
            key: frame.sessionKey,
            ...history,
            ...(frame.params.resumePermission
              ? { resumePermission: frame.params.resumePermission, skipBackgroundWriters: true }
              : {}),
            binding,
            context: this.context(binding),
            ...(frame.params.preset ? { preset: frame.params.preset } : {}),
            ...(frame.params.permission ? { permission: frame.params.permission } : {}),
            ...(!frame.params.resume && frame.params.agent !== undefined
              ? { agent: frame.params.agent }
              : {}),
            ...(!frame.params.resume && frame.params.agentDigest !== undefined
              ? { agentDigest: frame.params.agentDigest }
              : {}),
            ...(frame.params.bundles !== undefined ? { bundles: frame.params.bundles } : {}),
            ...(!frame.params.resume && frame.params.systemPromptAppend !== undefined
              ? { systemPromptAppend: frame.params.systemPromptAppend }
              : {}),
            ...(frame.params.loop ? { loop: frame.params.loop } : {}),
            ...(parent ? { parent } : {}),
            ...(rules ? { outwardCommandRules: true as const } : {}),
          })
          .catch((error: unknown) => {
            if ((error as { code?: string })?.code === 'E_LOOP_MISSING')
              throw rpcError('SEMANTIC_REJECTED', {
                code: 'LOOP_MISSING',
                reason: 'selected loop is not installed; install its pinned id and version',
              })
            throw error
          })
        if (frame.params.resumePermission) this.singleTurn.add(session)
        const hosted = this.adopt(frame.sessionKey, session)
        return hosted
      })
      this.opening.set(frame.sessionKey, opening)
      try {
        return this.describe((await opening).session)
      } finally {
        if (this.opening.get(frame.sessionKey) === opening) this.opening.delete(frame.sessionKey)
      }
    } finally {
      this.openingAborts.delete(frame.requestId)
    }
  }

  cancelOpen(requestId: string, key: string): void {
    const pending = this.openingAborts.get(requestId)
    if (pending?.key === key) pending.controller.abort(new Error('session opening cancelled'))
    else if (this.cancelledOpens.size < 512) this.cancelledOpens.add(`${key}\0${requestId}`)
  }

  private describe(session: HostSession): SessionOpenResult {
    return {
      sessionKey: session.key,
      writerRunId: session.writerRunId,
      generation: 1,
      lastSeq: session.lastSeq,
    }
  }

  async tail(sessionKey: string, fromSeq: number): Promise<void> {
    await this.enter(sessionKey, 'tail', (hosted) => this.follow(sessionKey, hosted, fromSeq))
  }

  private follow(sessionKey: string, hosted: HostedSession, fromSeq: number): void {
    if (hosted.tail) return
    const controller = new AbortController()
    hosted.tail = controller
    const offPreview = hosted.session.onPreview((p) => {
      hosted.lastActivityAt = this.clock()
      this.options.send({ kind: 'preview', sessionKey, ...p } satisfies PreviewFrame)
    })
    controller.signal.addEventListener('abort', offPreview, { once: true })
    hosted.following = tailSession(hosted.session, {
      fromSeq,
      pollMs: 25,
      signal: controller.signal,
      onEvents: (events) => {
        hosted.lastActivityAt = this.clock()
        for (const event of events)
          this.options.send({
            kind: 'event',
            sessionKey,
            seq: event.seq,
            event,
          } satisfies EventFrame)
        if (events.some((event) => event.type === 'turn/end')) this.options.onTurnEnd?.()
      },
      onError: (error) => {
        this.options.send({
          kind: 'session.interrupted',
          sessionKey,
          reason: error instanceof Error ? error.message : String(error),
        })
      },
    })
  }

  async dispatch(frame: SessionCommandFrame, readSignal?: AbortSignal): Promise<unknown> {
    readSignal?.throwIfAborted()
    if (readSignal && (this.closingAll || this.closing.has(frame.sessionKey)))
      throw new Error('session is closing')
    this.assertAcceptingCommand(frame.method, frame.sessionKey)
    if (frame.method === 'verifyHistory')
      return this.enter(frame.sessionKey, frame.method, async (hosted) => {
        const controller = new AbortController()
        if (this.cancelledOpens.delete(`${frame.sessionKey}\0${frame.requestId}`)) controller.abort()
        this.openingAborts.set(frame.requestId, { key: frame.sessionKey, controller })
        try {
          return await hosted.session.verifyHistory({
            signal: controller.signal,
            onProgress: (progress) =>
              this.options.send({
                kind: 'session.loading',
                requestId: frame.requestId,
                sessionKey: frame.sessionKey,
                ...progress,
              }),
          })
        } finally {
          this.openingAborts.delete(frame.requestId)
        }
      })
    const stub = this.stubs.get(frame.sessionKey)
    if (frame.method === 'run' || frame.method === 'abort') {
      const runId = String(frame.params.runId)
      const pending = this.wakeRuns(frame.sessionKey)?.get(runId)
      if (frame.method === 'run') {
        if (pending) throw new Error(`run ${runId} is already active`)
        if (stub) return this.runFromStub(frame.sessionKey, stub, runId)
      } else if (pending) {
        pending.cancelled = true
        return {}
      }
    }
    // A stub answers these itself: a listing or a stray cancel must not wake a session.
    if (stub && frame.method === 'ping')
      return {
        ok: true,
        lastSeq: await stub.head(),
        preset: stub.preset,
        ...(stub.permission ? { permission: stub.permission } : {}),
        parent: stub.parent ?? null,
      }
    if (stub && frame.method === 'abort') return {}
    if (stub && frame.method === 'previewSnapshot') return []
    return this.enter(
      frame.sessionKey,
      frame.method,
      (hosted) =>
        this.options.channel.run(frame.sessionKey, () =>
          handleCommand(hosted.session, frame, {
            host: this.options.host,
            aborts: hosted.aborts,
            workerGeneration: this.options.workerGeneration,
            ...(this.options.workerResourcesInput
              ? { workerResourcesInput: this.options.workerResourcesInput }
              : {}),
            ...(this.options.resources ? { resources: this.options.resources } : {}),
            fork: (input) => this.adoptFork(hosted.session, input),
            ...(readSignal ? { readSignal } : {}),
          }),
        ),
      readSignal,
    )
  }

  private async runFromStub(sessionKey: string, stub: HibernatedStub, runId: string) {
    const pending = { cancelled: false }
    stub.wakeRuns.set(runId, pending)
    try {
      return await this.enter(sessionKey, 'run', ({ session }) => {
        const lastSeq = session.lastSeq
        if (pending.cancelled) return { reason: 'aborted', lastSeq }
        // Hibernation starts with no runnable work. The run frame carries no input or turn ID,
        // so a job observed after wake cannot be attributed to it. Even an empty run must not
        // enter Core here: it could otherwise claim input arriving after this check.
        if (hasTurnWork(session)) throw new Error(`run ${runId} cannot identify pending work after wake`)
        return { reason: 'completed', lastSeq }
      })
    } finally {
      stub.wakeRuns.delete(runId)
    }
  }

  /** Fence business admission synchronously before the caller starts draining the worker. */
  stopAcceptingCommands(): void {
    this.closingAll = true
  }

  /** Seal business admission while the lifecycle close waits for its turn at LocalGate. */
  reserveClose(key: string): () => void {
    this.closeAdmissions.set(key, (this.closeAdmissions.get(key) ?? 0) + 1)
    return () => {
      const pending = this.closeAdmissions.get(key) ?? 0
      if (pending > 1) this.closeAdmissions.set(key, pending - 1)
      else this.closeAdmissions.delete(key)
    }
  }

  /** Capture the current logical open and recheck it immediately before leaving an admission gate. */
  captureCommand(method: string, sessionKey?: string): () => void {
    this.assertAcceptingCommand(method, sessionKey)
    const owner = sessionKey === undefined ? undefined : this.wakeRuns(sessionKey)
    return () => {
      this.assertAcceptingCommand(method, sessionKey)
      if (sessionKey !== undefined && this.wakeRuns(sessionKey) !== owner)
        throw new Error(`session ${sessionKey} is not open`)
    }
  }

  private assertAcceptingCommand(method: string, sessionKey?: string): void {
    // Keep delivering Stop to commands already admitted on this instance while it drains.
    if (method === 'abort') return
    if (
      sessionKey !== undefined &&
      (this.closingAll || this.closing.has(sessionKey) || this.closeAdmissions.has(sessionKey))
    )
      throw new Error(`session ${sessionKey} is not open`)
    if (this.closingAll) throw new Error('shared worker is closing')
  }

  private wakeRuns(sessionKey: string): WakeRuns | undefined {
    return this.sessions.get(sessionKey)?.wakeRuns ?? this.stubs.get(sessionKey)?.wakeRuns
  }

  /**
   * Runs a worker-level command that names a session with that session open, waking it first if it
   * hibernated. A key this worker does not know is passed through, so the command reports it.
   */
  async withSession<T>(sessionKey: string, method: string, fn: () => T | Promise<T>): Promise<T> {
    if (!this.sessions.has(sessionKey) && !this.dormant(sessionKey)) {
      const check = this.captureCommand(method, sessionKey)
      return Promise.resolve().then(() => {
        check()
        return fn()
      })
    }
    return this.enter(sessionKey, method, fn)
  }

  /** Runs `fn` on the open session, waking it if needed and keeping it open until `fn` settles. */
  private enter<T>(
    sessionKey: string,
    method: string,
    fn: (hosted: HostedSession) => T | Promise<T>,
    readSignal?: AbortSignal,
  ): Promise<T> {
    const check = this.captureCommand(method, sessionKey)
    const open = this.sessions.get(sessionKey)
    // An open session is entered in the same tick, so commands keep their arrival order.
    if (open) return this.inside(open, method, fn)
    return this.acquire(sessionKey, {}, readSignal, check).then((hosted) => {
      readSignal?.throwIfAborted()
      check()
      if (this.sessions.get(sessionKey) !== hosted) throw new Error(`session ${sessionKey} is not open`)
      return this.inside(hosted, method, fn)
    })
  }

  private async inside<T>(
    hosted: HostedSession,
    method: string,
    fn: (hosted: HostedSession) => T | Promise<T>,
  ): Promise<T> {
    const active = ACTIVE_METHODS.has(method) || (method === 'abort' && hosted.aborts.size > 0)
    hosted.inflight++
    if (active) hosted.lastActivityAt = this.clock()
    try {
      return await fn(hosted)
    } finally {
      hosted.inflight--
      if (active) hosted.lastActivityAt = this.clock()
    }
  }

  /** Hibernates every session that has been idle for the configured time. */
  async sweep(): Promise<void> {
    const idleMs = this.options.idleCloseMs ?? 0
    if (idleMs <= 0 || this.closingAll) return
    const now = this.clock()
    const started: Promise<void>[] = []
    for (const [key, hosted] of this.sessions)
      if (now - hosted.lastActivityAt >= idleMs && this.quiet(key, hosted))
        started.push(this.hibernate(key, hosted))
    await Promise.allSettled(started)
  }

  private quiet(key: string, hosted: HostedSession): boolean {
    const { session } = hosted
    if (this.singleTurn.has(session) || session.hasActiveProcesses?.()) return false
    if (hosted.inflight > 0 || hosted.aborts.size > 0 || this.options.channel.hasPending(key)) return false
    if (session.d.log.faulted || hasTurnWork(session)) return false
    for (const { value } of session.state.registers.decisionStates.values())
      if (!value.consumption && !value.invalidation && (!value.result || value.result.reason === 'answered'))
        return false
    // A child still open keeps its parent open; children hibernate first.
    for (const other of this.options.host.kernel.sessions.values())
      if (other !== session && other.d.log.parent?.key === key) return false
    return true
  }

  private hibernate(key: string, hosted: HostedSession): Promise<void> {
    const { session } = hosted
    const started = this.clock()
    this.sessions.delete(key)
    // Resume the stream from what was pushed, not from lastSeq: rows committed while the log drains
    // on close were never pushed and are sent after waking.
    const delivered = hosted.following?.deliveredThrough()
    const lastSeq = session.lastSeq
    this.stubs.set(key, {
      wakeRuns: hosted.wakeRuns,
      ...(session.pluginGenerationId ? { pluginGenerationId: session.pluginGenerationId } : {}),
      binding: session.d.workspaceIdentity as WorkspaceBinding,
      ...(session.d.log.parent ? { parent: session.d.log.parent } : {}),
      preset: session.preset.name,
      ...(session.preset.permission ? { permission: session.preset.permission } : {}),
      ...(session.d.outwardCommandRules ? { outwardCommandRules: true as const } : {}),
      lastSeq,
      head: this.headReader(key, lastSeq),
      ...(delivered !== undefined ? { tailFrom: delivered + 1 } : {}),
    })
    hosted.tail?.abort()
    const done = (async () => {
      try {
        try {
          await closeSessionFileUploads(session)
        } finally {
          await session.close()
        }
      } catch (error) {
        this.log(
          key,
          'warn',
          `session hibernation close failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      } finally {
        this.options.host.kernel.sessions.delete(key)
        this.options.channel.closeSession(key)
        this.options.channel.releaseSession(key)
      }
      this.log(key, 'info', `session hibernated in ${this.clock() - started} ms`)
    })().finally(() => this.hibernating.delete(key))
    this.hibernating.set(key, done)
    return done
  }

  private headReader(key: string, lastSeq: number): () => Promise<number> {
    // A stub must not capture hibernate's scope: its closing task still refers to the full session.
    return async () => {
      try {
        return (
          (await this.options.host.kernel.o.storage.scan(key, { order: 'desc', limit: 1 }))[0]?.seq ?? lastSeq
        )
      } catch {
        return lastSeq
      }
    }
  }

  private dormant(key: string): boolean {
    return this.stubs.has(key) || this.hibernating.has(key) || this.waking.has(key)
  }

  /** The open session for `key`, waking it from its stub if it hibernated. */
  private async acquire(
    key: string,
    history: HistoryOpening = {},
    readSignal?: AbortSignal,
    check?: () => void,
  ): Promise<HostedSession> {
    for (;;) {
      readSignal?.throwIfAborted()
      check?.()
      const hibernating = this.hibernating.get(key)
      if (hibernating) {
        await hibernating
        continue
      }
      const open = this.sessions.get(key)
      if (open) return open
      const waking = this.waking.get(key)
      if (waking) return waking
      const stub = this.stubs.get(key)
      // A session being closed is not woken: close would not see a wake that starts after it looked.
      if (!stub || this.closingAll || this.closing.has(key)) throw new Error(`session ${key} is not open`)
      return this.wake(key, stub, history)
    }
  }

  private wake(key: string, stub: HibernatedStub, history: HistoryOpening = {}): Promise<HostedSession> {
    const started = this.clock()
    // No parent: the ledger records it, and this is the shape a reopen after restart takes.
    const woken = this.options.channel.run(key, async () => {
      const session = await this.options.host.createSession({
        key,
        ...this.inputAdmission(key),
        binding: stub.binding,
        context: this.context(stub.binding),
        preset: stub.preset,
        ...(stub.permission ? { permission: stub.permission } : {}),
        ...(stub.outwardCommandRules ? { outwardCommandRules: true as const } : {}),
        ...history,
      })
      if (stub.pluginGenerationId && session.pluginGenerationId !== stub.pluginGenerationId) {
        try {
          await closeSessionFileUploads(session)
        } finally {
          await session.close()
        }
        throw new Error('E_GENERATION_RESUME_MISMATCH: hibernated session changed plugin generation')
      }
      this.stubs.delete(key)
      const hosted = this.adopt(key, session, stub.wakeRuns)
      if (stub.tailFrom !== undefined) this.follow(key, hosted, stub.tailFrom)
      return hosted
    })
    this.waking.set(key, woken)
    woken.then(
      () => this.log(key, 'info', `session woke in ${this.clock() - started} ms`),
      (error: unknown) =>
        this.log(
          key,
          'warn',
          `session wake failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
    )
    void woken.catch(() => undefined).finally(() => this.waking.delete(key))
    return woken
  }

  private inputAdmission(key: string): Pick<Parameters<Host['createSession']>[0], 'inputAdmission'> {
    if (!key.startsWith(HANDOFF_SESSION_PREFIX)) return {}
    return {
      inputAdmission: async (commandId, first) => {
        const allowed = await this.options.channel.run(key, () =>
          this.options.channel.request(
            'handoff-input-admission',
            { first, ...(commandId ? { commandId } : {}) },
            AbortSignal.timeout(10_000),
          ),
        )
        if (allowed !== true) throw rpcError('SEMANTIC_REJECTED', { reason: 'HANDOFF_FIRST_INPUT_RESERVED' })
      },
    }
  }

  private adopt(key: string, session: HostSession, wakeRuns: WakeRuns = new Map()): HostedSession {
    const hosted: HostedSession = {
      session,
      aborts: new Map(),
      wakeRuns,
      inflight: 0,
      lastActivityAt: this.clock(),
    }
    this.sessions.set(key, hosted)
    session.onFault?.((error) =>
      queueMicrotask(() => {
        if (this.sessions.get(key) !== hosted || !['E_STORAGE_FAULT', 'E_WRITER_LEASE'].includes(error.code))
          return
        void this.close(key).catch(() => this.log(key, 'warn', 'faulted session cleanup failed'))
      }),
    )
    return hosted
  }

  private log(sessionKey: string, level: 'info' | 'warn', message: string): void {
    try {
      this.options.send({ kind: 'log', sessionKey, level, message })
    } catch {
      /* diagnostics must not change the outcome */
    }
  }

  private async adoptFork(
    parentSession: HostSession,
    input: { at: number; childKey: string; credential: unknown; binding: unknown },
  ): Promise<unknown> {
    if (
      !Number.isSafeInteger(input.at) ||
      input.at < 1 ||
      !input.childKey ||
      input.childKey === parentSession.key
    )
      throw new Error('invalid fork command')
    const envelope = parseWorkspaceBinding(input.binding, input.childKey)
    const binding = this.options.host.acceptWorkspaceBinding(envelope, input.childKey)
    const parent = { key: parentSession.key, boundarySeq: input.at }
    if (this.dormant(input.childKey)) {
      const woken = await this.acquire(input.childKey)
      this.assertAuthority(woken.session, binding, parent)
      return { sessionId: woken.session.key, parent: woken.session.d.log.parent }
    }
    const existing = this.sessions.get(input.childKey)
    if (existing) {
      this.assertAuthority(existing.session, binding, parent)
      return { sessionId: existing.session.key, parent: existing.session.d.log.parent }
    }
    const pending = this.opening.get(input.childKey)
    if (pending) {
      const hosted = await pending
      this.assertAuthority(hosted.session, binding, parent)
      return { sessionId: hosted.session.key, parent: hosted.session.d.log.parent }
    }
    const opening = this.options.channel.run(input.childKey, async () => {
      const child = await this.options.host.createSession({
        key: input.childKey,
        credential: input.credential,
        context: this.context(binding),
        binding,
        preset: parentSession.preset.name,
        parent,
      })
      return this.adopt(input.childKey, child)
    })
    this.opening.set(input.childKey, opening)
    try {
      const hosted = await opening
      return { sessionId: hosted.session.key, parent: hosted.session.d.log.parent }
    } finally {
      if (this.opening.get(input.childKey) === opening) this.opening.delete(input.childKey)
    }
  }

  private context(binding: WorkspaceBinding) {
    const host = this.options.host
    return {
      ...withCompactionDrain(
        workerHistoryContext(
          host.profile?.dataDir,
          '@agnes/daemon',
          host.kernel?.o?.storage,
          binding,
          undefined,
          host.kernel?.o?.hostToolDispatch,
        ),
      ),
      ...(this.options.contextPipeline ? { pins: this.options.contextPipeline } : {}),
    }
  }

  private assertAuthority(
    session: HostSession,
    binding: WorkspaceBinding,
    parent: { key: string; boundarySeq: number } | undefined,
    outwardCommandRules = false,
  ): void {
    // Asking for command rules must not hand back a session running without them (core's own check
    // runs only when a session is created, and these sessions are already open).
    if (outwardCommandRules && session.d.outwardCommandRules !== true)
      throw rpcError('CAPABILITY_DENIED', { reason: 'OUTWARD_COMMAND_RULES_OFF', sessionId: session.key })
    const actualBinding = session.d.workspaceIdentity as WorkspaceBinding | undefined
    const actualParent = session.d.log.parent
    if (
      !actualBinding ||
      !sameWorkspaceBindingAuthority(actualBinding, binding) ||
      actualParent?.key !== parent?.key ||
      actualParent?.boundarySeq !== parent?.boundarySeq
    )
      throw new Error('session.open authority does not match the hosted session')
  }

  close(sessionKey: string): Promise<void> {
    const active = this.closing.get(sessionKey)
    if (active) return active
    const drain = async () => {
      for (const pending of this.openingAborts.values())
        if (pending.key === sessionKey) pending.controller.abort()
      await this.opening.get(sessionKey)?.catch(() => undefined)
      while (this.hibernating.has(sessionKey) || this.waking.has(sessionKey)) {
        await this.hibernating.get(sessionKey)
        await this.waking.get(sessionKey)?.catch(() => undefined)
      }
      this.stubs.delete(sessionKey)
      const hosted = this.sessions.get(sessionKey)
      if (!hosted) return
      this.sessions.delete(sessionKey)
      hosted.tail?.abort()
      for (const abort of hosted.aborts.values()) abort.abort()
      this.options.channel.closeSession(sessionKey)
      try {
        try {
          await closeSessionFileUploads(hosted.session)
        } finally {
          await hosted.session.close()
        }
      } finally {
        // HostSession.close() can fail after the session has already been removed from this owner's
        // map. Always release the kernel registration as well, otherwise no owner remains that can
        // clean the stale key and a later session.open for the same key fails with E_LANE_BUSY.
        this.options.host.kernel.sessions.delete(sessionKey)
        this.options.channel.releaseSession(sessionKey)
      }
    }
    const closing = Promise.resolve()
      .then(drain)
      .finally(() => this.closing.delete(sessionKey))
    this.closing.set(sessionKey, closing)
    this.readCancellation.cancelSession(sessionKey)
    return closing
  }

  async closeAll(): Promise<void> {
    this.stopAcceptingCommands()
    this.readCancellation.stop()
    for (const { controller } of this.openingAborts.values()) controller.abort()
    if (this.sweeper) clearInterval(this.sweeper)
    await Promise.allSettled(this.opening.values())
    await Promise.allSettled([...this.hibernating.values(), ...this.waking.values()])
    this.stubs.clear()
    await Promise.allSettled(this.keys().map((key) => this.close(key)))
    await Promise.allSettled(this.closing.values())
  }
}
