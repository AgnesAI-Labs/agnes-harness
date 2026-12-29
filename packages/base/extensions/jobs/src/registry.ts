/// <reference lib="es2024.promise" />
import { randomUUID } from 'node:crypto'
import { resolve as resolvePath } from 'node:path'
import type { ProcessOutput, SandboxProcess, SessionChildJobs, ToolContext } from '@agnes/extension-api'
import { SHELL_STDIN_SENTINEL } from '@agnes/extension-api'
import {
  type ChildJobListing,
  collectBoundedJobs,
  type ExtendedChildJobsPort,
  isReadOnlyChildListing,
  pruneReclaimedChildren,
  resolveChildJobsPort,
  type ShellJobView,
  stopChildJob,
  upsertChildProjection,
} from './child-jobs.js'
import { copy, copySummary, type Job, JobCapacity, jobFacts, jobView, outputPage } from './job-record.js'
import { KeptJobs, stopJob } from './kept-jobs.js'
import { legacyProcess } from './legacy-process.js'
import { OutputCapture } from './output-capture.js'
import { OutputCursors, outputPosition } from './output-cursor.js'
import {
  oneShotArgvs,
  oneShotScript,
  openInstalled,
  PersistentShell,
  type PersistentShellName,
  type ShellName,
  shellArgv,
  typedArgvs,
} from './persistent-shell.js'
import { PtyInteraction } from './pty-interaction.js'

export type { JobFacts } from './job-record.js'
export type { ShellJobView }
export type ProcessJobContext = Pick<ToolContext, 'session' | 'cwd' | 'signal' | 'fs'> & {
  sandbox: Pick<ToolContext['sandbox'], 'openProcess'> | ToolContext['sandbox']
}
export type JobOwner = Pick<ToolContext, 'session'>
const MAX_JOBS = 128
/**
 * A persistent shell with no command running, or a terminal nobody has written to, read or heard
 * from, is closed after these. Both otherwise keep a process alive for the whole daemon lifetime and
 * stop their session from hibernating. Background commands are never closed this way.
 */
export const SHELL_IDLE_MS = 30 * 60_000
export const TERMINAL_IDLE_MS = 2 * 60 * 60_000
const IDLE_SWEEP_MS = 60_000
/** How long a command's shell may take to exit after reporting its own code. */
const FOREGROUND_SETTLE_MS = 100
/** How long a shell that said it is exiting is waited for: the Host lets go of held output after 1 s. */
const EXITING_SETTLE_MS = 1_500
const owner = (ctx: JobOwner) => `${ctx.session.key}\0${ctx.session.lane}`
/** One owner-scoped registry for every executable kind. Handles live until session/provider shutdown. */
export class ShellJobs {
  private readonly cursors = new OutputCursors()
  private readonly sessions = new Map<string, Map<string, Job>>()
  /** Direct controllable children, isolated from the 128-slot local process/terminal table. */
  private readonly directChildren = new Map<string, Map<string, Job>>()
  /** Read-only descendant and ambiguous child projections, strictly isolated from kill and completions. */
  private readonly descendants = new Map<string, Map<string, Job>>()
  private readonly processes = new Map<string, SandboxProcess>()
  private readonly shells = new Map<string, PersistentShell>()
  private readonly capacity = new JobCapacity(MAX_JOBS)
  private readonly selecting = new Set<string>()
  private readonly preferred = new Map<string, string>()
  private readonly calls = new Map<string, string>()
  private readonly notifications = new Map<string, ShellJobView[]>()
  /** Per owner, the ended jobs the model has been told about, by a tool result or a notice. */
  private readonly told = new Map<string, Set<string>>()
  private readonly closing = new Set<string>()
  /** Closes under way, so a second one joins the first instead of stopping what that one keeps. */
  private readonly closes = new Map<string, Promise<void>>()
  /** Jobs an unattended turn listed as left running: session close lets them go (see KeptJobs). */
  readonly kept = new KeptJobs()
  /** Set where the Host was asked to leave its jobs running: session close lets every one it can go. */
  keepAll = false
  /** Per session and lane, whether the request behind its last shell call offered job_output, where known. */
  readonly outputOffered = new Map<string, boolean>()
  /** Set by the jobs extension where a container memory limit can be read: what the kernel killed at it. */
  oom?: import('./oom-notice.js').OomNotice
  /** Set with `oom`: the first line of each command's shell. */
  prelude?: string
  private readonly starting = new Map<string, Set<Promise<SandboxProcess>>>()
  private disposed = false
  private disposal: Promise<void> | undefined
  private sweeper: ReturnType<typeof setInterval> | undefined

  private assertOpen(key: string): void {
    if (this.disposed || this.closing.has(key)) throw new Error('session jobs are closing')
  }
  private mapFor(store: Map<string, Map<string, Job>>, ctx: JobOwner): Map<string, Job> {
    const key = owner(ctx)
    this.assertOpen(key)
    let jobs = store.get(key)
    if (!jobs) {
      jobs = new Map()
      store.set(key, jobs)
    }
    return jobs
  }
  private table(ctx: JobOwner): Map<string, Job> {
    return this.mapFor(this.sessions, ctx)
  }
  private createJob(
    ctx: JobOwner,
    view: ShellJobView,
    stop: () => Promise<void>,
    quiet = false,
    readOnly = false,
  ): Job {
    const done = Promise.withResolvers<ShellJobView>()
    const foreground = Promise.withResolvers<void>()
    const job: Job = {
      view,
      stop,
      ...(readOnly ? { readOnly: true } : {}),
      startedTurn: ctx.session.turn,
      startedAt: Date.now(),
      activeAt: Date.now(),
      capture: new OutputCapture(),
      position: outputPosition(),
      done: done.promise,
      foreground: foreground.promise,
      endForeground: (code) => {
        if (view.foregroundCode === undefined && view.code === null) view.foregroundCode = code
        foreground.resolve()
      },
      finish: (code) => {
        if (job.released || (view.status !== 'running' && view.status !== 'killed')) return
        if (view.code !== null) return
        view.code = code ?? -1
        job.endedAt = Date.now()
        if (view.status !== 'killed') view.status = code === 0 ? 'completed' : 'failed'
        if (!quiet) {
          const queue = this.notifications.get(owner(ctx)) ?? []
          queue.push({ ...view, stdout: '', stderr: '' })
          this.notifications.set(owner(ctx), queue.slice(-128))
        }
        done.resolve(copy(job))
        foreground.resolve()
      },
    }
    return job
  }
  private add(ctx: JobOwner, view: ShellJobView, stop: () => Promise<void>, quiet = false): Job {
    view.ownerSessionId = ctx.session.key
    const jobs = this.table(ctx)
    const evicted = this.capacity.evict(jobs)
    if (evicted) for (const [call, id] of this.calls) if (id === evicted) this.calls.delete(call)
    const job = this.createJob(ctx, view, stop, quiet)
    jobs.set(view.id, job)
    return job
  }
  private append(job: Job, chunk: ProcessOutput) {
    job.activeAt = Date.now()
    job.capture.append(job.view, job.position, chunk, job.activeAt - job.startedAt)
    job.pty?.output(chunk)
  }
  private watchIdle(): void {
    if (this.sweeper) return
    this.sweeper = setInterval(() => void this.closeIdle().catch(() => undefined), IDLE_SWEEP_MS)
    this.sweeper.unref?.()
  }
  /** Close persistent shells and terminals idle past their limit; stop watching when none remain. */
  async closeIdle(now = Date.now()): Promise<void> {
    let watched = false
    const idle: Job[] = []
    for (const jobs of this.sessions.values())
      for (const job of jobs.values()) {
        if (job.view.status !== 'running' || (job.view.kind !== 'shell-session' && job.view.kind !== 'pty'))
          continue
        watched = true
        const limit = job.view.kind === 'pty' ? TERMINAL_IDLE_MS : SHELL_IDLE_MS
        if (this.shells.get(job.view.id)?.busy || now - job.activeAt < limit) continue
        idle.push(job)
      }
    if (!watched) {
      clearInterval(this.sweeper)
      this.sweeper = undefined
    }
    await Promise.all(
      idle.map(async (job) => {
        job.view.status = 'killed'
        if (job.view.kind === 'shell-session')
          job.view.shellStateResetReason = 'interpreter idle limit reached'
        try {
          await job.stop()
          job.cleanupPending = false
          job.finish(-1)
        } catch {
          job.view.status = 'running'
        }
      }),
    )
  }
  private get(ctx: JobOwner, id: string): Job {
    const key = owner(ctx)
    const job =
      this.sessions.get(key)?.get(id) ??
      this.directChildren.get(key)?.get(id) ??
      this.descendants.get(key)?.get(id)
    if (!job) throw new Error('JOB_NOT_FOUND: job is not owned by this session/lane')
    return job
  }
  private async open(
    ctx: ProcessJobContext,
    argv: string[],
    cwd: string,
    pty?: { columns: number; rows: number },
    oneShotScript?: string,
  ): Promise<SandboxProcess> {
    ctx.signal.throwIfAborted()
    cwd = resolvePath(ctx.cwd, cwd)
    this.table(ctx)
    if (cwd !== resolvePath(ctx.cwd) && (await ctx.fs.stat(cwd)).kind !== 'dir')
      throw new Error('job cwd must be readable')
    const opening = ctx.sandbox.openProcess
      ? ctx.sandbox.openProcess({
          argv,
          ...(oneShotScript === undefined ? {} : { oneShotScript }),
          cwd,
          env: { PYTHONUNBUFFERED: '1', PYTHONUTF8: '1', WORKSPACE: ctx.cwd, AGH_WORKSPACE: ctx.cwd },
          signal: ctx.signal,
          ...(pty ? { pty } : {}),
        })
      : pty || argv[0] === SHELL_STDIN_SENTINEL || !('confine' in ctx.sandbox)
        ? undefined
        : legacyProcess({ signal: ctx.signal, sandbox: ctx.sandbox, cwd: ctx.cwd }, argv, cwd)
    if (!opening) throw new Error('SANDBOX_UNAVAILABLE: this Host has no PTY process port')
    const starts = this.starting.get(owner(ctx)) ?? new Set<Promise<SandboxProcess>>()
    this.starting.set(owner(ctx), starts)
    const pending = opening.then(async (handle) => {
      if (ctx.signal.aborted || this.disposed || this.closing.has(owner(ctx))) {
        await handle.close()
        ctx.signal.throwIfAborted()
        throw new Error('session jobs closed during launch')
      }
      return handle
    })
    starts.add(pending)
    let handle: SandboxProcess
    try {
      handle = await pending
    } finally {
      starts.delete(pending)
    }
    if (!handle) throw new Error('SANDBOX_UNAVAILABLE: this Host has no PTY process port')
    if (ctx.signal.aborted || this.disposed || this.closing.has(owner(ctx))) {
      await handle.close()
      ctx.signal.throwIfAborted()
      throw new Error('session jobs closed during launch')
    }
    return handle
  }
  async start(command: string, cwd: string, ctx: ToolContext, shell?: ShellName): Promise<ShellJobView> {
    const call = `${owner(ctx)}\0${ctx.session.toolUseId}`
    const prior = this.calls.get(call)
    if (prior) return copy(this.get(ctx, prior))
    const mark = `AGH_FG_${randomUUID().slice(0, 8)}:`
    const posix = shell ? shell !== 'pwsh' : ctx.platform.shell === 'posix'
    const argvs = oneShotArgvs(command, shell, posix)
    const body = posix ? oneShotScript(command, mark, this.prelude) : undefined
    // A sealed launch may execute before open returns. Admit the job before sending its script.
    const releaseSlot = this.capacity.reserve(this.table(ctx), 1)
    let handle: SandboxProcess
    try {
      handle = await openInstalled(argvs, (argv) => this.open(ctx, argv, cwd, undefined, body))
    } finally {
      releaseSlot()
    }
    let job: Job
    try {
      job = this.add(ctx, jobView('shell', command, cwd), () => handle.close())
    } catch (error) {
      await handle.close()
      throw error
    }
    if (handle.release) job.release = () => handle.release!()
    if (handle.pid) job.view.pid = handle.pid
    this.calls.set(call, job.view.id)
    let deliveryFailed = false
    const ended = new RegExp(`\\n?${mark}(-?\\d+)\\n?`)
    const exiting = `${mark}exit\n`
    const off = handle.onOutput((chunk) => {
      const found = chunk.stream === 'stderr' ? ended.exec(chunk.text) : null
      const exits = chunk.stream === 'stderr' && chunk.text.includes(exiting)
      if (!found && !exits) return this.append(job, chunk)
      const text = found ? chunk.text.replace(found[0], '') : chunk.text
      this.append(job, { stream: 'stderr', text: text.replace(exiting, '') })
      if (found) job.endForeground(Number(found[1]))
      if (exits) job.shellExiting = true
    })
    void handle.exited.then(({ code, error, stoppedProcesses, signal, sandboxDenial, detachedOutput }) => {
      off()
      if (sandboxDenial) job.view.sandboxDenial = sandboxDenial
      if (stoppedProcesses !== undefined) job.view.stoppedProcesses = stoppedProcesses
      if (detachedOutput) job.view.detachedOutput = true
      if (code === null && signal && !error) job.view.signal = signal
      job.cleanupPending = error !== undefined
      if (error) this.append(job, { stream: 'stderr', text: String(error) })
      job.finish(error || deliveryFailed ? null : code)
    })
    if (body !== undefined && !handle.stdinSealed) {
      // Keep the supervision shell's argv free of the service name the command may search for.
      // Read the complete script before redirecting its command's input away from the control pipe.
      void handle.write(body).catch(async (error: unknown) => {
        deliveryFailed = true
        this.append(job, { stream: 'stderr', text: String(error) })
        try {
          await handle.close()
        } catch {
          job.cleanupPending = true
        }
        job.finish(null)
      })
    }
    return copy(job)
  }
  /**
   * One-shot command a human typed (`!cmd`). Same sandbox path as `start`, but the job is human-owned,
   * accepts signals, ends as `killed` after `timeoutMs` (SIGTERM, then a kill after 2 s) and never
   * joins the completion queue that feeds the model's context.
   */
  async run(
    ctx: ProcessJobContext,
    command: string,
    timeoutMs: number,
    powershell = false,
  ): Promise<ShellJobView> {
    const handle = await openInstalled(typedArgvs(command, !powershell), (argv) =>
      this.open(ctx, argv, ctx.cwd),
    )
    let job: Job
    try {
      job = this.add(
        ctx,
        { ...jobView('shell', command, ctx.cwd), owner: 'human' },
        () => handle.close(),
        true,
      )
    } catch (error) {
      await handle.close()
      throw error
    }
    if (handle.pid) job.view.pid = handle.pid
    this.processes.set(job.view.id, handle)
    const off = handle.onOutput((chunk) => this.append(job, chunk))
    let escalation: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(() => {
      if (job.view.code !== null) return
      job.view.status = 'killed'
      void handle.signal('SIGTERM').catch(() => undefined)
      escalation = setTimeout(() => {
        if (job.view.code === null)
          void job
            .stop()
            .then(() => job.finish(-1))
            .catch(() => undefined)
      }, 2000)
    }, timeoutMs)
    void handle.exited.then(({ code, error, stoppedProcesses, signal }) => {
      if (signal) job.view.signal = signal
      clearTimeout(timer)
      clearTimeout(escalation)
      off()
      this.processes.delete(job.view.id)
      if (stoppedProcesses !== undefined) job.view.stoppedProcesses = stoppedProcesses
      job.cleanupPending = error !== undefined
      if (error) this.append(job, { stream: 'stderr', text: String(error) })
      job.finish(error ? null : code)
    })
    return copy(job)
  }
  async openTerminal(
    ctx: ProcessJobContext,
    shell: PersistentShellName,
    cwd = ctx.cwd,
    dimensions = { columns: 100, rows: 30 },
    pty = true,
    origin: 'human' | 'agent' = 'agent',
  ): Promise<ShellJobView> {
    const handle = await this.open(ctx, shellArgv(shell, pty), cwd, pty ? dimensions : undefined)
    let job: Job
    try {
      job = this.add(
        ctx,
        { ...jobView(pty ? 'pty' : 'shell-session', shell, cwd), shell, owner: origin },
        () => handle.close(),
      )
    } catch (error) {
      await handle.close()
      throw error
    }
    if (handle.pid) job.view.pid = handle.pid
    if (handle.release) job.release = () => handle.release!()
    this.processes.set(job.view.id, handle)
    if (pty) job.pty = new PtyInteraction(handle)
    const off = handle.onOutput((chunk) => this.append(job, chunk))
    void handle.exited.then(({ code, error, signal }) => {
      off()
      if (signal) job.view.signal = signal
      job.view.shellStateResetReason ??= signal
        ? `interpreter ended by ${signal}`
        : `interpreter exited (status ${code ?? 'unknown'})`
      job.cleanupPending = error !== undefined
      if (error) this.append(job, { stream: 'stderr', text: String(error) })
      job.finish(error ? null : code)
      this.processes.delete(job.view.id)
      this.shells.delete(job.view.id)
    })
    if (!pty) this.shells.set(job.view.id, new PersistentShell(handle, shell, this.prelude))
    this.watchIdle()
    return copy(job)
  }
  async startPersistent(
    command: string,
    cwd: string | undefined,
    ctx: ToolContext,
    shell?: ShellName,
    sessionId?: string,
  ): Promise<ShellJobView> {
    const call = `${owner(ctx)}\0${ctx.session.toolUseId}`
    const prior = this.calls.get(call)
    if (prior) return copy(this.get(ctx, prior))
    const selected: PersistentShellName =
      shell ?? (ctx.platform.shell === 'powershell' ? 'powershell' : 'bash')
    const key = owner(ctx) + '\0' + selected
    const priorId = this.preferred.get(key)
    let session = sessionId ? this.get(ctx, sessionId) : priorId ? this.table(ctx).get(priorId) : undefined
    let reset: string | undefined
    if (
      !sessionId &&
      (!session || session.view.status !== 'running' || this.shells.get(session.view.id)?.background)
    ) {
      if (this.selecting.has(key)) throw new Error('SHELL_BUSY: interpreter is starting')
      if (priorId)
        reset =
          session?.view.shellStateResetReason ??
          (session
            ? 'previous interpreter is supervising a background job'
            : 'previous interpreter record expired')
      const releaseSlot = this.capacity.reserve(this.table(ctx), 2)
      this.selecting.add(key)
      try {
        session = this.get(ctx, (await this.openTerminal(ctx, selected, cwd ?? ctx.cwd, undefined, false)).id)
        this.preferred.set(key, session.view.id)
      } finally {
        releaseSlot()
        this.selecting.delete(key)
      }
    }
    if (!session) throw new Error('shell session is closed or is not a persistent shell')
    const transport = this.shells.get(session.view.id)
    if (!transport || session.view.status !== 'running')
      throw new Error('shell session is closed or is not a persistent shell')
    if (transport.busy) throw new Error('SHELL_BUSY: wait for the running command before sending another')
    const job = this.add(
      ctx,
      {
        ...jobView('shell', command, session.view.cwd),
        shell: session.view.shell!,
        sessionId: session.view.id,
        ...(session.view.pid ? { pid: session.view.pid } : {}),
        ...(reset ? { shellStateResetReason: reset } : {}),
      },
      async () => {
        await this.kill(ctx, session!.view.id)
      },
    )
    this.calls.set(call, job.view.id)
    const shellJob = session
    shellJob.activeAt = Date.now()
    void transport
      .run(
        command,
        cwd,
        (chunk) => this.append(job, chunk),
        (code) => job.endForeground(code),
      )
      .then(
        ({ code, cwd: next, exit }) => {
          if (exit) {
            job.view.shellStateResetReason = shellJob.view.shellStateResetReason ?? 'interpreter exited'
            if (exit.signal) job.view.signal = exit.signal
            if (exit.detachedOutput) job.view.detachedOutput = true
          }
          shellJob.activeAt = Date.now()
          if (next) {
            shellJob.view.cwd = next
            job.view.cwd = next
          }
          job.finish(code)
        },
        (error: unknown) => {
          shellJob.activeAt = Date.now()
          job.view.shellStateResetReason = 'interpreter framing failed'
          void this.kill(ctx, shellJob.view.id).catch(() => undefined)
          this.append(job, { stream: 'stderr', text: String(error) })
          job.finish(null)
        },
      )
    return copy(job)
  }
  /** This session/lane's own jobs, its direct children and its read-only descendants. */
  private tables(ctx: JobOwner): (Map<string, Job> | undefined)[] {
    return [this.sessions, this.directChildren, this.descendants].map((jobs) => jobs.get(owner(ctx)))
  }
  list(ctx: JobOwner): ShellJobView[] {
    return this.listFacts(ctx).map((job) => job.view)
  }
  /** The jobs of `list`, with what the model's job list decides on. */
  listFacts(ctx: JobOwner) {
    return this.tables(ctx).flatMap((jobs) => [...(jobs?.values() ?? [])].map(jobFacts))
  }
  /**
   * Bounded list for the public `jobs.read` RPC (`maxItems: 128`). Real session jobs always come
   * first, then direct children, then read-only descendants, while preserving an explicitly
   * selected job if it falls past the window.
   */
  listBounded(ctx: JobOwner, selectedJobId?: string, limit = MAX_JOBS, outputLimit = 65536): ShellJobView[] {
    return collectBoundedJobs(this.tables(ctx), selectedJobId, limit, copySummary(outputLimit))
  }
  findLocalJob(ctx: JobOwner, id: string): ShellJobView | undefined {
    const job = this.sessions.get(owner(ctx))?.get(id)
    return job ? copy(job) : undefined
  }
  isControllableChild(ctx: JobOwner, id: string): boolean {
    const job = this.directChildren.get(owner(ctx))?.get(id)
    return Boolean(job && !job.readOnly && job.view.ownerSessionId === ctx.session.key)
  }
  completions(ctx: JobOwner): ShellJobView[] {
    return [...(this.notifications.get(owner(ctx)) ?? [])]
  }
  /**
   * A tool result has shown the model how this job ended (a foreground command's exit, a read of a
   * finished job, a kill), so no completion notice is due for it. A job still running is not marked.
   */
  acknowledge(ctx: JobOwner, id: string): void {
    const key = owner(ctx)
    const job = this.sessions.get(key)?.get(id) ?? this.directChildren.get(key)?.get(id)
    if (job && job.view.code !== null) this.markTold(key, [id])
  }
  /**
   * The shell call that started this job has returned its result. Unlike `acknowledge`, a read or a
   * kill of a background job does not count: the job list still names that job. A persistent shell
   * that ended with its command (a timeout, `exit`) is part of the same result.
   */
  markShown(ctx: JobOwner, id: string): void {
    const jobs = this.sessions.get(owner(ctx))
    const job = jobs?.get(id)
    if (!job) return
    job.shownInline = true
    const shell = job.view.sessionId ? jobs?.get(job.view.sessionId) : undefined
    if (shell && shell.view.status !== 'running') shell.shownInline = true
  }
  /** The completions the model has not been told about yet, each returned once; `due` limits which. */
  announceCompletions(ctx: JobOwner, due: (job: ShellJobView) => boolean = () => true): ShellJobView[] {
    const told = this.told.get(owner(ctx))
    const fresh = this.completions(ctx).filter((job) => !told?.has(job.id) && due(job))
    if (fresh.length)
      this.markTold(
        owner(ctx),
        fresh.map((job) => job.id),
      )
    return fresh
  }
  /** Only a queued job can be announced, so what is kept is never more than the queue. */
  private markTold(key: string, ids: string[]): void {
    const queued = new Set((this.notifications.get(key) ?? []).map((job) => job.id))
    const told = [...(this.told.get(key) ?? []), ...ids].filter((id) => queued.has(id))
    if (told.length) this.told.set(key, new Set(told))
    else this.told.delete(key)
  }
  private upsertChild(
    ctx: JobOwner & Pick<ToolContext, 'cwd'>,
    child: ChildJobListing,
    controls: ExtendedChildJobsPort,
  ): Job {
    return upsertChildProjection(ctx.session.key, child, controls, {
      direct: () => this.mapFor(this.directChildren, ctx),
      descendants: () => this.mapFor(this.descendants, ctx),
      create: (id, ownerSessionId, readOnly, stop) =>
        this.createJob(
          ctx,
          { ...jobView('child', child.providerId, ctx.cwd), id, ownerSessionId },
          stop,
          readOnly,
          readOnly,
        ),
    })
  }
  async syncChildren(
    ctx: JobOwner & Pick<ToolContext, 'cwd'> & { subagent?: ToolContext['subagent'] },
    port?: SessionChildJobs,
    selectedJobId?: string,
  ): Promise<void> {
    const controls = resolveChildJobsPort(ctx.subagent, port, selectedJobId)
    if (!controls) return
    const present = new Set<string>()
    let listedDirect = 0
    let listedDescendants = 0
    for (const child of await controls.list()) {
      const job = this.upsertChild(ctx, child, controls)
      present.add(job.view.id)
      if (job.readOnly) listedDescendants++
      else listedDirect++
    }
    const selectedConfirmedMissing = new Set<string>()
    if (selectedJobId?.startsWith('child:') && controls.readDetail) {
      const detail = await controls.readDetail(selectedJobId.slice('child:'.length))
      if (detail) present.add(this.upsertChild(ctx, detail, controls).view.id)
      else if (!present.has(selectedJobId)) selectedConfirmedMissing.add(selectedJobId)
    }
    await pruneReclaimedChildren(
      controls,
      {
        direct: this.directChildren.get(owner(ctx)),
        descendants: this.descendants.get(owner(ctx)),
        upsert: (child) => this.upsertChild(ctx, child, controls),
      },
      { present, selectedConfirmedMissing, listedDirect, listedDescendants },
    )
  }
  /** Resolve and sync one direct child for kill without materializing the full descendant tree. */
  async syncDirectChild(
    ctx: JobOwner & Pick<ToolContext, 'cwd'>,
    port: SessionChildJobs | undefined,
    jobId: string,
  ): Promise<ShellJobView | undefined> {
    if (!port || !jobId.startsWith('child:')) return undefined
    const extended = port as ExtendedChildJobsPort
    if (extended.readDirect) {
      const rawId = jobId.slice('child:'.length)
      const existing = this.directChildren.get(owner(ctx))?.get(jobId)
      const direct = await extended.readDirect(rawId)
      if (!direct || isReadOnlyChildListing(direct, ctx.session.key)) {
        const map = this.directChildren.get(owner(ctx))
        if (existing && !existing.childTerminal && map?.get(jobId) === existing) map.delete(jobId)
        return undefined
      }
      return copy(this.upsertChild(ctx, direct, extended))
    }
    await this.syncChildren(ctx, port)
    const job = this.directChildren.get(owner(ctx))?.get(jobId)
    return job && !job.readOnly ? copy(job) : undefined
  }

  output(ctx: JobOwner, id: string, cursor?: string) {
    const job = this.get(ctx, id)
    job.activeAt = Date.now()
    return outputPage(job, this.cursors, owner(ctx), cursor)
  }
  async wait(
    ctx: JobOwner & Pick<ToolContext, 'signal'> & Partial<Pick<ToolContext, 'cwd' | 'subagent'>>,
    id: string,
    ms: number,
    /**
     * `foreground`: return once the command itself has ended, though processes it backgrounded
     * still run. `interrupt`: return as soon as it resolves, with the job as it then is.
     */
    opts: { foreground?: boolean; interrupt?: Promise<unknown> } = {},
  ): Promise<ShellJobView> {
    ctx.signal.throwIfAborted()
    const job = this.get(ctx, id)
    job.activeAt = Date.now()
    if (job.view.kind === 'child' && ctx.cwd && ctx.subagent) {
      const deadline = Date.now() + Math.max(0, ms)
      do {
        await this.syncChildren({ session: ctx.session, cwd: ctx.cwd, subagent: ctx.subagent }, undefined, id)
        if (job.view.status !== 'running' || ms <= 0) return copy(job)
        await this.wait(
          { session: ctx.session, signal: ctx.signal },
          id,
          Math.min(50, Math.max(0, deadline - Date.now())),
        )
      } while (Date.now() < deadline)
      return copy(job)
    }
    if (job.view.status !== 'running' || ms <= 0) return copy(job)
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        ctx.signal.removeEventListener('abort', abort)
      }
      const finish = () => {
        cleanup()
        resolve(copy(job))
      }
      const abort = () => {
        cleanup()
        reject(ctx.signal.reason ?? new Error('cancelled'))
      }
      const timer = setTimeout(finish, ms)
      ctx.signal.addEventListener('abort', abort, { once: true })
      if (ctx.signal.aborted) abort()
      // bash also runs the exit trap when a signal ends the shell, then dies of that signal; the
      // brief settle lets that exit, or a plain one with nothing in the background, win the report.
      // A shell that has said it is exiting is waited for: when a detached process still holds the
      // output, the Host stops capturing it about a second later and the job ends then. A provider
      // that never lets go of such output is waited for only briefly, and the job left running.
      const settled = () =>
        new Promise((r) => setTimeout(r, FOREGROUND_SETTLE_MS)).then(() =>
          job.shellExiting
            ? Promise.race([job.done, new Promise((r) => setTimeout(r, EXITING_SETTLE_MS))])
            : undefined,
        )
      void (opts.foreground ? job.foreground.then(() => Promise.race([job.done, settled()])) : job.done).then(
        finish,
      )
      void opts.interrupt?.then(finish)
    })
  }
  /**
   * A foreground wait ended while its command still runs and the command is left running. When it
   * runs in the session's default interpreter, that interpreter stays with it: the next command
   * gets a fresh one, as after a command that left background children of its own.
   */
  yieldForeground(ctx: JobOwner, id: string): void {
    const transport = this.shells.get(this.get(ctx, id).view.sessionId ?? '')
    if (transport?.busy) transport.background = true
  }
  async kill(ctx: JobOwner, id: string): Promise<ShellJobView> {
    const job = this.get(ctx, id)
    this.kept.deleteJob(owner(ctx), id)
    if (job.readOnly)
      throw new Error('CAPABILITY_DENIED: read-only child job cannot be stopped from this session')
    if (job.view.status === 'running' || job.cleanupPending || job.childIdle) {
      if (job.view.kind === 'child') {
        const isCurrent = () => this.directChildren.get(owner(ctx))?.get(id) === job
        const reclaimed = await stopChildJob(job, isCurrent)
        const view = copy(job)
        if (reclaimed && !job.childTerminal && isCurrent()) this.directChildren.get(owner(ctx))?.delete(id)
        return view
      }
      const { status, code } = job.view
      job.view.code = null
      job.view.status = 'killed'
      try {
        await job.stop()
        job.cleanupPending = false
        job.finish(-1)
      } catch (error) {
        job.view.status = status
        job.view.code = code
        throw error
      }
    }
    return copy(job)
  }
  async readPty(ctx: JobOwner & { signal: AbortSignal }, id: string, ms: number) {
    const job = this.get(ctx, id)
    if (!job.pty) throw new Error('job is not a PTY')
    job.activeAt = Date.now()
    const receipt = await job.pty.read(job.view, ms, ctx.signal)
    return { job: copy(job), receipt }
  }
  async send(ctx: JobOwner, id: string, text: string, ms?: number, toolUseId?: string, signal?: AbortSignal) {
    const job = this.get(ctx, id)
    if (!job.pty || job.view.status !== 'running') throw new Error('job is not a running PTY')
    if (Buffer.byteLength(text) > 65536) throw new Error('terminal input exceeds 64KiB')
    job.activeAt = Date.now()
    return job.pty.send(job.view, text, ms, toolUseId, signal)
  }
  async resize(ctx: JobOwner, id: string, columns: number, rows: number): Promise<void> {
    this.get(ctx, id)
    const process = this.processes.get(id)
    if (!process) throw new Error('PTY is closed')
    await process.resize(columns, rows)
  }
  async signal(ctx: JobOwner, id: string, signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP'): Promise<void> {
    this.get(ctx, id)
    const process = this.processes.get(id)
    if (!process) throw new Error('process is closed')
    await process.signal(signal)
  }
  /** Keeps the jobs that can outlive the session when it closes; returns their ids. */
  keep(ctx: JobOwner, ids: readonly string[]): Set<string> {
    return this.kept.add(owner(ctx), ids, this.table(ctx))
  }
  private async closeOwner(ownerKey: string, releaseKept: boolean): Promise<void> {
    this.closing.add(ownerKey)
    await Promise.allSettled([...(this.starting.get(ownerKey) ?? [])])
    const jobs = this.sessions.get(ownerKey)
    if (releaseKept && this.keepAll) this.kept.add(ownerKey, [...(jobs?.keys() ?? [])], jobs)
    await this.kept.drainOwner(ownerKey, jobs, releaseKept)
    this.sessions.delete(ownerKey)
    this.directChildren.delete(ownerKey)
    this.descendants.delete(ownerKey)
    this.notifications.delete(ownerKey)
    this.told.delete(ownerKey)
    this.kept.delete(ownerKey)
    this.starting.delete(ownerKey)
    for (const key of this.preferred.keys()) if (key.startsWith(ownerKey + '\0')) this.preferred.delete(key)
    for (const call of this.calls.keys()) if (call.startsWith(`${ownerKey}\0`)) this.calls.delete(call)
    this.closing.delete(ownerKey)
  }
  async closeSession(key: string, lane?: string, releaseKept = false): Promise<void> {
    const ownerKeys = new Set([
      ...this.sessions.keys(),
      ...this.directChildren.keys(),
      ...this.descendants.keys(),
      ...this.closes.keys(),
    ])
    for (const ownerKey of ownerKeys) {
      if (lane === undefined ? !ownerKey.startsWith(`${key}\0`) : ownerKey !== `${key}\0${lane}`) continue
      const pending =
        this.closes.get(ownerKey) ??
        this.closeOwner(ownerKey, releaseKept).finally(() => this.closes.delete(ownerKey))
      this.closes.set(ownerKey, pending)
      await pending
    }
  }
  async closeTerminals(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].flatMap((jobs) =>
        [...jobs.values()]
          .filter((job) => job.view.kind === 'pty' && job.view.status === 'running')
          .map(stopJob),
      ),
    )
  }
  dispose(): Promise<void> {
    this.disposal ??= (async () => {
      this.disposed = true
      clearInterval(this.sweeper)
      this.sweeper = undefined
      await Promise.resolve()
      try {
        const keys = new Set([
          ...this.sessions.keys(),
          ...this.directChildren.keys(),
          ...this.descendants.keys(),
        ])
        for (const key of keys) await this.closeSession(key.split('\0')[0]!)
      } finally {
        this.disposed = false
        this.disposal = undefined
      }
    })()
    return this.disposal
  }
}
const registries = new WeakMap<AbortSignal, ShellJobs>()
export function shellJobsFor(signal: AbortSignal): ShellJobs {
  let jobs = registries.get(signal)
  if (!jobs) {
    jobs = new ShellJobs()
    registries.set(signal, jobs)
    const registry = jobs
    signal.addEventListener(
      'abort',
      () => {
        void registry.dispose().catch(() => undefined)
      },
      { once: true },
    )
  }
  return jobs
}
export const standaloneShellJobs = new ShellJobs()
