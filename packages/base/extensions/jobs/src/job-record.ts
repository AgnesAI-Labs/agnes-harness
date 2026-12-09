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
