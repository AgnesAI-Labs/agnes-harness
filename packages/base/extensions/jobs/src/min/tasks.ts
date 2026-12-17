import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type SandboxProcess, SHELL_SENTINEL, type ToolContext } from '@agnes/extension-api'
import { ripgrepPath } from '../../../tools-search/src/tools/rg-path.js'
import { copy, type Job, jobView } from '../job-record.js'
import type { JobOwner, ProcessJobContext, ShellJobs, ShellJobView } from '../registry.js'
import { BASH_ARGV, OutputLog, oneShotScript, SH_ARGV } from './one-shot.js'

// The commands and background tasks of the `minimal-harness` bench switch. Each command is a job of
// the session's registry, so the registry's limits, shutdown and kept jobs apply to it unchanged;
// what the minimal-harness tools need beside a job (its output file, its task number, when it
// ended) is kept here.

/** How long a stopped task has to exit on the termination signal before its group is killed. */
export const STOP_GRACE_MS = 3_000
/** The registry holds this many jobs per session and evicts ended ones beyond it. */
const REGISTRY_JOBS = 128
/** How many ended tasks stay reported; older ones are dropped. */
export const REPORT_LIMIT = 16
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

/** A command as the minimal-harness tools read it: the registry's view and what is kept beside it. */
export type TaskView = ShellJobView & {
  /** `t1`, `t2`, …, once the command is a background task. */
  taskId?: string
  /** The model was waiting on the command when its call's time ran out. */
  awaited?: true
  /** The file with all of the command's output. */
  logPath: string
  /** How many bytes the command has written in all. */
  outputBytes: number
  startedAt: number
  endedAt?: number
}

type Entry = {
  job: Job
  log: OutputLog
  outputBytes: number
  endedAt?: number
  taskId?: string
  awaited?: true
  /** A tool result shows, or is about to show, the model how the command ended: no report is due. */
  acknowledged?: true
  terminate(): Promise<void>
}

const ownerKey = (ctx: JobOwner) => `${ctx.session.key}\0${ctx.session.lane}`

let ripgrepDirectory: string | undefined

/**
 * The same launch context with the command environment added to every process the Host starts. A
 * Host without the process port starts commands without it.
 */
function withCommandEnv(ctx: ToolContext): ProcessJobContext {
  const sandbox = ctx.sandbox
  if (!sandbox.openProcess) return ctx
  return {
    session: ctx.session,
    cwd: ctx.cwd,
    signal: ctx.signal,
    fs: ctx.fs,
    sandbox: {
      openProcess: (request) => sandbox.openProcess!({ ...request, env: { ...request.env, ...COMMAND_ENV } }),
    },
  }
}

export class MinTasks {
  /** Per owner, the commands started here by job id, in the order they started. */
  private readonly entries = new Map<string, Map<string, Entry>>()
  /** Per owner, how many commands have been logged and how many background tasks numbered. */
  private readonly counters = new Map<string, { commands: number; tasks: number }>()
  /** Owners whose sandbox has no bash: their commands start under `sh`. */
  private readonly withoutBash = new Set<string>()
  /** The job each tool call started, so a repeated call adopts it. */
  private readonly calls = new Map<string, string>()
  /** A registry given no root keeps its output files in a temporary directory of its own. */
  private ownRoot: string | undefined
  /**
   * Holds one directory per session with the output file of each of its commands. The Host sets it
   * to a directory the session's file tools and sandboxed commands may read.
   */
  logRoot: string | undefined

  constructor(readonly jobs: ShellJobs) {}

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
  private entry(ctx: JobOwner, id: string): Entry {
    const entry = this.entries.get(ownerKey(ctx))?.get(id)
    if (!entry) throw new Error('JOB_NOT_FOUND: job is not owned by this session/lane')
    return entry
  }
  private fields(entry: Entry) {
    return {
      ...(entry.taskId ? { taskId: entry.taskId } : {}),
      ...(entry.awaited ? { awaited: true as const } : {}),
      logPath: entry.log.path,
      outputBytes: entry.outputBytes,
      startedAt: entry.job.startedAt,
      ...(entry.endedAt === undefined ? {} : { endedAt: entry.endedAt }),
    }
  }
  /** The command with the output kept in memory. */
  private view(entry: Entry, job: ShellJobView = copy(entry.job)): TaskView {
    return { ...job, ...this.fields(entry) }
  }
  /** The command without its output. */
  private summary(entry: Entry): TaskView {
    return { ...entry.job.view, stdout: '', stderr: '', ...this.fields(entry) }
  }
  private reportable(entry: Entry): boolean {
    return entry.taskId !== undefined && !entry.acknowledged && entry.job.view.code !== null
  }
  /** The reportable entries, oldest end first, at most the newest `REPORT_LIMIT`. */
  private reported(key: string): Entry[] {
    return [...(this.entries.get(key)?.values() ?? [])]
      .filter((entry) => this.reportable(entry))
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
      .slice(-REPORT_LIMIT)
  }
  /** Forgets the commands the registry has evicted, except the ended tasks still reported. */
  private prune(ctx: JobOwner): void {
    const key = ownerKey(ctx)
    const entries = this.entries.get(key)
    if (!entries || entries.size <= REGISTRY_JOBS) return
    const held = new Set(this.jobs.list(ctx).map((job) => job.id))
    for (const entry of this.reported(key)) held.add(entry.job.view.id)
    for (const [id, entry] of entries) {
      if (held.has(id)) continue
      entry.log.close()
      entries.delete(id)
    }
  }

  /**
   * Start one model command as a new process in the workspace directory. Its output is one stream,
   * kept in memory for the result and written whole to a file as it arrives.
   */
  async start(command: string, ctx: ToolContext): Promise<TaskView> {
    const key = ownerKey(ctx)
    const call = `${key}\0${ctx.session.toolUseId}`
    const prior = this.entries.get(key)?.get(this.calls.get(call) ?? '')
    if (prior) return this.view(prior)
    const mark = `AGH_FG_${randomUUID().slice(0, 8)}:`
    const posix = ctx.platform.shell === 'posix'
    ripgrepDirectory ??= dirname(ripgrepPath())
    const body = posix ? oneShotScript(command, mark, ripgrepDirectory) : undefined
    // A sealed launch may execute before open returns. Admit the job before sending its script.
    const releaseSlot = this.jobs.capacity.reserve(this.jobs.table(ctx), 1)
    const number = ++this.counter(key).commands
    const log = new OutputLog(join(this.logDir(key), `c${String(number).padStart(4, '0')}.log`))
    let handle: SandboxProcess
    try {
      const shell = this.shellName(ctx, ctx.platform.shell)
      const open = (argv: string[]) => this.jobs.open(withCommandEnv(ctx), argv, ctx.cwd, undefined, body)
      try {
        handle = await open(
          shell === 'bash' ? BASH_ARGV : shell === 'sh' ? SH_ARGV : [SHELL_SENTINEL, command],
        )
      } catch (error) {
        // A missing executable never ran the script, so starting again with sh is safe.
        if (shell !== 'bash' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        this.withoutBash.add(key)
        handle = await open(SH_ARGV)
      }
    } catch (error) {
      log.close()
      throw error
    } finally {
      releaseSlot()
    }
    let job: Job
    try {
      job = this.jobs.add(ctx, jobView('shell', command, ctx.cwd), () => handle.close())
    } catch (error) {
      log.close()
      await handle.close()
      throw error
    }
    const entry: Entry = { job, log, outputBytes: 0, terminate: () => handle.signal('SIGTERM') }
    const entries = this.entries.get(key) ?? new Map<string, Entry>()
    this.entries.set(key, entries)
    entries.set(job.view.id, entry)
    this.prune(ctx)
    // The registry lets a kept job go at session close through this.
    if (handle.release) job.release = () => handle.release!()
    if (handle.pid) job.view.pid = handle.pid
    this.calls.set(call, job.view.id)
    // The registry ends the job; when it has, the time is noted and the output file closed.
    const finish = job.finish
    job.finish = (code) => {
      const running = job.view.code === null
      finish(code)
      if (!running || job.view.code === null) return
      entry.endedAt = Date.now()
      log.close()
    }
    let deliveryFailed = false
    const ended = new RegExp(`\\n?${mark}(-?\\d+)\\n?`)
    const exiting = `${mark}exit\n`
    // Whatever stream a chunk arrived on, the model reads one stream in arrival order.
    const output = (text: string) => {
      if (!text) return
      entry.outputBytes += Buffer.byteLength(text)
      log.write(text)
      job.activeAt = Date.now()
      job.capture.append(job.view, job.position, { stream: 'stdout', text }, job.activeAt - job.startedAt)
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
    return this.view(entry)
  }
  /**
   * The interpreter this session's next command starts under. `start` launches by this answer, so
   * what the model is told about its shell and what runs its commands cannot differ: bash, until a
   * launch finds the sandbox has none and the session's commands move to `sh`.
   */
  shellName(ctx: JobOwner, dialect: 'posix' | 'powershell'): 'bash' | 'sh' | 'pwsh' {
    if (dialect !== 'posix') return 'pwsh'
    return this.withoutBash.has(ownerKey(ctx)) ? 'sh' : 'bash'
  }
  /**
   * Make a command a background task: it gets the session's next task number, and its output file
   * takes that name. A command that is already one keeps its number. `awaited` marks a command the
   * model was waiting on when its call's time ran out, as opposed to one it started in the background.
   */
  background(ctx: JobOwner, id: string, awaited = false): TaskView {
    const entry = this.entry(ctx, id)
    if (awaited) entry.awaited = true
    if (!entry.taskId) {
      entry.taskId = `t${++this.counter(ownerKey(ctx)).tasks}`
      entry.log.rename(`${entry.taskId}.log`)
    }
    return this.view(entry)
  }
  /** The session's command with this task number. */
  findTask(ctx: JobOwner, taskId: string): TaskView | undefined {
    for (const entry of this.entries.get(ownerKey(ctx))?.values() ?? [])
      if (entry.taskId === taskId) return this.view(entry)
    return undefined
  }
  /** One of the session's commands by job id, with its output. */
  find(ctx: JobOwner, id: string): TaskView | undefined {
    const entry = this.entries.get(ownerKey(ctx))?.get(id)
    return entry && this.view(entry)
  }
  /** The session's commands in the order they started, without their output. */
  list(ctx: JobOwner): TaskView[] {
    return [...(this.entries.get(ownerKey(ctx))?.values() ?? [])].map((entry) => this.summary(entry))
  }
  /**
   * The ended background tasks whose end no tool result showed the model, without their output:
   * oldest end first, at most the newest `REPORT_LIMIT`.
   */
  reports(ctx: JobOwner): TaskView[] {
    return this.reported(ownerKey(ctx)).map((entry) => this.summary(entry))
  }
  /**
   * A tool result shows, or is about to show, the model how this job ended (a stop, a cancelled
   * call), so no task report is due for it.
   */
  acknowledge(ctx: JobOwner, id: string): void {
    const entry = this.entries.get(ownerKey(ctx))?.get(id)
    if (entry) entry.acknowledged = true
  }
  async wait(
    ctx: JobOwner & Pick<ToolContext, 'signal'>,
    id: string,
    ms: number,
    /** Return once the command itself has ended, though processes it backgrounded still run. */
    opts: { foreground?: boolean } = {},
  ): Promise<TaskView> {
    const entry = this.entry(ctx, id)
    return this.view(entry, await this.jobs.wait(ctx, id, ms, opts))
  }
  /**
   * Stop a command and its process group. With `graceful` the group is first asked to terminate and
   * has a few seconds to exit before it is killed.
   */
  async kill(ctx: JobOwner, id: string, graceful = false): Promise<TaskView> {
    const entry = this.entry(ctx, id)
    const job = entry.job
    if (job.view.status === 'running' || job.cleanupPending) {
      const { status, code } = job.view
      job.view.code = null
      job.view.status = 'killed'
      try {
        if (graceful) {
          let timer: ReturnType<typeof setTimeout> | undefined
          await entry.terminate().catch(() => undefined)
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
    return this.view(entry)
  }
  private forget(key: string): void {
    for (const entry of this.entries.get(key)?.values() ?? []) entry.log.close()
    this.entries.delete(key)
    this.withoutBash.delete(key)
    // The session's output files go with it.
    if (this.counters.delete(key)) rmSync(dirname(this.logDir(key)), { recursive: true, force: true })
    for (const call of this.calls.keys()) if (call.startsWith(`${key}\0`)) this.calls.delete(call)
  }
  /** Closes the session in the registry, which stops its commands or lets the kept ones go. */
  async closeSession(key: string, lane?: string): Promise<void> {
    await this.jobs.closeSession(key, lane)
    for (const owner of new Set([...this.entries.keys(), ...this.counters.keys(), ...this.withoutBash]))
      if (lane === undefined ? owner.startsWith(`${key}\0`) : owner === `${key}\0${lane}`) this.forget(owner)
  }
  async dispose(): Promise<void> {
    try {
      await this.jobs.dispose()
    } finally {
      for (const owner of new Set([...this.entries.keys(), ...this.counters.keys()])) this.forget(owner)
      if (this.ownRoot) rmSync(this.ownRoot, { recursive: true, force: true })
      this.ownRoot = undefined
    }
  }
}

const registries = new WeakMap<ShellJobs, MinTasks>()
/** The task bookkeeping of one registry; the shell tool, `stop` and the hooks share it. */
export function minTasksFor(jobs: ShellJobs): MinTasks {
  let tasks = registries.get(jobs)
  if (!tasks) {
    tasks = new MinTasks(jobs)
    registries.set(jobs, tasks)
  }
  return tasks
}
