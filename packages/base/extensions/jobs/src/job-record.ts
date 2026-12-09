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
  refreshChild?: () => Promise<ChildJobListing | undefined>
  /** The child's newest message as last read; a child reports one message, never a stream. */
  childText?: string
}
export const captureBounds = (job: Job): ShellJobView['capture'] =>
  job.view.kind === 'child' && job.view.truncated
    ? { kind: 'child-transcript', limitCodeUnits: CHILD_OUTPUT_LIMIT }
    : job.capture.bounds()
export const copy = (job: Job) => {
  const view = job.capture.preview(job.view)
  const capture = captureBounds(job)
  if (capture) view.capture = capture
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
  const page = cursors.read(
    owner,
    job.view.id,
    job.position,
    job.capture.tail(job.view, 'stdout'),
    job.capture.tail(job.view, 'stderr'),
    cursor,
  )
  const capture = captureBounds(job)
  return {
    ...job.view,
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

/** Reserve the command's slot while its persistent interpreter starts. Completed, clean jobs are evictable. */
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

  reserveCommand(jobs: Map<string, Job>) {
    this.available(jobs, 2)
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
