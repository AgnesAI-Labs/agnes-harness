import type { ToolContext, ToolResult } from '@agnes/extension-api'
import { failureCode, shellFailure } from '../../../tools-core/src/guards/feedback.js'
import { noteShellActivity } from '../../../tools-core/src/guards/observed.js'
import { byteLength, cutHead, cutTail, shellFields } from '../../../tools-core/src/guards/output.js'
import { shellSetupFailure, stoppedProcessesNote } from '../../../tools-core/src/min/shell-guidance.js'
import {
  DETACHED_OUTPUT_NOTE,
  deadlineWait,
  sandboxDenialNote,
} from '../../../tools-core/src/shell-guidance.js'
import { OUTPUT_OMITTED } from '../output-capture.js'
import type { MinTasks, TaskView } from './tasks.js'

/** The longest a call may ask to wait, in seconds; a longer request waits this long. */
export const TIMEOUT_MAX_S = 600
/** A result shows at most this many lines of output; the byte limit is the call's own. */
export const OUTPUT_MAX_LINES = 2000
/** Room left in a result for the lines written after the output. */
const NOTES_RESERVE_BYTES = 1024
/** How much of a task's output its result carries when it is delivered or the task is stopped. */
export const TASK_TAIL_BYTES = 4096
const TASK_TAIL_LINES = 100

type Captured = Pick<TaskView, 'stdout' | 'omittedAt' | 'outputBytes' | 'logPath'>

/** Whole lines from the start of `text` within both limits; a first line over the limit is cut inside. */
function headLines(text: string, maxBytes: number, maxLines: number): string {
  const cut = cutHead(text, maxBytes)
  const whole = cut.length === text.length ? cut : cut.slice(0, cut.lastIndexOf('\n') + 1) || cut
  let end = 0
  for (let line = 0; line < maxLines && end < whole.length; line++) {
    const next = whole.indexOf('\n', end)
    end = next < 0 ? whole.length : next + 1
  }
  return whole.slice(0, end)
}

/** Whole lines from the end of `text` within both limits; a last line over the limit is cut inside. */
function tailLines(text: string, maxBytes: number, maxLines: number): string {
  const cut = cutTail(text, byteLength(text) - maxBytes)
  const whole = cut.length === text.length ? cut : cut.slice(cut.indexOf('\n') + 1) || cut
  let start = whole.length
  for (let line = 0; line < maxLines && start > 0; line++)
    start = start < 2 ? 0 : whole.lastIndexOf('\n', start - 2) + 1
  return whole.slice(start)
}

/** The parts of the output on either side of what the in-memory capture dropped. */
function capturedEnds(job: Captured): [first: string, last: string] {
  const cut = job.omittedAt?.stdout
  return cut === undefined
    ? [job.stdout, job.stdout]
    : [job.stdout.slice(0, cut), job.stdout.slice(cut + OUTPUT_OMITTED.length)]
}

const endLine = (text: string) => (text && !text.endsWith('\n') ? `${text}\n` : text)

/**
 * A command's output as its result shows it: all of it within the limits, otherwise its beginning
 * and end cut on line boundaries around one line that says how much is missing and where all of it is.
 */
export function boundedOutput(job: Captured, maxBytes: number, maxLines = OUTPUT_MAX_LINES): string {
  const whole = job.omittedAt?.stdout === undefined
  if (whole && byteLength(job.stdout) <= maxBytes && job.stdout.split('\n').length <= maxLines + 1)
    return endLine(job.stdout)
  const [first, last] = capturedEnds(job)
  const head = headLines(first, Math.floor(maxBytes / 2), Math.floor(maxLines / 2))
  const tail = tailLines(last, Math.floor(maxBytes / 2), Math.floor(maxLines / 2))
  const omitted = job.outputBytes - byteLength(head) - byteLength(tail)
  return `${endLine(head)}[${omitted.toLocaleString('en-US')} bytes omitted; full output: ${job.logPath}]\n${endLine(tail)}`
}

/** The end of a task's output and where all of it is, as a delivered result or a stop shows it. */
export function taskTail(job: Captured, maxBytes = TASK_TAIL_BYTES): string {
  const tail = tailLines(capturedEnds(job)[1], maxBytes, TASK_TAIL_LINES)
  return `${endLine(tail)}${job.logPath ? `[full output: ${job.logPath}]` : ''}`
}

/** `1.2`, `34.0`: seconds with one decimal. */
const seconds = (ms: number) => (Math.max(0, ms) / 1000).toFixed(1)
/** How long a job ran, or has run so far, in whole seconds. */
export const ranSeconds = (job: Pick<TaskView, 'startedAt' | 'endedAt'>) =>
  Math.round(Math.max(0, (job.endedAt ?? Date.now()) - job.startedAt) / 1000)

const text = (value: string): ToolResult['content'] => [{ type: 'text', text: value }]

export async function runShellJob(
  jobs: MinTasks,
  args: { command: string; timeout?: number; background?: boolean },
  ctx: ToolContext,
): Promise<ToolResult> {
  let started: TaskView | undefined
  try {
    started = await jobs.start(args.command, ctx)
    const id = started.id
    noteShellActivity(ctx.session.key)
    if (args.background) {
      const task = jobs.background(ctx, id)
      return {
        content: text(
          `[background task ${task.taskId} started. Its result will be delivered when it ends; do not wait or poll. Log: ${task.logPath}. To end it early: stop ${task.taskId}]`,
        ),
        details: { jobId: id, taskId: task.taskId as string, status: 'running' },
      }
    }
    const requested = args.timeout ?? (ctx.defaultTimeoutMs ?? 120_000) / 1000
    const capped =
      requested > TIMEOUT_MAX_S
        ? `[timeout ${requested}s is over the maximum; ${TIMEOUT_MAX_S}s was used]\n`
        : ''
    // The wait also ends before the call's own limit and, in a turn with a time limit, well before
    // the turn's deadline. The command is never stopped by it.
    const { waitMs } = deadlineWait(
      ctx,
      Math.min(Math.min(requested, TIMEOUT_MAX_S) * 1000, Math.max(1, ctx.timeoutMs - 25)),
      { continues: true },
    )
    const job = await jobs.wait(ctx, id, waitMs, { foreground: true })
    const output = boundedOutput(job, Math.max(0, ctx.outputMaxBytes - NOTES_RESERVE_BYTES))
    if (job.status === 'running' && job.foregroundCode === undefined) {
      const task = jobs.background(ctx, id, true)
      const waited = waitMs % 1000 === 0 ? String(waitMs / 1000) : seconds(waitMs)
      const details = {
        ...shellFields(ctx, { ...job, stderr: '' }, null, false),
        jobId: id,
        taskId: task.taskId as string,
        status: 'running',
      }
      return {
        content: text(
          `${output}${capped}[still running after ${waited}s; now background task ${task.taskId}. Its result will be delivered when it ends; do not wait or poll. Log: ${task.logPath}. To end it early: stop ${task.taskId}]`,
        ),
        details,
        structured: details,
      }
    }
    // The command has ended. Its code is the job's, or its own while what it left running still runs.
    const left = job.status === 'running'
    const fields = shellFields(
      ctx,
      { ...job, stderr: '' },
      left ? (job.foregroundCode as number) : job.code,
      false,
    )
    const notes = [
      stoppedProcessesNote(job.stoppedProcesses),
      sandboxDenialNote(ctx, fields.signal ? -1 : (fields.exitCode ?? -1), job.stdout, ''),
      job.detachedOutput ? DETACHED_OUTPUT_NOTE : undefined,
    ].filter((note) => note !== undefined)
    const elapsed = seconds((job.endedAt ?? Date.now()) - job.startedAt)
    const exit = `[exit ${fields.exitCode ?? 'unknown'}${fields.signal ? `, ended by ${fields.signal}` : ''} in ${elapsed}s]`
    let kept = ''
    let taskId: string | undefined
    if (left) {
      const task = jobs.background(ctx, id)
      taskId = task.taskId
      kept = `\n[processes left running are background task ${taskId}. Log: ${task.logPath}. To end it: stop ${taskId}]`
    } else jobs.acknowledge(ctx, id) // This result says how the job ended; no notice is due for it.
    // A sandbox refusal is the one outcome the harness reports as a failed call; an exit status,
    // whatever it is, is the command's own result.
    const denied = job.sandboxDenial !== undefined
    const details = {
      ...fields,
      jobId: id,
      ...(taskId ? { taskId } : {}),
      status: job.status,
      ...(denied ? { code: 'SHELL_EXIT' } : {}),
    }
    return {
      content: text(`${output}${notes.map((note) => `${note}\n`).join('')}${capped}${exit}${kept}`),
      providerExecuted: true,
      exitCode: fields.exitCode,
      signal: fields.signal,
      timedOut: false,
      details,
      structured: details,
      ...(denied ? { isError: true } : {}),
    }
  } catch (e) {
    if (started && ctx.signal.aborted) {
      await jobs.kill(ctx, started.id)
      jobs.acknowledge(ctx, started.id)
      return shellFailure(ctx, 'SHELL_CANCELLED', 'the call was cancelled and the command was stopped')
    }
    // Once the job exists the command is running or has run, so whatever failed after that was
    // reading its result. Saying it could not start would invite running it a second time.
    if (started)
      return shellFailure(
        ctx,
        'SHELL_JOB_UNREAD',
        `the command started, but its result could not be read; it may still be running or may have finished. Its output is in ${started.logPath}; check it before running the command again.`,
      )
    if ((e as { code?: string }).code === 'SANDBOX_UNAVAILABLE')
      return shellFailure(
        ctx,
        'SHELL_JOB_BACKEND_UNAVAILABLE',
        'this session has no command backend, so the command did not run; tell the user.',
      )
    const setup = await shellSetupFailure(ctx, e)
    if (setup) return setup
    return e instanceof Error && e.message.startsWith('session job limit reached')
      ? shellFailure(
          ctx,
          'SHELL_JOB_LIMIT',
          'too many commands are running in this session, so the command did not start; stop a background task that is no longer needed, then run it again.',
        )
      : shellFailure(
          ctx,
          failureCode(e, 'SHELL_JOB_FAILED'),
          'the command could not be started; check that the workspace directory still exists, then run it again.',
        )
  }
}
