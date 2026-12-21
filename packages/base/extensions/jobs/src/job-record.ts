import { randomUUID } from 'node:crypto'
import { CHILD_OUTPUT_LIMIT, type ChildJobListing, type ShellJobView } from './child-jobs.js'
import type { OutputCapture } from './output-capture.js'
import type { OutputCursors, OutputPosition } from './output-cursor.js'
import type { PtyInteraction } from './pty-interaction.js'

export interface Job {
  pty?: PtyInteraction
  view: ShellJobView
  /** When the registry took the job on; a read of a running job says how long it has run. */
  startedAt: number
  finishedAt?: number
  childIdle?: boolean
  childTerminal?: boolean
  readOnly?: boolean
  /** Last output, input or read; an idle persistent shell or terminal is closed from it. */
  activeAt: number
  capture: OutputCapture
  position: OutputPosition
  cleanupPending?: boolean
  done: Promise<ShellJobView>
  /** Settles when the command itself has ended, even while processes it backgrounded still run. */
  foreground: Promise<void>
  /** The command's shell has waited for what it backgrounded and is exiting; only output may remain. */
  shellExiting?: boolean
  finish(code: number | null): void
  endForeground(code: number): void
  stop(): Promise<void>
  /** Let go of the job's own process without stopping it, where the Host supports that. */
  release?(): Promise<void>
  /** Let go of at session close: no completion is reported for it afterwards. */
  released?: boolean
  refreshChild?: () => Promise<ChildJobListing | undefined>
  /** The child's newest message as last read; a child reports one message, never a stream. */
  childText?: string
}
export const captureBounds = (job: Job): ShellJobView['capture'] =>
  job.view.kind === 'child' && job.view.truncated
    ? { kind: 'child-transcript', limitCodeUnits: CHILD_OUTPUT_LIMIT }
    : job.capture.bounds()
/** A stream whose last line has no newline yet may still grow while its job, or what it detached, runs. */
const incompleteStreams = (view: ShellJobView, text: Pick<ShellJobView, 'stdout' | 'stderr'>) => {
  const open = view.code === null || view.detachedOutput === true
  const incomplete = (stream: 'stdout' | 'stderr') => open && !text[stream].endsWith('\n')
  return { stdout: incomplete('stdout'), stderr: incomplete('stderr') }
}
export const copy = (job: Job) => {
  const view = job.capture.preview(job.view)
  const capture = captureBounds(job)
  if (capture) view.capture = capture
  view.incompleteStreams = incompleteStreams(job.view, view)
  return view
}
export const copySummary = (outputLimit?: number) => (job: Job) => {
  const view = job.capture.summary(job.view, outputLimit)
  const capture = captureBounds(job)
  if (capture) view.capture = capture
  return view
}

export function jobView(kind: ShellJobView['kind'], command: string, cwd: string): ShellJobView {
  return {
    id: randomUUID(),
    owner: 'agent',
    ownerSessionId: '',
    kind,
    command: command.slice(0, 2048),
    cwd,
    status: 'running',
    code: null,
    stdout: '',
    stderr: '',
    truncated: false,
  }
}

export function outputPage(job: Job, cursors: OutputCursors, owner: string, cursor?: string) {
  const tail = { stdout: job.capture.tail(job.view, 'stdout'), stderr: job.capture.tail(job.view, 'stderr') }
  const page = cursors.read(owner, job.view.id, job.position, tail.stdout, tail.stderr, cursor)
  const capture = captureBounds(job)
  return {
    ...job.view,
    incompleteStreams: incompleteStreams(job.view, tail),
    startedAt: job.startedAt,
    ...page,
    capture,
    // Stream reads page the rolling tail. A foreground shell preview also has the retained prefix.
    cursorSlice:
      cursor !== undefined || capture?.kind === 'prefix-tail'
        ? { stdoutBytes: Buffer.byteLength(page.stdout), stderrBytes: Buffer.byteLength(page.stderr) }
        : undefined,
  }
}

/** Keep handoff slots available while a process starts. Completed, clean jobs are evictable. */
export class JobCapacity {
  private readonly reserved = new WeakMap<Map<string, Job>, number>()
  constructor(private readonly limit: number) {}

  private available(jobs: Map<string, Job>, needed: number) {
    const reserved = this.reserved.get(jobs) ?? 0
    if (jobs.size + reserved + needed <= this.limit) return
    let occupied = reserved
    for (const job of jobs.values()) if (job.view.status === 'running' || job.cleanupPending) occupied++
    if (occupied + needed > this.limit)
      throw new Error('session job limit reached; close a running job first')
  }

  reserve(jobs: Map<string, Job>, needed: 1 | 2) {
    this.available(jobs, needed)
    this.reserved.set(jobs, (this.reserved.get(jobs) ?? 0) + 1)
    return () => this.reserved.set(jobs, this.reserved.get(jobs)! - 1)
  }

  evict(jobs: Map<string, Job>): string | undefined {
    this.available(jobs, 1)
    if (jobs.size < this.limit) return
    const old = [...jobs].find(([, job]) => job.view.status !== 'running' && !job.cleanupPending)!
    jobs.delete(old[0])
    return old[0]
  }
}

/** Model view retains active controls and five recent summaries, never output. */
export function recentJobs(all: Job[]) {
  const active = (j: Job) => j.view.status === 'running' || j.childIdle || j.cleanupPending
  const ended = all
    .filter((j) => !active(j))
    .reverse()
    .sort((a, b) => (b.finishedAt ?? b.activeAt) - (a.finishedAt ?? a.activeAt))
  return [...all.filter(active), ...ended.slice(0, 5)].map((job) => {
    const v = job.view
    const line = v.command.split(/[\r\n]/, 1)[0] ?? ''
    return {
      jobId: v.id,
      kind: v.kind,
      status: v.status,
      exitCode: v.code,
      elapsedMs: Math.max(0, (job.finishedAt ?? (active(job) ? Date.now() : job.activeAt)) - job.startedAt),
      command: line.slice(0, 120) + (v.command.length > 120 || line.length !== v.command.length ? '…' : ''),
      ...(v.sessionId ? { sessionId: v.sessionId } : {}),
      ...(v.signal ? { signal: v.signal } : {}),
      ...(v.childStatus ? { childStatus: v.childStatus } : {}),
      ...(job.readOnly ? { readOnly: true } : {}),
      ...(job.cleanupPending ? { cleanupPending: true } : {}),
    }
  })
}
