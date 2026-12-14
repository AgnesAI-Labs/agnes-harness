import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve as resolvePath } from 'node:path'
import type { ProcessOutput, SandboxProcess, SessionChildJobs, ToolContext } from '@agnes/extension-api'
import { SHELL_SENTINEL } from '@agnes/extension-api'
import { ripgrepPath } from '../../tools-core/src/rg-path.js'
import {
  type ChildJobListing,
  collectBoundedJobs,
  type ExtendedChildJobsPort,
  isReadOnlyChildListing,
  pruneReclaimedChildren,
  type ShellJobView,
  stopChildJob,
  upsertChildProjection,
} from './child-jobs.js'
import { copy, copySummary, type Job, JobCapacity, jobView } from './job-record.js'
import { legacyProcess } from './legacy-process.js'
import { BASH_ARGV, OutputLog, oneShotScript, SH_ARGV, type TerminalShell, terminalArgv } from './one-shot.js'
import { OutputCapture } from './output-capture.js'
import { PtyInteraction } from './pty-interaction.js'

export type { ShellJobView }
export type ProcessJobContext = Pick<ToolContext, 'session' | 'cwd' | 'signal' | 'fs'> & {
  sandbox: Pick<ToolContext['sandbox'], 'openProcess'> | ToolContext['sandbox']
}
export type JobOwner = Pick<ToolContext, 'session'>
const MAX_JOBS = 128
/**
 * A terminal nobody has written to or heard from is closed after this. It otherwise keeps a process
 * alive for the whole daemon lifetime and stops its session from hibernating. Commands are never
 * closed this way.
 */
export const TERMINAL_IDLE_MS = 2 * 60 * 60_000
const IDLE_SWEEP_MS = 60_000
/** How long a command's shell may take to exit after reporting its own code. */
const FOREGROUND_SETTLE_MS = 100
/** How long a shell that said it is exiting is waited for: the Host lets go of held output after 1 s. */
const EXITING_SETTLE_MS = 1_500
/** How long a stopped task has to exit on the termination signal before its group is killed. */
export const STOP_GRACE_MS = 3_000
const WORKSPACE_ENV = (cwd: string) => ({
  PYTHONUNBUFFERED: '1',
  PYTHONUTF8: '1',
  WORKSPACE: cwd,
  AGH_WORKSPACE: cwd,
})
/** What a model's command runs with: nothing pages, prompts, opens an editor or colours its output. */
const COMMAND_ENV = {
  PAGER: 'cat',
  GIT_PAGER: 'cat',
  GH_PAGER: 'cat',
  GIT_EDITOR: 'true',
  GIT_TERMINAL_PROMPT: '0',
  NO_COLOR: '1',
  TERM: 'dumb',
}
const owner = (ctx: JobOwner) => `${ctx.session.key}\0${ctx.session.lane}`
/** One owner-scoped registry for every executable kind. Handles live until session/provider shutdown. */
export class ShellJobs {
  private readonly sessions = new Map<string, Map<string, Job>>()
  /** Direct controllable children, isolated from the 128-slot local process/terminal table. */
  private readonly directChildren = new Map<string, Map<string, Job>>()
  /** Read-only descendant and ambiguous child projections, strictly isolated from kill and completions. */
  private readonly descendants = new Map<string, Map<string, Job>>()
  private readonly processes = new Map<string, SandboxProcess>()
  private readonly capacity = new JobCapacity(MAX_JOBS)
  private readonly calls = new Map<string, string>()
  private readonly notifications = new Map<string, ShellJobView[]>()
  /** Task reports on their way to the session, per owner. */
  private readonly deliveries = new Map<string, Set<Promise<boolean>>>()
  /**
   * Hands an ended background task to the session as a task report; resolves true once the report
   * is queued for the model. Set by the host. Without it a task ends unreported.
   */
  onTaskEnd?: (session: { key: string; lane: string }, job: ShellJobView) => Promise<boolean>
  /** Per owner, how many commands have been logged and how many background tasks numbered. */
  private readonly counters = new Map<string, { commands: number; tasks: number }>()
  /** Owners whose sandbox has no bash: their commands start under `sh`. */
  private readonly withoutBash = new Set<string>()
  private readonly closing = new Set<string>()
  private readonly starting = new Map<string, Set<Promise<SandboxProcess>>>()
  private disposed = false
  private disposal: Promise<void> | undefined
  private sweeper: ReturnType<typeof setInterval> | undefined

  /** A registry given no root keeps its output files in a temporary directory of its own. */
  private ownRoot: string | undefined

  /** `logRoot` holds one directory per session with the output file of each of its commands. */
  constructor(private readonly logRoot?: string) {}

  /**
   * Hands out the session's next task id. The host sets it so commands and child agents share one
   * `t1, t2, …` sequence; a registry on its own counts its commands.
   */
  nextTaskId?: (sessionKey: string) => string

  /** Where one session keeps its command output: plain files the read tool and a shell can open. */
  private logDir(key: string): string {
    if (!this.logRoot) this.ownRoot ??= mkdtempSync(join(tmpdir(), 'agh-sessions-'))
    const root = this.logRoot ?? (this.ownRoot as string)
    return join(root, createHash('sha256').update(key).digest('hex').slice(0, 16), 'tasks')
  }
  private counter(key: string) {
    let counter = this.counters.get(key)
    if (!counter) {
      counter = { commands: 0, tasks: 0 }
      this.counters.set(key, counter)
    }
    return counter
  }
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
    let resolve!: (view: ShellJobView) => void
    let foreground!: () => void
    const job: Job = {
      view,
      stop,
      ...(readOnly ? { readOnly: true } : {}),
      startedAt: view.startedAt,
      activeAt: Date.now(),
      capture: new OutputCapture(),
      done: new Promise((r) => {
        resolve = r
      }),
      foreground: new Promise((r) => {
        foreground = r
      }),
      endForeground: (code) => {
        if (view.foregroundCode === undefined && view.code === null) view.foregroundCode = code
        foreground()
      },
      finish: (code) => {
        if (view.status !== 'running' && view.status !== 'killed') return
        if (view.code !== null) return
        view.code = code ?? -1
        view.endedAt = Date.now()
        if (view.status !== 'killed') view.status = code === 0 ? 'completed' : 'failed'
        job.log?.close()
        if (!quiet) {
          const queue = this.notifications.get(owner(ctx)) ?? []
          queue.push({ ...view, stdout: '', stderr: '' })
          this.notifications.set(owner(ctx), queue.slice(-128))
        }
        resolve(copy(job))
        foreground()
        if (!quiet) this.report(ctx, job)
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
    job.capture.append(job.view, chunk)
    job.pty?.output(chunk)
  }
  private watchIdle(): void {
    if (this.sweeper) return
    this.sweeper = setInterval(() => void this.closeIdle().catch(() => undefined), IDLE_SWEEP_MS)
    this.sweeper.unref?.()
  }
  /** Close terminals idle past their limit; stop watching when none remain. */
  async closeIdle(now = Date.now()): Promise<void> {
    let watched = false
    const idle: Job[] = []
    for (const jobs of this.sessions.values())
      for (const job of jobs.values()) {
        if (job.view.status !== 'running' || job.view.kind !== 'pty') continue
        watched = true
        if (now - job.activeAt >= TERMINAL_IDLE_MS) idle.push(job)
      }
    if (!watched) {
      clearInterval(this.sweeper)
      this.sweeper = undefined
    }
    await Promise.all(
      idle.map(async (job) => {
        job.view.status = 'killed'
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
    opts: { pty?: { columns: number; rows: number }; script?: string; env?: Record<string, string> } = {},
  ): Promise<SandboxProcess> {
    const { pty, script } = opts
    ctx.signal.throwIfAborted()
    cwd = resolvePath(ctx.cwd, cwd)
    this.table(ctx)
    if (cwd !== resolvePath(ctx.cwd) && (await ctx.fs.stat(cwd)).kind !== 'dir')
      throw new Error('job cwd must be readable')
    const opening = ctx.sandbox.openProcess
      ? ctx.sandbox.openProcess({
          argv,
          ...(script === undefined ? {} : { oneShotScript: script }),
          cwd,
          env: { ...WORKSPACE_ENV(ctx.cwd), ...opts.env },
          signal: ctx.signal,
          ...(pty ? { pty } : {}),
        })
      : pty || argv[0] === SHELL_SENTINEL || !('confine' in ctx.sandbox)
        ? undefined
        : legacyProcess({ signal: ctx.signal, sandbox: ctx.sandbox, cwd: ctx.cwd }, argv, cwd, opts.env)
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
  /**
   * Start one model command as a new process in the workspace directory. Its output is one stream,
   * kept in memory for the result and written whole to a file as it arrives.
   */
  async start(command: string, ctx: ToolContext): Promise<ShellJobView> {
    const key = owner(ctx)
    const call = `${key}\0${ctx.session.toolUseId}`
    const prior = this.calls.get(call)
    if (prior) return copy(this.get(ctx, prior))
    const mark = `AGH_FG_${randomUUID().slice(0, 8)}:`
    const posix = ctx.platform.shell === 'posix'
    const body = posix ? oneShotScript(command, mark, dirname(ripgrepPath())) : undefined
    const opts = { ...(body === undefined ? {} : { script: body }), env: COMMAND_ENV }
    // A sealed launch may execute before open returns. Admit the job before sending its script.
    const releaseSlot = this.capacity.reserve(this.table(ctx))
    const number = ++this.counter(key).commands
    const log = new OutputLog(join(this.logDir(key), `c${String(number).padStart(4, '0')}.log`))
    let handle: SandboxProcess
    try {
      const shell = this.shellName(ctx, ctx.platform.shell)
      try {
        handle = await this.open(
          ctx,
          shell === 'bash' ? BASH_ARGV : shell === 'sh' ? SH_ARGV : [SHELL_SENTINEL, command],
          ctx.cwd,
          opts,
        )
      } catch (error) {
        // A missing executable never ran the script, so starting again with sh is safe.
        if (shell !== 'bash' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        this.withoutBash.add(key)
        handle = await this.open(ctx, SH_ARGV, ctx.cwd, opts)
      }
    } catch (error) {
      log.close()
      throw error
    } finally {
      releaseSlot()
    }
    let job: Job
    try {
      job = this.add(ctx, { ...jobView('shell', command, ctx.cwd), logPath: log.path }, () => handle.close())
    } catch (error) {
      log.close()
      await handle.close()
      throw error
    }
    job.log = log
    job.terminate = () => handle.signal('SIGTERM')
    if (handle.pid) job.view.pid = handle.pid
    this.calls.set(call, job.view.id)
    let deliveryFailed = false
    const ended = new RegExp(`\\n?${mark}(-?\\d+)\\n?`)
    const exiting = `${mark}exit\n`
    // Whatever stream a chunk arrived on, the model reads one stream in arrival order.
    const output = (text: string) => {
      if (!text) return
      job.view.outputBytes += Buffer.byteLength(text)
      log.write(text)
      this.append(job, { stream: 'stdout', text })
    }
    const off = handle.onOutput((chunk) => {
      const found = chunk.stream === 'stderr' ? ended.exec(chunk.text) : null
      const exits = chunk.stream === 'stderr' && chunk.text.includes(exiting)
      if (!found && !exits) return output(chunk.text)
      output((found ? chunk.text.replace(found[0], '') : chunk.text).replace(exiting, ''))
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
      if (error) output(String(error))
      job.finish(error || deliveryFailed ? null : code)
    })
    if (body !== undefined && !handle.stdinSealed) {
      // Keep the supervision shell's argv free of the service name the command may search for.
      // Read the complete script before redirecting its command's input away from the control pipe.
      void handle.write(body).catch(async (error: unknown) => {
        deliveryFailed = true
        output(String(error))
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
   * The interpreter this session's next command starts under. `start` launches by this answer, so
   * what the model is told about its shell and what runs its commands cannot differ: bash, until a
   * launch finds the sandbox has none and the session's commands move to `sh`.
   */
  shellName(ctx: JobOwner, dialect: 'posix' | 'powershell'): 'bash' | 'sh' | 'pwsh' {
    if (dialect !== 'posix') return 'pwsh'
    return this.withoutBash.has(owner(ctx)) ? 'sh' : 'bash'
  }
  /**
   * Make a command a background task: it gets the session's next task number, and its output file
   * takes that name. A command that is already one keeps its number. `awaited` marks a command the
   * model was waiting on when its call's time ran out, as opposed to one it started in the background.
   */
  background(ctx: JobOwner, id: string, awaited = false): ShellJobView {
    const job = this.get(ctx, id)
    if (awaited) job.view.awaited = true
    if (!job.view.taskId) {
      job.view.taskId = this.nextTaskId?.(ctx.session.key) ?? `t${++this.counter(owner(ctx)).tasks}`
      if (job.log) {
        job.log.rename(`${job.view.taskId}.log`)
        job.view.logPath = job.log.path
      }
    }
    // It may have ended between the caller's last look and this call.
    this.report(ctx, job)
    return copy(job)
  }
  /** The session's command with this task number. */
  findTask(ctx: JobOwner, taskId: string): ShellJobView | undefined {
    for (const job of this.sessions.get(owner(ctx))?.values() ?? [])
      if (job.view.taskId === taskId) return copy(job)
    return undefined
  }
  /**
   * One-shot command a human typed (`!cmd`). Same sandbox path as `start`, but the job is human-owned,
   * accepts signals, ends as `killed` after `timeoutMs` (SIGTERM, then a kill after 2 s) and never
   * joins the completion queue that feeds the model's context.
   */
  async run(ctx: ProcessJobContext, command: string, timeoutMs: number): Promise<ShellJobView> {
    // The Host expands the placeholder to the workspace's interpreter: bash, or sh without it.
    const handle = await this.open(ctx, [SHELL_SENTINEL, command], ctx.cwd)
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
  /** A terminal a person opened; the agent has no interactive terminal. */
  async openTerminal(
    ctx: ProcessJobContext,
    shell: TerminalShell,
    dimensions = { columns: 100, rows: 30 },
  ): Promise<ShellJobView> {
    const handle = await this.open(ctx, terminalArgv(shell), ctx.cwd, { pty: dimensions })
    let job: Job
    try {
      job = this.add(ctx, { ...jobView('pty', shell, ctx.cwd), shell, owner: 'human' }, () => handle.close())
    } catch (error) {
      await handle.close()
      throw error
    }
    if (handle.pid) job.view.pid = handle.pid
    this.processes.set(job.view.id, handle)
    job.pty = new PtyInteraction(handle)
    const off = handle.onOutput((chunk) => this.append(job, chunk))
    void handle.exited.then(({ code, error, signal }) => {
      off()
      if (signal) job.view.signal = signal
      job.cleanupPending = error !== undefined
      if (error) this.append(job, { stream: 'stderr', text: String(error) })
      job.finish(error ? null : code)
      this.processes.delete(job.view.id)
    })
    this.watchIdle()
    return copy(job)
  }
  list(ctx: JobOwner): ShellJobView[] {
    const key = owner(ctx)
    return [
      ...(this.sessions.get(key)?.values() ?? []),
      ...(this.directChildren.get(key)?.values() ?? []),
      ...(this.descendants.get(key)?.values() ?? []),
    ].map(copySummary())
  }
  /**
   * Bounded list for the public `jobs.read` RPC (`maxItems: 128`). Real session jobs always come
   * first, then direct children, then read-only descendants, while preserving an explicitly
   * selected job if it falls past the window.
   */
  listBounded(ctx: JobOwner, selectedJobId?: string, limit = MAX_JOBS, outputLimit = 65536): ShellJobView[] {
    const key = owner(ctx)
    return collectBoundedJobs(
      [this.sessions.get(key), this.directChildren.get(key), this.descendants.get(key)],
      selectedJobId,
      limit,
      copySummary(outputLimit),
    )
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
   * A tool result shows, or is about to show, the model how this job ended (a stop, a cancelled
   * call), so no task report is due for it.
   */
  acknowledge(ctx: JobOwner, id: string): void {
    const job = this.sessions.get(owner(ctx))?.get(id)
    if (job) job.reported = true
  }
  /** A background task has ended: report it once, unless a tool result already covers its end. */
  private report(ctx: JobOwner, job: Job): void {
    if (!job.view.taskId || job.reported || job.view.code === null || !this.onTaskEnd) return
    job.reported = true
    const key = owner(ctx)
    const pending = this.deliveries.get(key) ?? new Set<Promise<boolean>>()
    this.deliveries.set(key, pending)
    const delivery = this.onTaskEnd({ key: ctx.session.key, lane: ctx.session.lane }, copy(job)).catch(
      () => false,
    )
    pending.add(delivery)
    void delivery.finally(() => pending.delete(delivery))
  }
  /** Waits for the reports still on their way; true when one of them reached the session. */
  async reportsDelivered(ctx: JobOwner): Promise<boolean> {
    const pending = [...(this.deliveries.get(owner(ctx)) ?? [])]
    return (await Promise.all(pending)).some(Boolean)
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
  /** Project the session's child agents, as the Host's child-jobs port lists them, onto its jobs. */
  async syncChildren(
    ctx: JobOwner & Pick<ToolContext, 'cwd'>,
    port?: SessionChildJobs,
    selectedJobId?: string,
  ): Promise<void> {
    if (!port) return
    const controls = port as ExtendedChildJobsPort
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
  async wait(
    ctx: JobOwner & Pick<ToolContext, 'signal'>,
    id: string,
    ms: number,
    /** Return once the command itself has ended, though processes it backgrounded still run. */
    opts: { foreground?: boolean } = {},
  ): Promise<ShellJobView> {
    ctx.signal.throwIfAborted()
    const job = this.get(ctx, id)
    job.activeAt = Date.now()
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
    })
  }
  /**
   * Stop a job and its process group. With `graceful` the group is first asked to terminate and has
   * a few seconds to exit before it is killed.
   */
  async kill(ctx: JobOwner, id: string, graceful = false): Promise<ShellJobView> {
    const job = this.get(ctx, id)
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
        if (graceful && job.terminate) {
          let timer: ReturnType<typeof setTimeout> | undefined
          await job.terminate().catch(() => undefined)
          await Promise.race([job.done, new Promise((r) => (timer = setTimeout(r, STOP_GRACE_MS)))])
          clearTimeout(timer)
        }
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
  async closeSession(key: string, lane?: string): Promise<void> {
    const ownerKeys = new Set([
      ...this.sessions.keys(),
      ...this.directChildren.keys(),
      ...this.descendants.keys(),
    ])
    for (const ownerKey of ownerKeys) {
      if (lane === undefined ? !ownerKey.startsWith(`${key}\0`) : ownerKey !== `${key}\0${lane}`) continue
      const jobs = this.sessions.get(ownerKey)
      this.closing.add(ownerKey)
      await Promise.allSettled([...(this.starting.get(ownerKey) ?? [])])
      const failures = await Promise.allSettled(
        [...(jobs?.values() ?? [])]
          .filter((job) => (job.view.status === 'running' || job.cleanupPending) && job.view.kind !== 'child')
          .map(async (job) => {
            job.view.status = 'killed'
            try {
              await job.stop()
              job.cleanupPending = false
              job.finish(-1)
            } catch (error) {
              job.view.status = 'running'
              throw error
            }
          }),
      )
      if (failures.some((result) => result.status === 'rejected'))
        throw new AggregateError(
          failures.filter((result) => result.status === 'rejected').map((result) => result.reason),
          'job shutdown failed',
        )
      this.sessions.delete(ownerKey)
      this.directChildren.delete(ownerKey)
      this.descendants.delete(ownerKey)
      this.notifications.delete(ownerKey)
      this.deliveries.delete(ownerKey)
      this.withoutBash.delete(ownerKey)
      this.starting.delete(ownerKey)
      // The session's output files go with it.
      if (this.counters.delete(ownerKey))
        rmSync(dirname(this.logDir(ownerKey)), { recursive: true, force: true })
      for (const call of this.calls.keys()) if (call.startsWith(`${ownerKey}\0`)) this.calls.delete(call)
      this.closing.delete(ownerKey)
    }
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
        if (this.ownRoot) rmSync(this.ownRoot, { recursive: true, force: true })
        this.ownRoot = undefined
      } finally {
        this.disposed = false
        this.disposal = undefined
      }
    })()
    return this.disposal
  }
}
const registries = new WeakMap<AbortSignal, ShellJobs>()
export function shellJobsFor(signal: AbortSignal, logRoot?: string): ShellJobs {
  let jobs = registries.get(signal)
  if (!jobs) {
    jobs = new ShellJobs(logRoot)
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
