import type { ToolContext, ToolResult } from '@agnes/extension-api'
import { failureCode, shellFailure } from '../../tools-core/src/guards/feedback.js'
import { noteShellActivity } from '../../tools-core/src/guards/observed.js'
import {
  type CaptureBounds,
  guardedCommandResult,
  shellFields,
  toolReach,
} from '../../tools-core/src/guards/output.js'
import {
  commandNotes,
  DEADLINE_ADVICE,
  DETACHED_OUTPUT_NOTE,
  deadlineStop,
  deadlineWait,
  deadlineYield,
  FOREGROUND_WAIT_MAX_MS,
  jobToolsHint,
  shellGuidance,
  shellSetupFailure,
  signalNote,
  timeoutGuidance,
} from '../../tools-core/src/shell-guidance.js'
import { type OomWatch, withOomLines } from './oom-notice.js'
import { OUTPUT_OMITTED } from './output-capture.js'
import type { ShellJobs, ShellJobView } from './registry.js'

// The same advice the tools-core shell gives. The command's stdout and [stderr] are already above
// it, so it points there: sending the model to job_output for a finished command only repeats them.
const COMMAND_FAILED =
  'Command failed; inspect the output and current state, correct the command/arguments, then retry.'

/**
 * Bench build only (`tools.eval_tweaks`): drop the retry advice; say plainly what a timeout did;
 * show the model `shell` without its `description` argument.
 */
export type ShellTweaks = Readonly<{ noRetryHint?: boolean; shortText?: boolean; plainArgs?: boolean }>
/** What a foreground timeout did and the two ways to give a long command its time. */
export const timeoutNote = (waitMs: number) =>
  `[timed out after ${waitMs}ms: the command was killed. For a command that needs longer, rerun it with a larger timeoutMs, or start it with background:true and wait with job_output.]`

/** A job that reached its capture limit kept only part of its output; the guard says so. */
export const captured = (job: { status: string; capture?: CaptureBounds | undefined }) => ({
  ...(job.capture
    ? {
        captureLimitBytes:
          job.capture.kind === 'prefix-tail'
            ? (job.capture.stdoutLimitBytes ?? 0) + (job.capture.stderrLimitBytes ?? 0)
            : job.capture.limitCodeUnits,
        captureTailComplete: true,
      }
    : {}),
  ...(job.status === 'running' ? { captureOpen: true } : {}),
})

type CapturedStreams = {
  stdout: string
  stderr: string
  truncated: boolean
  incompleteStreams?: Partial<Record<'stdout' | 'stderr', boolean>>
  startsMidLine?: Partial<Record<'stdout' | 'stderr', boolean>>
  omittedAt?: Partial<Record<'stdout' | 'stderr', number>>
}

/** One stream as a result shows it: a line the capture cut, or one that may still grow, is marked. */
export function capturedStream(job: CapturedStreams, key: 'stdout' | 'stderr', markOpen = true) {
  if (!markOpen && !job.truncated) return job[key]
  const marker = '[Incomplete captured line] '
  const mark = (part: string, startsMidLine: boolean | undefined, incomplete: boolean) => {
    const text = startsMidLine && part ? marker + part : part
    if (!text || text.endsWith('\n') || !incomplete) return text
    const start = text.lastIndexOf('\n') + 1
    return text.startsWith(marker, start) ? text : text.slice(0, start) + marker + text.slice(start)
  }
  const incomplete = job.incompleteStreams?.[key] ?? job.truncated
  const cut = job.omittedAt?.[key]
  if (cut === undefined) return mark(job[key], job.startsMidLine?.[key], incomplete)
  // Both lines next to the omission were cut by the capture, whatever the rest of the stream holds.
  return (
    mark(job[key].slice(0, cut), job.startsMidLine?.[key], true) +
    OUTPUT_OMITTED +
    mark(job[key].slice(cut + OUTPUT_OMITTED.length), true, incomplete)
  )
}

export function commandOutput(job: CapturedStreams, markOpen = true) {
  return (
    capturedStream(job, 'stdout', markOpen) +
    (job.stderr ? '\n[stderr]\n' + capturedStream(job, 'stderr', markOpen) : '')
  )
}

type ShellJobArgs = {
  command: string
  cwd?: string
  background?: boolean
  timeoutMs?: number
  timeoutToBackground?: boolean
  persistent?: boolean
  shell?: import('./persistent-shell.js').ShellName
  sessionId?: string
}

/**
 * Runs one shell call. With the bench switch `oom-notice` (`jobs.oom`) the call also reports what
 * the kernel killed at the container's memory limit: kills from before the command as earlier ones,
 * kills during a foreground command with the time into it, each once, after the command's result.
 */
export async function runShellJob(
  jobs: ShellJobs,
  args: ShellJobArgs,
  ctx: ToolContext,
  observationMs?: number,
  tweaks: ShellTweaks = {},
): Promise<ToolResult> {
  const oom = jobs.oom
  if (!oom) return runShellCall(jobs, args, ctx, observationMs, tweaks)
  const lines = [oom.take()]
  const startedAt = Date.now()
  const watch = args.background ? undefined : oom.watch()
  try {
    const result = await runShellCall(jobs, args, ctx, observationMs, tweaks, watch)
    lines.push(oom.take(watch ? { startedAt, seenAt: watch.seenAt() } : undefined))
    return withOomLines(result, lines)
  } finally {
    watch?.stop()
  }
}

async function runShellCall(
  jobs: ShellJobs,
  args: ShellJobArgs,
  ctx: ToolContext,
  observationMs?: number,
  tweaks: ShellTweaks = {},
  watch?: OomWatch,
): Promise<ToolResult> {
  let id: string | undefined
  try {
    // An opt-in preset shell_observation_ms yields long foreground commands into background jobs
    // unless the caller explicitly asks for termination (timeoutToBackground: false). Without it,
    // foreground timeouts terminate the process group unless timeoutToBackground: true is requested.
    const continues =
      args.timeoutToBackground === true || (observationMs !== undefined && args.timeoutToBackground !== false)
    const implicit =
      ctx.platform.shell === 'posix' &&
      !args.background &&
      !continues &&
      args.persistent !== false &&
      (args.shell === undefined || args.shell === 'bash')
    const start = () => jobs.start(args.command, args.cwd ?? ctx.cwd, ctx, args.shell)
    let started: ShellJobView
    if (implicit || args.persistent || args.sessionId || (args.shell && args.persistent !== false)) {
      try {
        started = await jobs.startPersistent(args.command, args.cwd, ctx, args.shell, args.sessionId)
      } catch (error) {
        // A missing default executable is safe to fall back from only before the command was sent.
        if (
          !implicit ||
          args.shell ||
          args.sessionId ||
          args.persistent ||
          (error as NodeJS.ErrnoException).code !== 'ENOENT'
        )
          throw error
        started = await start()
      }
    } else started = await start()
    id = started.id
    const notes = shellGuidance(ctx, args.command)
    const requested = args.timeoutMs
    // In a turn with a time limit the foreground wait also stops short of the turn's deadline; a
    // background job is not waited on, so nothing is cut down for it.
    const ownWaitMs = Math.min(
      typeof requested === 'number' && Number.isInteger(requested) && requested > 0
        ? requested
        : (ctx.defaultTimeoutMs ?? 120000),
      Math.max(1, ctx.timeoutMs - 25),
    )
    // A wait whose process continues also ends at a fixed bound, whatever the turn has left; one that
    // kills its process at the timeout keeps the time it asked for.
    const boundedMs = continues ? Math.min(ownWaitMs, observationMs ?? FOREGROUND_WAIT_MAX_MS) : ownWaitMs
    const { waitMs, capped } = args.background
      ? { waitMs: ownWaitMs, capped: false }
      : deadlineWait(ctx, boundedMs, { continues })
    const waitStartedAt = Date.now()
    let job = args.background
      ? started
      : await jobs.wait(ctx, id, waitMs, { foreground: true, ...(watch ? { interrupt: watch.hit } : {}) })
    noteShellActivity(ctx.session.key)
    const hint = jobToolsHint(ctx, id)
    if (job.status === 'running' && job.foregroundCode === undefined) {
      // Bench build (`oom-notice`): the kernel killed a process and a grace period later the command
      // has not ended. It is handed back as it is, still running, rather than waited out or killed.
      if (watch?.fired()) {
        jobs.yieldForeground(ctx, id)
        const details = {
          ...shellFields(ctx, job, null, false),
          jobId: id,
          status: 'running',
          ...(started.sessionId ? { sessionId: started.sessionId } : {}),
        }
        return {
          ...(await guardedCommandResult(
            ctx,
            `${commandOutput(job)}${job.truncated ? '\n[capture limit reached; some output was omitted]' : ''}${job.stdout || job.stderr || job.truncated ? '\n' : ''}${notes.length ? notes.join('\n') + '\n' : ''}background job ${id} started (foreground wait stopped after ${Math.round((Date.now() - waitStartedAt) / 1000)}s; what is left of the command keeps running); ${hint}`,
            {
              stderr: capturedStream(job, 'stderr'),
              fields: details,
              capture: job.capture,
              ...captured(job),
            },
          )),
        }
      }
      if (!args.background && !continues) {
        job = await jobs.kill(ctx, id)
        jobs.acknowledge(ctx, id)
        const text = capped
          ? `${commandOutput(job)}\n${notes.join('\n')}\n[${deadlineStop(ctx, waitMs)}; job ${id} and its process group were killed. ${DEADLINE_ADVICE}]`
          : tweaks.shortText
            ? `${commandOutput(job)}\n${notes.join('\n')}\n${timeoutNote(waitMs)}`
            : `${commandOutput(job)}\n${notes.join('\n')}\n${timeoutGuidance(ctx, args.command, args.cwd ?? ctx.cwd, !job.stdout && !job.stderr)}\n[timed out after ${waitMs}ms; job ${id} and its process group were killed]`
        const details = {
          ...shellFields(ctx, job, 124, true),
          jobId: id,
          code: capped ? 'SHELL_TURN_DEADLINE' : 'SHELL_TIMEOUT',
        }
        return {
          ...(await guardedCommandResult(ctx, text, {
            stderr: capturedStream(job, 'stderr'),
            fields: details,
            capture: job.capture,
            ...captured(job),
          })),
          isError: true,
        }
      }
      const details = {
        ...shellFields(ctx, job, null, false),
        jobId: id,
        status: 'running',
        ...(started.sessionId ? { sessionId: started.sessionId } : {}),
      }
      return {
        ...(await guardedCommandResult(
          ctx,
          `${commandOutput(job)}${job.truncated ? '\n[capture limit reached; some output was omitted]' : ''}${job.stdout || job.stderr || job.truncated ? '\n' : ''}${notes.length ? notes.join('\n') + '\n' : ''}background job ${id} started${args.background ? '' : capped ? ` (foreground wait ${deadlineYield(ctx, waitMs, ownWaitMs)}; the same process continues)` : boundedMs < ownWaitMs ? ` (foreground wait stopped at ${waitMs}ms, the most one call waits (requested ${ownWaitMs}ms); the same process continues)` : ` (foreground wait reached ${waitMs}ms; the same process continues)`}; ${hint}${capped ? `. ${DEADLINE_ADVICE}` : ''}`,
          { stderr: capturedStream(job, 'stderr'), fields: details, capture: job.capture, ...captured(job) },
        )),
      }
    }
    // The command has ended. Its code is the job's, or its own while what it backgrounded still runs.
    const rawCode = job.status === 'running' ? (job.foregroundCode as number) : job.code
    const fields = shellFields(ctx, job, rawCode, false)
    const code = fields.exitCode
    // This result tells the model how the job ended; a completion notice would only repeat it.
    if (job.status !== 'running') jobs.acknowledge(ctx, id)
    const ended =
      job.status === 'failed' && job.signal
        ? `\n${signalNote(ctx.platform.shell === 'posix' ? '' : args.command, job.signal)}`
        : ''
    const kept =
      job.status === 'running'
        ? `\n[processes this command started in the background (with & or nohup) keep running as background job ${id}; ${hint}]`
        : ''
    const outputNotes = commandNotes(ctx, job.signal ? -1 : (code ?? -1), job.stdout, job.stderr)
    if (job.detachedOutput) outputNotes.push(DETACHED_OUTPUT_NOTE)
    const details = {
      ...fields,
      jobId: id,
      status: job.status,
      code,
      ...(job.sessionId ? { sessionId: job.sessionId } : {}),
    }
    return {
      ...(await guardedCommandResult(
        ctx,
        `${shellGuidance(ctx, args.command, job.stoppedProcesses)
          .map((note) => `${note}\n`)
          .join(
            '',
          )}${commandOutput(job)}${outputNotes.map((note) => `\n${note}`).join('')}${ended}${job.shellStateResetReason ? `\n[shell state reset: ${job.shellStateResetReason}]` : ''}${kept}${code === 0 || tweaks.noRetryHint ? '' : `\n${COMMAND_FAILED}`}\n[exit ${code ?? 'unknown'}]${job.truncated ? ' [capture limit reached]' : ''}`,
        { stderr: capturedStream(job, 'stderr'), fields: details, capture: job.capture, ...captured(job) },
      )),
      ...(code === 0 ? {} : { isError: true }),
    }
  } catch (e) {
    if (id && ctx.signal.aborted) await jobs.kill(ctx, id)
    // Once the job has an id the command is running or has run, so whatever failed after that was
    // reading its result. Saying it could not start would invite running it a second time.
    else if (id)
      return shellFailure(
        ctx,
        'SHELL_JOB_UNREAD',
        `command started as job ${id}, but its result could not be read; it may still be running or may have finished. ` +
          (toolReach(ctx, 'job_output') === 'callable' && toolReach(ctx, 'job_list') === 'callable'
            ? `Check job_output for ${id} or job_list before running it again.`
            : 'Check the current state before retrying. Do not start a duplicate.'),
      )
    if (!id && (e as { code?: string }).code === 'SANDBOX_UNAVAILABLE')
      return shellFailure(
        ctx,
        'SHELL_JOB_BACKEND_UNAVAILABLE',
        'command backend unavailable; run a foreground command or ask the user to configure the jobs backend.',
      )
    const setup = await shellSetupFailure(ctx, e)
    if (setup) return setup
    const message = e instanceof Error ? e.message : ''
    const reason: [string, string] =
      message.startsWith('SHELL_BUSY:') || message === 'shell is busy'
        ? [
            'SHELL_BUSY',
            toolReach(ctx, 'job_output') === 'callable'
              ? 'persistent shell is busy; wait for its running job with job_output before submitting another command'
              : 'persistent shell is busy; wait for completion or use persistent:false for independent work',
          ]
        : message === 'unsupported shell; choose bash, zsh or pwsh'
          ? ['SHELL_INVALID_INTERPRETER', 'unsupported interpreter; choose bash, zsh or pwsh']
          : message === 'shell session is closed or is not a persistent shell' ||
              message === 'persistent shell has exited'
            ? [
                'SHELL_SESSION_CLOSED',
                'persistent shell is closed; omit sessionId and start a new persistent shell',
              ]
            : message.startsWith('session job limit reached')
              ? [
                  'SHELL_JOB_LIMIT',
                  toolReach(ctx, 'job_list') === 'callable' && toolReach(ctx, 'job_kill') === 'callable'
                    ? 'session job limit reached; use job_list and stop an unneeded running job with job_kill'
                    : 'session job limit reached; wait for an existing job to finish before retrying',
                ]
              : message === 'job cwd must be readable'
                ? [
                    'SHELL_CWD_UNREADABLE',
                    toolReach(ctx, 'ls') === 'callable'
                      ? 'cwd must be readable; use ls to choose an accessible directory'
                      : 'cwd must be readable; choose an accessible directory',
                  ]
                : [
                    'SHELL_JOB_FAILED',
                    toolReach(ctx, 'job_list') === 'callable' && toolReach(ctx, 'job_output') === 'callable'
                      ? 'command could not be started or continued; inspect job_list/job_output and current state, then choose an accessible cwd and supported interpreter'
                      : 'command could not be started or continued; check current state, cwd and interpreter before retrying',
                  ]
    return shellFailure(ctx, failureCode(e, reason[0]), reason[1])
  }
}
