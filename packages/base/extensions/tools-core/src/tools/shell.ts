import { SHELL_SENTINEL, type ToolResult } from '@agnes/extension-api'
import { defineTool } from '@agnes/plugin-runtime'
import { type ShellJobs, standaloneShellJobs } from '../../../jobs/src/registry.js'
import { runShellJob, type ShellTweaks } from '../../../jobs/src/shell.js'
import { failureCode, shellFailure } from '../guards/feedback.js'
import { noteShellActivity } from '../guards/observed.js'
import { guardedCommandResult, shellFields, toolReach } from '../guards/output.js'
import {
  commandNotes,
  DEADLINE_ADVICE,
  deadlineStop,
  deadlineWait,
  shellGuidance,
  shellSetupFailure,
  timeoutGuidance,
} from '../shell-guidance.js'
import { ShellParams, ShellPlainModelParams } from './schemas.js'

export { SHELL_SENTINEL }

// Used only when the host states no default, so an older host keeps the default it always had.
const DEFAULT_FOREGROUND_MS = 120_000

/** Catch a literal attachment argument in the first Get-Content, including an assignment. */
function powerShellAttachmentPath(command: string): string | undefined {
  const head = /^\s*(?:\$\w+\s*=\s*)?Get-Content[ \t]+/iu.exec(command)
  if (!head) return undefined
  const pathArg = command
    .slice(head[0].length)
    .replace(/^(?:(?:-Raw|-LiteralPath|-Path|-Encoding[ \t]+[\w-]+)[ \t]+)*/iu, '')
  return /^(?:\([ \t]*)?(["']?)(session-file:\/\/[1-9][0-9]*\/[1-9][0-9]*)\1(?=$|[\s,;|)])/u.exec(
    pathArg,
  )?.[2]
}

/** Bench build only: the short description `short-shell-text` gives the model. */
const shortDescription = (defaultTimeoutMs: number) =>
  `Run a bash command line and return its output and exit code. Foreground calls share one shell, so cwd and environment persist. A foreground command is killed after timeoutMs (default ${Math.round(defaultTimeoutMs / 1000)} s). For a command that may run longer, set a larger timeoutMs, or start it with background:true and wait with job_output. Processes started with & or nohup keep running after the call. job_list and job_kill show and stop background jobs.`

export function createShellTool(
  jobs?: ShellJobs,
  observationMs?: number,
  tweaks: ShellTweaks & { defaultTimeoutMs?: number } = {},
) {
  if (
    observationMs !== undefined &&
    (!Number.isInteger(observationMs) || observationMs < 1000 || observationMs > 30000)
  )
    throw new Error('shell observation window must be an integer from 1000 to 30000 ms')
  return defineTool({
    name: 'shell',
    description: tweaks.shortText
      ? shortDescription(tweaks.defaultTimeoutMs ?? 120_000)
      : observationMs === undefined
        ? 'Run a command line in the session shell (the runtime context tells you which shell dialect is active). Output is captured; long output is stored as an artifact. timeoutMs sets how long the call may run: without it a default applies, a longer value is granted up to a maximum the deployment sets, and a larger request is capped there. background starts a session-owned job. A foreground timeout stops the process group and returns its partial output and exit code 124. Set timeoutToBackground:true to keep the job running after the timeout or after 5 minutes, whichever is first. Processes the command starts with & or nohup keep running as its job after the command ends; any other process it leaves behind is stopped with it. Use job_output, job_list and job_kill to monitor or stop jobs. You are told when a background job finishes, so do not sleep and poll for it; call job_output (it can wait up to 5 minutes) only when you are blocked on the result. Foreground calls reuse the session interpreter where supported, preserving cwd and environment. Set persistent:false for a fresh command. A reset is reported if interpreter state was lost. sessionId selects an existing persistent shell. A busy shell refuses another command until the previous job finishes. Killing a persistent command closes its shell.'
        : `Run a command line in the session shell (the runtime context tells you which shell dialect is active). Output is captured; long output is stored as an artifact. timeoutMs sets how long the call may run: without it a default applies, a longer value is granted up to a maximum the deployment sets, and a larger request is capped there. background starts a session-owned job. A foreground wait ends at the timeout or after ${observationMs}ms, whichever is first, and the same process then continues as a background job unless timeoutToBackground is false (then it is killed at the timeout). Processes the command starts with & or nohup keep running as its job after the command ends; any other process it leaves behind is stopped with it. Use job_output, job_list and job_kill to monitor or stop jobs. You are told when a background job finishes, so do not sleep and poll for it; call job_output (it can wait up to 5 minutes) only when you are blocked on the result. Foreground calls reuse the session interpreter where supported, preserving cwd and environment. Set persistent:false for a fresh command. A reset is reported if interpreter state was lost. sessionId selects an existing persistent shell. A busy shell refuses another command until the previous job finishes. Killing a persistent command closes its shell.`,
    parameters: ShellParams,
    ...(tweaks.plainArgs ? { modelParameters: ShellPlainModelParams } : {}),
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
      costHint: {},
      deferLoading: false,
      commandArg: 'command',
    },
    async execute(args, ctx): Promise<ToolResult> {
      if (ctx.platform.shell === 'powershell' && (args.shell === undefined || args.shell === 'pwsh')) {
        const path = powerShellAttachmentPath(args.command)
        if (path)
          return shellFailure(
            ctx,
            'SHELL_ATTACHMENT_REFERENCE',
            toolReach(ctx, 'read') === 'callable'
              ? `Use read with path ${JSON.stringify(path)} and page with offset and limit. For PowerShell processing, use read with the same path and save_to set to a new workspace file, then pass the saved path to Get-Content.`
              : 'PowerShell cannot open a session attachment directly. Request an accessible workspace file.',
          )
      }
      const reviewedCwd = args.cwd === undefined ? undefined : await ctx.fs.resolveResource?.(args.cwd)
      if (jobs && (ctx.platform.shell === 'posix' || ctx.sandbox.openProcess)) {
        const result = await runShellJob(
          jobs,
          reviewedCwd ? { ...args, cwd: reviewedCwd } : args,
          ctx,
          observationMs,
          tweaks,
        )
        const details = result.details
        const unavailable =
          details &&
          typeof details === 'object' &&
          !Array.isArray(details) &&
          details.code === 'SHELL_JOB_BACKEND_UNAVAILABLE'
        if (args.background || args.persistent || args.sessionId || !unavailable) return result
      }
      const cwd = reviewedCwd ?? (await ctx.fs.resolveResource?.(args.cwd ?? ctx.cwd)) ?? args.cwd ?? ctx.cwd
      if (args.background)
        return shellFailure(
          ctx,
          'SHELL_BACKGROUND_UNAVAILABLE',
          'background execution is unavailable here; configure the session jobs extension or run the command in the foreground',
        )
      // The call runs for the preset default unless the caller asks for time, and a caller may ask for
      // up to the call's limit (`ctx.timeoutMs`, which the deployment sets for this tool); a request
      // beyond it is capped, never refused. There is no background mode to fall back on, so this is
      // how a long command gets its time, and the limit is what keeps one command from holding a
      // session open for as long as the model likes.
      // Only a positive whole number is a request: `Math.min(NaN, limit)` is `NaN`, and zero or a
      // negative would ask for no time at all. The parameter schema rejects all three, but this clamp
      // exists precisely because the host is not trusted to have bounded the model before `execute`
      // runs, so it has to hold on its own.
      const asked = args.timeoutMs
      const requested = typeof asked === 'number' && Number.isInteger(asked) && asked > 0 ? asked : undefined
      const ownTimeoutMs = Math.min(requested ?? ctx.defaultTimeoutMs ?? DEFAULT_FOREGROUND_MS, ctx.timeoutMs)
      // In a turn with a time limit the command also stops short of the turn's deadline.
      const { waitMs: timeoutMs, capped: deadlineCapped } = deadlineWait(ctx, ownTimeoutMs)
      let r: Awaited<ReturnType<typeof ctx.exec>>
      const startedAt = Date.now()
      try {
        r = await ctx.exec([SHELL_SENTINEL, args.command], {
          cwd,
          timeoutMs,
          env: { PYTHONUNBUFFERED: '1', PYTHONUTF8: '1', WORKSPACE: ctx.cwd, AGH_WORKSPACE: ctx.cwd },
        })
      } catch (e) {
        // A refusal to launch (no interpreter, sandbox denial) is reported to the model as a failed
        // call, which it can react to, rather than as an exception that ends the turn.
        const setup = await shellSetupFailure(ctx, e)
        if (setup) return setup
        const code = failureCode(e, 'SHELL_START_FAILED')
        return shellFailure(
          ctx,
          code,
          `command could not be started (${code}); check the selected interpreter and cwd with available file tools; choose an allowed command or ask the user to adjust access.`,
        )
      }
      noteShellActivity(ctx.session.key)
      const parts: string[] = shellGuidance(ctx, args.command, r.stoppedProcesses)
      if (r.stdout) parts.push(r.stdout.replace(/\n$/, ''))
      if (r.stderr) parts.push(`[stderr]\n${r.stderr.replace(/\n$/, '')}`)
      parts.push(...commandNotes(ctx, r.code, r.stdout, r.stderr))
      // An executor that reports nothing (a third-party seam) still has the kernel's cut-off behind it,
      // so only then is a killed-looking result that took the whole limit read as the timeout it was.
      const timedOut = r.timedOut ?? (r.code < 0 && Date.now() - startedAt >= timeoutMs)
      const fields = shellFields(ctx, r, r.code, timedOut)
      if (timedOut) {
        // Last line on purpose, and no exit line: the code of a killed command says nothing, and the UI
        // reads an `[exit N]` line only when it ends the text.
        if (r.truncated) parts.push('[output truncated by sandbox]')
        if (deadlineCapped) {
          parts.push(
            `[${deadlineStop(ctx, timeoutMs)}. The command and the processes in its process group were killed; the output above is what was captured, and the command may have taken partial effect. ${DEADLINE_ADVICE}]`,
          )
          return {
            ...(await guardedCommandResult(ctx, parts.join('\n'), r.stderr, {
              ...fields,
              code: 'SHELL_TURN_DEADLINE',
            })),
            isError: true,
          }
        }
        parts.push(timeoutGuidance(ctx, args.command, cwd, !r.stdout && !r.stderr))
        parts.push(
          `[timed out after ${timeoutMs}ms${requested !== undefined && requested > timeoutMs ? ` (requested ${requested}ms, capped)` : ''}: the command and the processes in its process group were killed; the output above is what was captured, and the command may have taken partial effect. Check the current state before retrying, and split the work into shorter steps or ask for a longer timeoutMs (capped by the deployment).]`,
        )
        return {
          ...(await guardedCommandResult(ctx, parts.join('\n'), r.stderr, {
            ...fields,
            code: 'SHELL_TIMEOUT',
          })),
          isError: true,
        }
      }
      if (r.code !== 0 && !tweaks.noRetryHint)
        parts.push(
          'Command failed; inspect the output and current state, correct the command/arguments, then retry.',
        )
      parts.push(
        `[exit ${fields.exitCode ?? 'unknown'}]${r.truncated ? ' [output truncated by sandbox]' : ''}`,
      )
      const out = await guardedCommandResult(ctx, parts.join('\n'), r.stderr, {
        ...fields,
        ...(r.code !== 0 ? { code: 'SHELL_EXIT' } : {}),
      })
      return { ...out, ...(r.code !== 0 ? { isError: true } : {}) }
    },
  })
}
export const shellTool = createShellTool(standaloneShellJobs)
