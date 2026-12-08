import type { ToolContext, ToolResult } from '@agnes/extension-api'
import { failureCode, toolFailure } from '../../tools-core/src/guards/feedback.js'
import { guardedCommandResult } from '../../tools-core/src/guards/output.js'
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
import { JOB_CAPTURE_LIMIT_BYTES, type ShellJobs } from './registry.js'

// The same advice the tools-core shell gives. The command's stdout and [stderr] are already above
// it, so it points there: sending the model to job_output for a finished command only repeats them.
const COMMAND_FAILED =
  'Command failed; inspect the output and current state, correct the command/arguments, then retry.'

/** A job that reached its capture limit kept only the start of its output; the guard says so. */
export const captured = (job: { truncated: boolean; status: string }) => ({
  ...(job.truncated ? { captureLimitBytes: JOB_CAPTURE_LIMIT_BYTES, captureTailComplete: true } : {}),
  ...(job.status === 'running' ? { captureOpen: true } : {}),
})

export function commandOutput(
  job: {
    stdout: string
    stderr: string
    truncated: boolean
    incompleteStreams?: Partial<Record<'stdout' | 'stderr', boolean>>
    startsMidLine?: Partial<Record<'stdout' | 'stderr', boolean>>
  },
  markOpen = true,
) {
  const stream = (key: 'stdout' | 'stderr') => {
    if (!markOpen && !job.truncated) return job[key]
    const marker = '[Incomplete captured line] '
    const text = job.startsMidLine?.[key] && job[key] ? marker + job[key] : job[key]
    if (!text || text.endsWith('\n') || !(job.incompleteStreams?.[key] ?? job.truncated)) return text
    const start = text.lastIndexOf('\n') + 1
    return text.startsWith(marker, start) ? text : text.slice(0, start) + marker + text.slice(start)
  }
  return stream('stdout') + (job.stderr ? '\n[stderr]\n' + stream('stderr') : '')
}

export async function runShellJob(
  jobs: ShellJobs,
  args: {
    command: string
    cwd?: string
    background?: boolean
    timeoutMs?: number
    timeoutToBackground?: boolean
    persistent?: boolean
    shell?: import('./persistent-shell.js').ShellName
    sessionId?: string
  },
  ctx: ToolContext,
  observationMs = FOREGROUND_WAIT_MAX_MS,
): Promise<ToolResult> {
  let id: string | undefined
  try {
    const started =
      args.persistent || args.sessionId
        ? await jobs.startPersistent(args.command, args.cwd, ctx, args.shell, args.sessionId)
        : await jobs.start(args.command, args.cwd ?? ctx.cwd, ctx)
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
    const continues = args.timeoutToBackground !== false
    const boundedMs = continues ? Math.min(ownWaitMs, observationMs) : ownWaitMs
    const { waitMs, capped } = args.background
      ? { waitMs: ownWaitMs, capped: false }
      : deadlineWait(ctx, boundedMs, { continues })
    const job = args.background ? started : await jobs.wait(ctx, id, waitMs, { foreground: true })
    const hint = jobToolsHint(ctx, id)
    if (job.status === 'running' && job.foregroundCode === undefined) {
      if (!args.background && args.timeoutToBackground === false) {
        await jobs.kill(ctx, id)
        jobs.acknowledge(ctx, id)
        const text = capped
          ? `${commandOutput(job)}\n${notes.join('\n')}\n[${deadlineStop(ctx, waitMs)}; job ${id} and its process group were killed. ${DEADLINE_ADVICE}]`
          : `${commandOutput(job)}\n${notes.join('\n')}\n${timeoutGuidance(ctx, args.command, args.cwd ?? ctx.cwd, !job.stdout && !job.stderr)}\n[timed out after ${waitMs}ms; job ${id} and its process group were killed]`
        return {
          ...(ctx.collapseRepeatedOutput
            ? await guardedCommandResult(ctx, text, captured(job))
            : { content: [{ type: 'text' as const, text }] }),
          isError: true,
          details: { code: capped ? 'SHELL_TURN_DEADLINE' : 'SHELL_TIMEOUT' },
        }
      }
      return {
        ...(await guardedCommandResult(
          ctx,
          `${commandOutput(job)}${job.truncated ? '\n[capture limit reached; some output was omitted]' : ''}${job.stdout || job.stderr || job.truncated ? '\n' : ''}${notes.length ? notes.join('\n') + '\n' : ''}background job ${id} started${args.background ? '' : capped ? ` (foreground wait ${deadlineYield(ctx, waitMs, ownWaitMs)}; the same process continues)` : boundedMs < ownWaitMs ? ` (foreground wait stopped at ${waitMs}ms, the most one call waits (requested ${ownWaitMs}ms); the same process continues)` : ` (foreground wait reached ${waitMs}ms; the same process continues)`}; ${hint}${capped ? `. ${DEADLINE_ADVICE}` : ''}`,
          { structured: { jobId: id, status: 'running' }, ...captured(job) },
        )),
        details: {
          jobId: id,
          status: 'running',
          ...(started.sessionId ? { sessionId: started.sessionId } : {}),
        },
      }
    }
    // The command has ended. Its code is the job's, or its own while what it backgrounded still runs.
    const code = job.status === 'running' ? (job.foregroundCode as number) : job.code
    // This result tells the model how the job ended; a completion notice would only repeat it.
    if (job.status !== 'running') jobs.acknowledge(ctx, id)
    const ended = job.status === 'failed' && job.signal ? `\n${signalNote(args.command, job.signal)}` : ''
    const kept =
      job.status === 'running'
        ? `\n[processes this command started in the background (with & or nohup) keep running as background job ${id}; ${hint}]`
        : ''
    const outputNotes = commandNotes(ctx, job.signal ? -1 : (code ?? -1), job.stdout, job.stderr)
    if (job.detachedOutput) outputNotes.push(DETACHED_OUTPUT_NOTE)
    return {
      ...(await guardedCommandResult(
        ctx,
        `${shellGuidance(ctx, args.command, job.stoppedProcesses)
          .map((note) => `${note}\n`)
          .join(
            '',
          )}${commandOutput(job)}${outputNotes.map((note) => `\n${note}`).join('')}${ended}${kept}${code === 0 ? '' : `\n${COMMAND_FAILED}`}\n[exit ${code}]${job.truncated ? ' [capture limit reached]' : ''}`,
        { structured: { jobId: id, status: job.status }, ...captured(job) },
      )),
      ...(code === 0 ? {} : { isError: true }),
      details: {
        jobId: id,
        status: job.status,
        code,
        ...(job.sessionId ? { sessionId: job.sessionId } : {}),
      },
    }
  } catch (e) {
    if (id && ctx.signal.aborted) await jobs.kill(ctx, id)
    // Once the job has an id the command is running or has run, so whatever failed after that was
    // reading its result. Saying it could not start would invite running it a second time.
    else if (id)
      return toolFailure(
        ctx,
        'SHELL_JOB_UNREAD',
        `command started as job ${id}, but its result could not be read; it may still be running or may have finished. Check job_output for ${id} or job_list before running it again.`,
      )
    if (!id && (e as { code?: string }).code === 'SANDBOX_UNAVAILABLE')
      return toolFailure(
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
            'persistent shell is busy; wait for its running job with job_output before submitting another command',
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
                  'session job limit reached; use job_list and stop an unneeded running job with job_kill',
                ]
              : message === 'job cwd must be readable'
                ? ['SHELL_CWD_UNREADABLE', 'cwd must be readable; use ls to choose an accessible directory']
                : [
                    'SHELL_JOB_FAILED',
                    'command could not be started or continued; inspect job_list/job_output and current state, then choose an accessible cwd and supported interpreter',
                  ]
    return toolFailure(ctx, failureCode(e, reason[0]), reason[1])
  }
}
