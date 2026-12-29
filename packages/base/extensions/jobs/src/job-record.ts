import { randomUUID } from 'node:crypto'
import { CHILD_OUTPUT_LIMIT, type ChildJobListing, type ShellJobView } from './child-jobs.js'
import type { OutputCapture } from './output-capture.js'
import type { OutputCursors, OutputPosition } from './output-cursor.js'
import type { PtyInteraction } from './pty-interaction.js'

export interface Job {
  pty?: PtyInteraction
  view: ShellJobView
  startedTurn: number | undefined
  /** When the registry took the job on; a read of a running job says how long it has run. */
  startedAt: number
  /** When the job ended; set in `finish`. */
  endedAt?: number
  /** The shell call that started it already returned its result, so a list only counts it. */
  shownInline?: true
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

/** What a job list needs beyond the job's own view, which is also its public shape and stays as it is. */
export type JobFacts = {
  startedTurn?: number | undefined
  view: ShellJobView
  /** Running, not fully stopped, or a child agent that can still take another turn. */
  alive: boolean
  readOnly: boolean
  shownInline: boolean
  startedAt: number
  endedAt?: number
}
export const jobFacts = (job: Job): JobFacts => ({
  startedTurn: job.startedTurn,
  view: copySummary()(job),
  alive:
    job.view.status === 'running' ||
    job.cleanupPending === true ||
    (job.view.kind === 'child' && job.childTerminal !== true),
  readOnly: job.readOnly === true,
  shownInline: job.shownInline === true,
  startedAt: job.startedAt,
  ...(job.endedAt === undefined ? {} : { endedAt: job.endedAt }),
})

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
