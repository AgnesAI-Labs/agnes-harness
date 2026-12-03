import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { Duplex, Writable } from 'node:stream'
import { bundledAppKeyMessage } from '@agnes/daemon-foundation/local/bundled-app'
import type { PreviewUpdate } from '@agnes/daemon-foundation/registry'
import {
  assertWorkspaceBindingEnvelope,
  type WorkspaceBindingEnvelope,
} from '@agnes/daemon-foundation/storage/workspaces'
import type { ResolvedProfile } from '@agnes/host'
import {
  type DaemonNotice,
  type EventEnvelope,
  type McpStatus,
  rpcError,
  type WorkerGeneration,
  workerGeneration,
} from '@agnes/protocol'
import {
  type ResourceWorkerAcquireOptions,
  type ResourceWorkerBootstrapConfiguration,
  type ResourceWorkerReport,
  resourceWorkerEnvironment,
  resourceWorkerObservation,
} from '@agnes/resource-control-daemon'
import { windowsProcessStartTimeSync, withNodeMemoryFlags } from '@agnes/system-node'
import { bestEffort } from './best-effort.js'
import type { DaemonConfig } from './config.js'
import type { RequestFrame } from './frames.js'
import type {
  CompositeRuntimeDelivery,
  RuntimeBootDelivery,
} from './publication/composite-runtime-delivery.js'
import { workerStderrEvidence } from './runtime-log.js'
import { WorkerBootFailures } from './worker-boot-failures.js'
import { type SessionOpenParams, WorkerLink, type WorkerSessionChannel } from './worker-link.js'
import { isWorkerChildAlive, waitForWorkerExit, workerSpawnOptions } from './worker-process-exit.js'

/**
 * The narrow shape this pool needs from daemon's notice sink. The real `NoticeSink` is
 * `local/notice.ts` and satisfies this structurally through its `emit(kind, info)` method.
 */
export type NoticeEmitter = {
  // The protocol's closed kind set, not `string`: a kind outside it is refused at the wire by
  // LocalEndpoint, and a typo here must fail to compile instead of at the first attached connection.
  emit(kind: DaemonNotice['kind'], info?: { sessionId?: string; detail?: unknown }): void
}

/** Immutable worker inputs selected when a session is first acquired. */
export type WorkerProfile = Readonly<{ profile: ResolvedProfile; profileFile: string }>
type SessionWorkerAcquireOptions = Readonly<{
  historySignal?: AbortSignal
  onHistoryProgress?: (progress: { verifiedSeq: number; lastSeq: number }) => void
  cwd?: string
  binding?: WorkspaceBindingEnvelope
}> &
  Omit<SessionOpenParams, 'binding'>

type ResourceControlWorkerAcquireOptions = ResourceWorkerAcquireOptions &
  SessionWorkerAcquireOptions &
  Readonly<{
    kind: 'service'
    resourceControl: true
  }>

type WorkerAcquireOptions =
  | (SessionWorkerAcquireOptions & Readonly<{ kind?: 'session'; resourceControl?: false }>)
  | ResourceControlWorkerAcquireOptions

// `| undefined` spelled out on the optional fields, not just `?:`: with `exactOptionalPropertyTypes`
// a bare `?:` field forbids ever assigning `undefined` to it (only omitting it), and `link`/`starting`
// are explicitly set back to `undefined` below once a worker exits or finishes starting.
type Slot = {
  link?: WorkerLink | undefined
  /** Adopted socket currently passing the private initializer, before it becomes publicly live. */
  initializingLink?: WorkerLink | undefined
  child?: ChildProcess
  token: string
  sessionKey: string
  /** Business sessions currently multiplexed through this process. */
  sessions: Set<string>
  channels: Map<string, WorkerSessionChannel>
  generation: WorkerGeneration
  /** Resource lifecycle workers have no Host and cannot receive extension activation commands. */
  resourceControl: boolean
  lastUsed: number
  starting?: Promise<WorkerLink> | undefined
  failStarting?: ((error: Error) => void) | undefined
  startupTimer?: ReturnType<typeof setTimeout> | undefined
  /** Settles after process exit recovery has classified this generation's durable turn. */
  exitRecovery?: Promise<void> | undefined
  /** Intentional idle/shutdown retirement must not count toward the crash quarantine breaker. */
  intentionalExit?: boolean
}

/**
 * One `@shared` Host-bearing process plus isolated resource-control processes. A
 * spawned worker connects back on `workersSocketPath`, announces itself with a `hello` bearing the
 * token this pool minted for it, then waits on fd 3 for the start gate this pool writes once the
 * token is matched and the profile hash checked - see worker/main.ts for the other half of that
 * handshake. `crashed()` runs a 5-minute-window / 3-strikes breaker with capped exponential backoff
 * between strikes, matching the daemon spec's §5.2 crash policy.
 */
export class WorkerPool {
  /** The bundled application's proof key for this run, sent over IPC to the shared session worker only. */
  readonly bundledAppKey = randomBytes(32).toString('hex')
  private readonly slots = new Map<string, Slot>()
  private readonly pendingByToken = new Map<string, (link: WorkerLink) => void>()
  private readonly crashes = new Map<string, number[]>()
  private readonly quarantined = new Set<string>()
  private readonly backoffUntil = new Map<string, number>()
  private readonly acquisitions = new Map<
    string,
    { resourceControl: boolean; promise: Promise<WorkerLink> }
  >()
  private readonly bootFailures = new WorkerBootFailures()
  private runtimeTargetDigest: string | undefined
  private stopping = false
  private nextGeneration = 1
  private activationOperation: string | undefined
  private initializeLink:
    | ((input: { sessionKey: string; generation: WorkerGeneration; link: WorkerLink }) => Promise<void>)
    | undefined
  private workerExit:
    | ((input: { sessionKey: string; generation: WorkerGeneration }) => void | Promise<void>)
    | undefined

  constructor(
    private readonly o: {
      config: DaemonConfig
      profile: ResolvedProfile
      profileFile: string
      /** Daemon-authored resource inputs copied privately to new worker generations. */
      resourceBootstrap?: ResourceWorkerBootstrapConfiguration
      spawn?: typeof nodeSpawn
      execPath?: string
      execArgv?: string[]
      workerEntry: string
      clock: () => number
      onEvent: (sessionKey: string, e: EventEnvelope) => void | Promise<void>
      /** Live streamed text, only from the worker that currently hosts the session. */
      onPreview?: (sessionKey: string, update: PreviewUpdate) => void
      /** Advisory profile invalidation from the authenticated shared business worker. */
      onDecisionsChanged?: (
        detail: Extract<import('@agnes/protocol').DaemonNotice, { kind: 'decisions_changed' }>['detail'],
      ) => void
      /** Safe live resource observations are fenced by the resource adapter's active worker key. */
      onResourceStatus?: (input: { sessionKey: string; serverId: string; status: McpStatus }) => void
      /** `shared`: the frame came over the claimed, live shared session worker link. */
      onRequest: (key: string, f: RequestFrame, signal: AbortSignal, shared: boolean) => Promise<unknown>
      onLog?: (input: {
        sessionKey: string
        level: 'debug' | 'info' | 'warn' | 'error'
        message: string
        traceId?: string
        spanId?: string
      }) => void
      onRuntimeLog?: (record: unknown) => void
      onLifecycle?: (phase: 'start' | 'stop' | 'restart', id: string) => void
      onSessionFailure?: (sessionKey: string, error: unknown) => void
      runtimeDelivery?: CompositeRuntimeDelivery
      notices: NoticeEmitter
      /** Called synchronously before a worker is accepted. A rejected observer rejects the candidate. */
      onResources?: (input: {
        sessionKey: string
        workerKind: 'session' | 'service'
        report: ResourceWorkerReport
      }) => Promise<void> | void
    },
  ) {}

  /** `workers.sock`'s connection handler: a worker connects before this pool knows which acquire()
   *  it belongs to, so it is claimed by the token its `hello` carries. `key` is captured off that
   *  same `hello`, not off the first `event` frame - an `onRequest` (permission ask) can in
   *  principle arrive before any event has been tailed, and routing it with an empty session key
   *  would misroute it. */
  adopt(socket: Duplex): void {
    let workerKey = ''
    let generation = 0
    let claimed = false
    const sharedLink = () => claimed && link.alive && workerKey === '@shared'
    const link = new WorkerLink(socket, {
      onEvent: (k, e) => this.o.onEvent(k, e),
      onPreview: (k, update) => {
        if (this.hosts(link, k)) this.o.onPreview?.(k, update)
      },
      onDecisionsChanged: (detail) => sharedLink() && this.o.onDecisionsChanged?.(detail),
      onResourceStatus: (serverId, status) =>
        this.o.onResourceStatus?.({ sessionKey: workerKey, serverId, status }),
      // A worker can send before its hello is claimed (a service starting with the Host); wait for it.
      onRequest: (f, signal) => admitted.then(() => this.o.onRequest(f.sessionKey, f, signal, sharedLink())),
      onLog: (sessionKey, level, message, correlation) =>
        this.o.onLog?.({ sessionKey, level, message, ...correlation }),
      onActivity: (sessionKey) => this.touch(sessionKey),
      onSessionFailure: (sessionKey, error) => {
        // No notice here: the protocol has no kind for a session-scoped interruption, and the
        // registry reopens a watched session on its own, so attached clients see a reconnect.
        this.retire([sessionKey], 'session-projection-failed')
        this.o.onSessionFailure?.(sessionKey, error)
      },
      onRuntimeFrame: (frame) => {
        this.o.runtimeDelivery?.handleWorkerFrame(generation, frame)
      },
    })
    const admitted = link.hello.then(async (h) => {
      generation = workerGeneration(h.workerGeneration)
      workerKey = h.workerKey
      const claim = this.pendingByToken.get(h.token)
      if (!claim) {
        link.close('unknown token')
        return
      }
      this.pendingByToken.delete(h.token)
      if (h.resources) {
        const observation = resourceWorkerObservation(h)
        if (!observation) {
          link.close('invalid resource bootstrap report')
          return
        }
        try {
          await this.o.onResources?.({
            sessionKey: h.workerKey,
            ...observation,
          })
        } catch {
          link.close('resource bootstrap observation rejected')
          return
        }
      }
      claimed = true
      claim(link)
    })
  }

  async acquire(
    sessionKey: string,
    opts?: SessionWorkerAcquireOptions & { kind?: 'session'; resourceControl?: false },
  ): Promise<WorkerSessionChannel>
  async acquire(sessionKey: string, opts: ResourceControlWorkerAcquireOptions): Promise<WorkerLink>
  async acquire(
    sessionKey: string,
    opts: WorkerAcquireOptions = {},
  ): Promise<WorkerLink | WorkerSessionChannel> {
    if (opts.kind === 'service') {
      if (opts.resourceControl !== true)
        throw new Error('service workers are reserved for resource-control helpers')
      if (sessionKey === '@shared')
        throw new Error('resource-control helpers cannot use the shared business worker key')
      return this.acquireWorker(sessionKey, opts)
    }
    assertWorkspaceBindingEnvelope(opts.binding)
    const link = await this.acquireWorker('@shared', { ...opts, kind: 'session' })
    const slot = this.slots.get('@shared')
    if (!slot) throw new Error('shared worker slot disappeared')
    const existing = slot.channels.get(sessionKey)
    if (existing?.alive) {
      if (opts.outwardCommandRules && !existing.outwardCommandRules)
        throw rpcError('CAPABILITY_DENIED', { reason: 'OUTWARD_COMMAND_RULES_OFF', sessionId: sessionKey })
      return existing
    }
    const channel: WorkerSessionChannel = link.session(
      sessionKey,
      {
        binding: opts.binding,
        ...(opts.preset ? { preset: opts.preset } : {}),
        ...(opts.permission ? { permission: opts.permission } : {}),
        ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
        ...(opts.agentDigest !== undefined ? { agentDigest: opts.agentDigest } : {}),
        ...(opts.bundles !== undefined ? { bundles: opts.bundles } : {}),
        ...(opts.systemPromptAppend !== undefined ? { systemPromptAppend: opts.systemPromptAppend } : {}),
        ...(opts.loop ? { loop: opts.loop } : {}),
        ...(opts.resume ? { resume: true } : {}),
        ...(opts.parent ? { parent: opts.parent } : {}),
        ...(opts.outwardCommandRules ? { outwardCommandRules: true as const } : {}),
      },
      () => {
        if (slot.channels.get(sessionKey) !== channel) return
        slot.channels.delete(sessionKey)
        slot.sessions.delete(sessionKey)
      },
      opts.onHistoryProgress,
      opts.historySignal,
    )
    slot.channels.set(sessionKey, channel)
    try {
      await channel.hello
      slot.sessions.add(sessionKey)
      return channel
    } catch (error) {
      if (slot.channels.get(sessionKey) === channel) slot.channels.delete(sessionKey)
      throw error
    }
  }

  private acquireWorker(workerKey: string, opts: WorkerAcquireOptions): Promise<WorkerLink> {
    const existing = this.acquisitions.get(workerKey)
    if (existing) {
      if (existing.resourceControl !== (opts.resourceControl === true))
        return Promise.reject(new Error(`worker ${workerKey} already exists with a different worker kind`))
      return existing.promise
    }
    // Own the complete admission/backoff/exit wait, not just the hello handshake.
    const promise = Promise.resolve()
      .then(() => this.startWorker(workerKey, opts))
      .finally(() => {
        if (this.acquisitions.get(workerKey)?.promise === promise) this.acquisitions.delete(workerKey)
      })
    this.acquisitions.set(workerKey, { resourceControl: opts.resourceControl === true, promise })
    return promise
  }

  private async startWorker(workerKey: string, opts: WorkerAcquireOptions): Promise<WorkerLink> {
    const assertAdmission = (): void => {
      if (this.stopping) throw new Error('worker pool is shutting down')
      if (this.activationOperation)
        throw rpcError('OVERLOADED', {
          retryAfterMs: 1000,
          reason: 'activation-in-progress',
          operationId: this.activationOperation,
        })
      const blocked = this.bootFailures.blocked(workerKey)
      if (blocked) throw blocked
      if (this.quarantined.has(workerKey)) throw new Error(`worker ${workerKey} is quarantined`)
    }
    assertAdmission()
    const cur = this.slots.get(workerKey)
    const requestedResourceControl = opts.resourceControl === true
    if ((cur?.link?.alive || cur?.starting) && cur.resourceControl !== requestedResourceControl)
      throw new Error(`worker ${workerKey} already exists with a different worker kind`)
    if (cur?.link?.alive) {
      cur.lastUsed = this.o.clock()
      return cur.link
    }
    if (cur?.starting) return cur.starting
    if (cur?.child?.exitCode === null && cur.child.signalCode === null) {
      await new Promise<void>((resolve) => cur.child?.once('exit', () => resolve()))
      await cur.exitRecovery
      return this.startWorker(workerKey, opts)
    }
    if (cur?.exitRecovery) {
      await cur.exitRecovery
      if (this.slots.get(workerKey) === cur) this.slots.delete(workerKey)
      return this.startWorker(workerKey, opts)
    }
    const until = this.backoffUntil.get(workerKey) ?? 0
    if (until > this.o.clock()) await new Promise((r) => setTimeout(r, until - this.o.clock()))
    assertAdmission()
    // Another caller may have already (re)inserted a live or starting slot for this worker key
    // while this call was backing off. Fall back onto that slot instead of spawning a second
    // process and silently overwriting it (a slot left behind by a startup failure that never
    // reached `link`/`starting` is still fair game to retry over, same as the checks above).
    const raced = this.slots.get(workerKey)
    if (raced?.link?.alive || raced?.starting) return this.startWorker(workerKey, opts)
    const selected = { profile: this.o.profile, profileFile: this.o.profileFile }
    // Activation may have frozen membership while admission was in progress; re-check before
    // inserting the slot so waitForStarting cannot miss a late old-revision worker.
    assertAdmission()
    const live = [...this.slots.values()].filter((s) => s.link?.alive).length
    if (live >= this.o.config.limits.maxWorkers) throw rpcError('OVERLOADED', { retryAfterMs: 1000 })

    if (this.crashes.has(workerKey)) {
      try {
        this.o.onLifecycle?.('restart', workerKey)
      } catch {
        /* passive observer */
      }
    }
    const token = randomBytes(32).toString('hex')
    const generation = workerGeneration(this.nextGeneration)
    this.nextGeneration = generation + 1
    const slot: Slot = {
      token,
      sessionKey: workerKey,
      sessions: new Set(),
      channels: new Map(),
      generation,
      resourceControl: opts.resourceControl === true,
      lastUsed: this.o.clock(),
    }
    slot.starting = new Promise<WorkerLink>((resolve, reject) => {
      let child: ChildProcess | undefined
      let startupFinished = false
      let helloReceived = false
      const bootFailure = this.bootFailures.start(workerKey)
      // Set from the moment a runtime target is offered until the worker proves it can run it.
      let bootOffer: RuntimeBootDelivery | undefined
      const failStarting = (error: Error): void => {
        if (startupFinished) return
        startupFinished = true
        this.o.onRuntimeLog?.({ kind: 'worker.start_failed', detail: { code: bootFailure.code } })
        if (!helloReceived && !this.stopping) bootFailure.record()
        // A start that dies on the very target it was given says something about that target, not
        // about the worker; only then is the exit expected rather than a crash to count.
        // Operator shutdown cancels admission; it says nothing about whether the target can boot.
        if (
          !this.stopping &&
          bootOffer &&
          this.o.runtimeDelivery?.recordBootFailure(slot.generation, bootOffer, error)
        )
          slot.intentionalExit = true
        bootOffer = undefined
        this.pendingByToken.delete(token)
        slot.initializingLink?.close('worker startup failed')
        slot.initializingLink = undefined
        if (slot.startupTimer !== undefined) clearTimeout(slot.startupTimer)
        slot.startupTimer = undefined
        if (child?.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        reject(bootFailure.failure(error))
      }
      slot.failStarting = failStarting
      const timer = setTimeout(() => {
        failStarting(
          new Error(`worker ${workerKey} did not hello within ${this.o.config.limits.workerStartupMs} ms`),
        )
      }, this.o.config.limits.workerStartupMs)
      slot.startupTimer = timer
      this.pendingByToken.set(token, (link) => {
        if (startupFinished) {
          link.close('startup already failed')
          return
        }
        helloReceived = true
        clearTimeout(timer)
        slot.startupTimer = undefined
        slot.initializingLink = link
        void link.hello.then(async (h) => {
          if (startupFinished) {
            link.close('startup already failed')
            return
          }
          if (h.profileHash !== selected.profile.hash) {
            link.close('profile hash mismatch')
            failStarting(new Error('profile hash mismatch'))
            return
          }
          if (h.workerGeneration !== slot.generation) {
            link.close('worker generation mismatch')
            failStarting(new Error('worker generation mismatch'))
            return
          }
          if (h.workerKey !== workerKey) {
            link.close('worker key mismatch')
            failStarting(new Error('worker key mismatch'))
            return
          }
          if (h.workerKind !== (opts.kind ?? 'session')) {
            link.close('worker kind mismatch')
            failStarting(new Error('worker kind mismatch'))
            return
          }
          // A verified hello ends the pre-hello failure streak, even if admission later fails.
          this.bootFailures.succeeded(workerKey)
          // The bundled-app key goes over IPC to the verified shared session worker, never into an environment.
          if (workerKey === '@shared' && (opts.kind ?? 'session') === 'session')
            child?.send?.(bundledAppKeyMessage(this.bundledAppKey), () => undefined)
          try {
            await this.initializeLink?.({ sessionKey: workerKey, generation: slot.generation, link })
          } catch (error) {
            link.close('worker activation initialization failed')
            failStarting(
              new Error(
                `worker ${workerKey} activation initialization failed: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
              ),
            )
            return
          }
          const boot =
            workerKey === '@shared' && (opts.kind ?? 'session') === 'session'
              ? this.o.runtimeDelivery?.bootFor(slot.generation)
              : undefined
          if (boot && this.o.runtimeDelivery) {
            const admission = this.o.runtimeDelivery.beginBoot(slot.generation, boot)
            bootOffer = boot
            link.offerRuntimeTarget(boot.artifact)
            const remaining = Math.max(1, this.o.config.limits.workerStartupMs)
            const timeout = new Promise<never>((_, reject) => {
              setTimeout(
                () => reject(new Error(`worker ${workerKey} did not boot_ready within ${remaining} ms`)),
                remaining,
              ).unref()
            })
            try {
              await Promise.race([admission.whenReady(), timeout])
            } catch (error) {
              link.close('runtime boot admission failed')
              failStarting(error instanceof Error ? error : new Error(String(error)))
              return
            }
            if (!admission.ready) {
              link.close('runtime boot admission failed')
              failStarting(new Error(`worker ${workerKey} runtime boot was not admitted`))
              return
            }
            bootOffer = undefined
            const desired = this.o.runtimeDelivery.desiredAfterBoot(boot)
            if (desired) link.offerRuntimeTarget(desired)
          }
          // `.end()` right after the write, not left open: worker/main.ts's gate is an
          // `fs.createReadStream` on this pipe's other end, and a raw-fd read stream keeps a read
          // pending until it sees EOF - as long as this side stays open, that pending read outlives
          // `.once('data', ...)`'s listener removal and blocks the worker's own `process.exit()` from
          // ever completing (reverse-verified with a standalone probe: an unclosed gate pipe hangs a
          // real child process's exit indefinitely; closing this end after the write lets it exit
          // immediately). One write is this gate's whole contract, so there is nothing else to send.
          const gate = spawnedChild.stdio[3] as Writable | null | undefined
          // A worker that exits before reading the gate resets the pipe on Linux (ECONNRESET). Its
          // exit is handled on its own; unheard, the stream error would crash the daemon.
          gate?.on('error', () => undefined).end('start\n')
          slot.link = link
          link.onExit(() => {
            this.o.runtimeDelivery?.workerExited(slot.generation)
            if (slot.link === link) slot.link = undefined
            if (!startupFinished) failStarting(new Error(`worker ${workerKey} link closed during startup`))
          })
          if (!link.alive) return
          slot.initializingLink = undefined
          startupFinished = true
          try {
            this.o.onLifecycle?.('start', `${workerKey}:${generation}`)
          } catch {
            /* passive observer */
          }
          resolve(link)
        })
      })
      try {
        const supervisorStartId = this.o.config.workersSocketPath.startsWith('\\\\.\\pipe\\')
          ? windowsProcessStartTimeSync(process.pid)
          : undefined
        if (supervisorStartId === null) throw new Error('Supervisor process identity unavailable')
        child = (this.o.spawn ?? nodeSpawn)(
          this.o.execPath ?? process.execPath,
          [...withNodeMemoryFlags(this.o.execArgv), this.o.workerEntry],
          workerSpawnOptions(this.o, {
            ...process.env,
            ...(this.o.config.home !== undefined ? { AGH_HOME: this.o.config.home } : {}),
            AGNES_WORKER_TOKEN: token,
            AGNES_SUPERVISOR_SOCKET: this.o.config.workersSocketPath,
            AGNES_SUPERVISOR_PID: supervisorStartId ? String(process.pid) : undefined,
            AGNES_SUPERVISOR_START_ID: supervisorStartId,
            AGNES_WORKER_KEY: workerKey,
            AGNES_WORKER_KIND: opts.kind ?? 'session',
            ...(workerKey === '@shared' && (opts.kind ?? 'session') === 'session'
              ? (() => {
                  const boot = this.o.runtimeDelivery?.bootFor(generation)
                  return boot ? { AGNES_RUNTIME_BOOT_SOURCE: boot.source } : {}
                })()
              : {}),
            ...resourceWorkerEnvironment(opts, this.o.resourceBootstrap),
            AGNES_WORKER_GENERATION: String(generation),
            AGNES_GATE_FD: '3',
            AGNES_PROFILE_FILE: selected.profileFile,
            // The shared business worker multiplexes unrelated workspaces. Explicitly clear an
            // inherited value so its process-wide Host cannot be pinned to the first session cwd.
            AGNES_WORKER_ROOT: opts.kind === 'service' && opts.cwd ? opts.cwd : undefined,
          }),
        )
      } catch (error) {
        failStarting(
          new Error(
            `worker ${workerKey} failed to spawn: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
        return
      }
      if (!child) {
        failStarting(new Error(`worker ${workerKey} failed to spawn: process handle unavailable`))
        return
      }
      const spawnedChild = child
      const stderr = workerStderrEvidence()
      spawnedChild.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))
      slot.child = spawnedChild
      spawnedChild.on('message', (message: unknown) => {
        if (startupFinished || slot.initializingLink || !message || typeof message !== 'object') return
        bootFailure.observe(message)
      })
      spawnedChild.once('error', (error) => {
        if (spawnedChild.pid === undefined && slot.child === spawnedChild) delete slot.child
        if (!slot.link)
          failStarting(
            new Error(
              `worker ${workerKey} failed to spawn: ${error instanceof Error ? error.message : String(error)}`,
            ),
          )
      })
      // A worker that exits before hello is a bounded startup failure, not a live-worker crash.
      // Reject immediately so callers do not wait for the full startup deadline and remove the
      // token before a late socket connection can claim a failed generation.
      spawnedChild.once('exit', (code, signal) => {
        this.o.onRuntimeLog?.({
          kind: 'worker.exited',
          detail: { pid: spawnedChild.pid, exitCode: code, signal },
        })
        const stderrFacts = stderr.snapshot()
        if (stderrFacts.bytes) this.o.onRuntimeLog?.({ kind: 'worker.stderr', detail: stderrFacts })
        try {
          this.o.onLifecycle?.('stop', `${workerKey}:${generation}`)
        } catch {
          /* passive observer */
        }
        if (startupFinished && helloReceived) {
          slot.link = undefined
          if (!slot.intentionalExit) this.crashed(workerKey)
          slot.exitRecovery = Promise.resolve()
            .then(async () => {
              const keys = slot.sessions.size > 0 ? [...slot.sessions] : [workerKey]
              await Promise.allSettled(
                keys.map((sessionKey) => this.workerExit?.({ sessionKey, generation: slot.generation })),
              )
            })
            .then(
              () => undefined,
              () => undefined,
            )
          return
        }
        failStarting(
          new Error(
            `worker ${workerKey} exited before hello${bootFailure.code ? `: ${bootFailure.code}` : ''} (${code === null ? 'signal' : `code ${code}`}${signal ? `, ${signal}` : ''})`,
          ),
        )
      })
    }).finally(() => {
      slot.starting = undefined
      slot.failStarting = undefined
      slot.startupTimer = undefined
    })
    this.slots.set(workerKey, slot)
    return slot.starting
  }

  acquireSharedWorker(): Promise<WorkerLink> {
    return this.acquireWorker('@shared', { kind: 'session' })
  }

  /** Explicit retry, also used after configuration or package inputs change. */
  retryWorkerBoot(): void {
    this.bootFailures.reset()
  }

  onBootRetry(listener: () => void): () => void {
    return this.bootFailures.onReset(listener)
  }

  noteRuntimeTarget(digest: string): void {
    if (digest === this.runtimeTargetDigest) return
    this.runtimeTargetDigest = digest
    this.retryWorkerBoot()
  }

  /** Whether `link` is the live worker that currently carries `sessionKey`'s channel. */
  private hosts(link: WorkerLink, sessionKey: string): boolean {
    for (const slot of this.slots.values())
      if (slot.link === link && slot.channels.has(sessionKey)) return true
    return false
  }

  /** Compensates a fork whose child was adopted by the shared worker but whose daemon-side open
   *  failed before a registry entry could own its session channel. */
  async closeHostedSession(sessionKey: string, reason: string): Promise<void> {
    const slot = this.slots.get('@shared')
    const channel = slot?.channels.get(sessionKey)
    if (channel) {
      await channel.closeSession(reason)
      return
    }
    if (slot?.link?.alive) await slot.link.closeSession(sessionKey, reason)
  }

  /** Apply a new default for workers acquired after this point. Live links retain their snapshot. */
  reloadProfile(selected: WorkerProfile): void {
    if (selected.profile.hash !== this.o.profile.hash) this.retryWorkerBoot()
    this.o.profile = selected.profile
    this.o.profileFile = selected.profileFile
  }

  /** Update the live shared Host, including a worker that started during preparation. */
  async applyModelProfile(selected: WorkerProfile): Promise<void> {
    for (;;) {
      const slot = this.slots.get('@shared')
      if (slot?.starting) {
        await slot.starting
        continue
      }
      const link = slot?.link
      if (link?.alive) {
        const applied = await link.command('configuration.apply', { profile: selected.profile })
        if (
          !applied ||
          typeof applied !== 'object' ||
          !('profileHash' in applied) ||
          applied.profileHash !== selected.profile.hash
        )
          throw new Error('worker did not confirm the model configuration')
        if (this.slots.get('@shared')?.link !== link || !link.alive) continue
      }
      // No asynchronous gap between checking membership and changing future startup input.
      this.reloadProfile(selected)
      return
    }
  }

  /** Install the active plugin revision before a newly acquired worker is released to callers. */
  setLinkInitializer(
    initialize: (input: {
      sessionKey: string
      generation: WorkerGeneration
      link: WorkerLink
    }) => Promise<void>,
  ): void {
    if (this.initializeLink) throw new Error('worker link initializer is already configured')
    this.initializeLink = initialize
  }

  /** Observe a fully exited worker, after it can no longer execute against a retained revision. */
  setWorkerExitHandler(
    handler: (input: { sessionKey: string; generation: WorkerGeneration }) => void | Promise<void>,
  ): void {
    if (this.workerExit) throw new Error('worker exit handler is already configured')
    this.workerExit = handler
  }

  /** Freeze worker membership for a profile activation publish window. */
  beginActivation(operationId: string): void {
    if (!operationId) throw new Error('activation operation id is required')
    if (this.activationOperation && this.activationOperation !== operationId)
      throw new Error(`worker activation already in progress: ${this.activationOperation}`)
    this.activationOperation = operationId
  }

  endActivation(operationId: string): void {
    if (this.activationOperation !== operationId) throw new Error('worker activation ownership changed')
    this.activationOperation = undefined
  }

  /** After beginActivation prevents new starts, wait for already-admitted handshakes to either
   * become live or fail so the publisher can enumerate a closed worker set. */
  async waitForStarting(): Promise<void> {
    const starting = [...this.slots.values()].flatMap((slot) => (slot.starting ? [slot.starting] : []))
    const settled = await Promise.allSettled(starting)
    const failed = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  /** Used by configuration activation to reject a default change while a worker is still live. */
  hasActivity(): boolean {
    return [...this.slots.values()].some((slot) => slot.link?.alive || slot.starting !== undefined)
  }

  /** Resource-control helpers must not block provider setup; only Host-bearing workers do. */
  hasHostActivity(workerKey?: string): boolean {
    const slots = workerKey === undefined ? [...this.slots.values()] : [this.slots.get(workerKey)]
    return slots.some(
      (slot) => slot && !slot.resourceControl && (slot.link?.alive || slot.starting !== undefined),
    )
  }

  /** Includes retiring/exiting Host-bearing child processes after their IPC link closes. */
  hasLiveHostProcess(workerKey?: string): boolean {
    if (this.hasHostActivity(workerKey)) return true
    const slots = workerKey === undefined ? [...this.slots.values()] : [this.slots.get(workerKey)]
    return slots.some((slot) => Boolean(slot && !slot.resourceControl && isWorkerChildAlive(slot.child)))
  }

  isQuarantined(workerKey: string): boolean {
    return this.quarantined.has(workerKey)
  }

  resetSessionRequests(sessionKey: string): void {
    for (const slot of this.slots.values()) slot.link?.resetSessionRequests(sessionKey)
  }

  revokeSessionRequests(sessionKey: string): void {
    for (const slot of this.slots.values()) slot.link?.revokeSessionRequests(sessionKey)
  }

  /** Test-only equivalent of an idle eviction, for the one worker key idle eviction never touches:
   *  forces a live '@shared' link closed so a caller can verify a session recovers against the
   *  replacement the shared-worker keeper spins up. Returns whether a live link was closed. */
  retireSharedWorkerNow(): boolean {
    const slot = this.slots.get('@shared')
    if (!slot?.link?.alive) return false
    slot.intentionalExit = true
    slot.link.close('test-retire')
    return true
  }

  /** 5-minute rolling window, 3 strikes: the third qualifying crash quarantines the session (no more
   *  auto-restarts until an operator intervenes); the first two back off the next `acquire()` with
   *  capped exponential delay (1s, 2s, ... up to 30s) instead of restarting immediately. */
  crashed(sessionKey: string): 'restart' | 'quarantined' {
    const now = this.o.clock()
    const times = [...(this.crashes.get(sessionKey) ?? []).filter((t) => now - t < 5 * 60_000), now]
    this.crashes.set(sessionKey, times)
    // The shared worker is the one business process: quarantining it would stop the daemon doing
    // anything at all. It keeps backing off instead, and the shared-worker keeper retries it.
    if (times.length >= 3 && sessionKey !== '@shared') {
      this.quarantined.add(sessionKey)
      this.o.notices.emit('worker_quarantined', { sessionId: sessionKey, detail: { crashes: times.length } })
      return 'quarantined'
    }
    this.backoffUntil.set(sessionKey, now + Math.min(30_000, 1000 * 2 ** (times.length - 1)))
    this.o.notices.emit('worker_crashed', { sessionId: sessionKey, detail: { crashes: times.length } })
    return 'restart'
  }

  evictIdle(now: number, busy: (sessionKey: string) => boolean): number {
    if (this.activationOperation) return 0
    let n = 0
    for (const [k, s] of this.slots)
      if (
        // Kept up from daemon start for MCP connections and Skill scans, not just for sessions.
        k !== '@shared' &&
        s.link?.alive &&
        [...s.sessions].every((sessionKey) => !busy(sessionKey)) &&
        !busy(k) &&
        now - s.lastUsed > this.o.config.limits.workerIdleEvictMs
      ) {
        s.intentionalExit = true
        s.link.close('idle')
        n++
      }
    return n
  }

  touch(sessionKey: string): void {
    const s = this.slots.get(sessionKey) ?? this.slots.get('@shared')
    if (s) s.lastUsed = this.o.clock()
  }

  links(): Array<{ sessionKey: string; generation: WorkerGeneration; link: WorkerLink }> {
    return [...this.slots.values()]
      .filter((s) => s.link?.alive)
      .map((s) => ({ sessionKey: s.sessionKey, generation: s.generation, link: s.link as WorkerLink }))
  }

  businessWorker(): { workerKey: '@shared'; generation: WorkerGeneration; link: WorkerLink } | undefined {
    const slot = this.slots.get('@shared')
    if (!slot?.link?.alive || slot.resourceControl) return undefined
    return { workerKey: '@shared', generation: slot.generation, link: slot.link }
  }

  retireWorker(reason: string): void {
    const slot = this.slots.get('@shared')
    if (!slot?.link?.alive) return
    slot.intentionalExit = true
    slot.link.close(reason)
  }

  /** Live workers that own a Host and can participate in package extension activation. */
  activationLinks(): Array<{ sessionKey: string; generation: WorkerGeneration; link: WorkerLink }> {
    const shared = this.slots.get('@shared')
    if (!shared?.link?.alive || shared.resourceControl) return []
    return [{ sessionKey: '@shared', generation: shared.generation, link: shared.link }]
  }

  /** Confirm that a dead link's owning process can no longer execute plugin code. */
  async waitForGenerationExit(
    sessionKey: string,
    generation: WorkerGeneration,
    timeoutMs: number,
  ): Promise<boolean> {
    const slot = this.slots.get(sessionKey)
    if (!slot || slot.generation !== generation) return true
    return waitForWorkerExit(slot.child, timeoutMs)
  }

  /**
   * Retire selected generations after a durable resource snapshot changes. A replacement is always
   * acquired later from the new snapshot; this method never reports a candidate as live before its
   * normal hello/profile gate succeeds. Callers keep an old worker until their own candidate gate
   * has accepted, so this is deliberately a narrow destructive primitive rather than activation.
   */
  retire(sessionKeys: readonly string[], reason = 'resource-snapshot-reload'): void {
    for (const key of sessionKeys) {
      const direct = this.slots.get(key)
      if (direct && key !== '@shared') {
        direct.intentionalExit = true
        direct.link?.close(reason)
        continue
      }
      const slot = this.slots.get('@shared')
      const channel = slot?.channels.get(key)
      if (!slot || !channel) continue
      slot.channels.delete(key)
      slot.sessions.delete(key)
      void channel.closeSession(reason).catch(bestEffort(this.o.onRuntimeLog, 'worker-session-retire'))
    }
  }

  async closeAll(graceMs: number): Promise<void> {
    this.stopping = true
    this.cancelStarting()
    const live = this.links()
    for (const { sessionKey, link } of live) {
      const slot = this.slots.get(sessionKey)
      if (slot) slot.intentionalExit = true
      link.close('shutdown')
    }
    const deadline = Date.now() + graceMs
    while (this.hasLiveChildren() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    if (this.hasLiveChildren()) throw new Error(`workers did not close within ${graceMs} ms`)
    await this.waitForExitRecovery()
  }

  /** Wait until every owned process has exited and its durable generation recovery has settled. */
  async waitForExitRecovery(): Promise<void> {
    await Promise.all(
      [...this.slots.values()].map(async (slot) => {
        await waitForWorkerExit(slot.child)
        // The pool's exit listener is registered before this waiter, so it has assigned
        // exitRecovery by the time the promise above resolves.
        await slot.exitRecovery
      }),
    )
  }

  /** Force-terminates every child still owned by the pool, including one still in startup. */
  killAll(): void {
    this.stopping = true
    this.cancelStarting()
    for (const slot of this.slots.values())
      if (slot.child?.exitCode === null && slot.child.signalCode === null) slot.child.kill('SIGKILL')
  }

  /**
   * Fail closed after an activation decision whose durable outcome cannot be recovered. Every
   * adopted link becomes unusable synchronously, before process-exit delivery can lag behind.
   */
  failStop(reason: string): void {
    this.stopping = true
    this.cancelStarting()
    for (const slot of this.slots.values()) {
      slot.intentionalExit = true
      slot.initializingLink?.close(reason)
      slot.initializingLink = undefined
      slot.link?.close(reason)
      if (slot.child?.exitCode === null && slot.child.signalCode === null) slot.child.kill('SIGKILL')
    }
  }

  private cancelStarting(): void {
    for (const slot of this.slots.values()) {
      if (!slot.starting) continue
      slot.intentionalExit = true
      slot.failStarting?.(new Error('worker pool shut down during startup'))
    }
  }

  private hasLiveChildren(): boolean {
    return [...this.slots.values()].some((slot) => isWorkerChildAlive(slot.child))
  }
}
