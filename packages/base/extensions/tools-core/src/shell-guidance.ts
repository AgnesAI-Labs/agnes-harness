import type { ToolContext, ToolResult } from '@agnes/extension-api'
import { failureCode, toolFailure } from './guards/feedback.js'
import { toolReach } from './guards/output.js'

const timeouts = new Map<string, number>()

export async function shellSetupFailure(ctx: ToolContext, error: unknown): Promise<ToolResult | undefined> {
  const code = failureCode(error, '')
  if (!code) return undefined
  const acl = code.startsWith('E_ACL_')
  const powerShell = code === 'E_POWERSHELL_UNAVAILABLE'

  // Only report a numeric Win32 error. A native message may contain an absolute private path.
  const setup = error as { aclScope?: unknown; win32Code?: unknown; cause?: { win32Code?: unknown } }
  const nativeCode = acl ? (setup.cause?.win32Code ?? setup.win32Code) : setup.win32Code
  const win32Code =
    typeof nativeCode === 'number' &&
    Number.isInteger(nativeCode) &&
    nativeCode > 0 &&
    nativeCode <= 0xffffffff
      ? nativeCode
      : undefined
  if (!acl && !powerShell && win32Code === undefined) return undefined
  const scope = setup.aclScope === 'workspace' || setup.aclScope === 'temp' ? setup.aclScope : undefined
  const diagnostic = {
    code,
    ...(win32Code === undefined ? {} : { win32Code }),
    ...(scope ? { aclScope: scope } : {}),
  }
  const aclTarget = scope === 'temp' ? "AGH's private temporary directory" : 'the workspace'
  const reviewWorkspace = 'Inspect permissions with agh doctor windows-acl --cwd <workspace>.'
  const review =
    scope === 'temp'
      ? 'Ask the user to review the Windows permissions of the AGH temporary directory.'
      : reviewWorkspace
  const label = win32Code === undefined ? code : `${code}, Win32 ${win32Code}`
  const message =
    code === 'E_ACL_ACCESS_DENIED'
      ? `Windows denied setting up the write restriction for ${aclTarget} (${label}). The command did not start. This account needs WRITE_DAC and WRITE_OWNER. ${review}` +
        (['ls', 'find', 'read'].every((name) => toolReach(ctx, name) === 'callable')
          ? ' For read-only work, use file tools such as ls, find or read when available.'
          : '')
      : code === 'E_ACL_STALE_INHERITANCE'
        ? `Windows found that the inherited permissions for ${aclTarget} do not match its parent (${label}). The command did not start. ${review} Ask the user to review the parent and inherited permissions before retrying.`
        : acl
          ? `Windows could not set up the workspace write restriction (${label}). The command did not start. Check the sandbox status with agh doctor before retrying.`
          : powerShell
            ? `The selected PowerShell cannot start as a managed Windows command (${label}). The command did not start. Set AGNES_POWERSHELL=auto or install a compatible PowerShell, then restart. Do not change permissions automatically.`
            : `Windows reported a process error (${label}). Check whether the command ran before retrying.`
  return { ...(await toolFailure(ctx, code, message)), details: diagnostic, structured: diagnostic }
}

/** The POSIX sandboxes' own denial wording: Seatbelt (EPERM), Landlock (EACCES) and a read-only bind (EROFS). */
const SANDBOX_DENIAL = /operation not permitted|permission denied|read-only file system/i
/** An ssh or login refusal ("Permission denied (publickey)", "Permission denied, please try again") is not a file denial. */
const AUTH_DENIAL = /permission denied(?: \([^)]*\)|, please try again)/i

/**
 * A command that ran under AGH's file sandbox, exited non-zero and printed a permission error may
 * have been stopped by the sandbox rather than by the files' own permissions. The output alone
 * cannot tell which, so the note says "may". Only a working OS backend (bubblewrap or Seatbelt)
 * reports `full`: `partial` file scope also describes full-access without a backend, where nothing
 * confines the shell, and the Windows write restriction, which reports through its own setup
 * failures. Only a turn that offers ask_user_question has someone to ask for access.
 */
export function sandboxDenialNote(
  ctx: ToolContext,
  exitCode: number,
  stdout: string,
  stderr: string,
): string | undefined {
  const enforcement = ctx.sandbox.enforcement()
  if (exitCode <= 0 || enforcement.level !== 'full' || !enforcement.scope.includes('file')) return undefined
  const denied = `${stdout}\n${stderr}`
    .split('\n')
    .some((line) => SANDBOX_DENIAL.test(line) && !AUTH_DENIAL.test(line))
  if (!denied) return undefined
  const attended = ctx.tools?.availability?.('ask_user_question').status === 'offered'
  const next = attended
    ? 'if the command needs that path, ask the user to allow access to it'
    : 'if the command needs that path, report that the sandbox blocks it'
  return `[the command reported a permission error while running inside AGH's sandbox, which may have blocked a path outside the folders this session may read or write. Prefer a path inside the workspace; ${next} instead of retrying it unchanged.]`
}

/** The notes a finished command's output earns, in the order they are shown. */
export function commandNotes(ctx: ToolContext, exitCode: number, stdout: string, stderr: string): string[] {
  return [
    packageListsNote(stdout, stderr),
    commandNetworkNote(ctx, stdout, stderr),
    sandboxDenialNote(ctx, exitCode, stdout, stderr),
  ].filter((note): note is string => note !== undefined)
}

export function commandNetworkNote(ctx: ToolContext, stdout: string, stderr: string): string | undefined {
  if (ctx.sandbox.enforcement().boundary?.contract !== 'windows-write-restricted-v1') return undefined
  const output = `${stdout}\n${stderr}`
  if (/curl:/i.test(output) && /schannel:/i.test(output) && /SEC_E_NO_CREDENTIALS|0x8009030e/i.test(output))
    return '[Windows curl could not initialize Schannel TLS credentials under the write restriction. Check connectivity using a Node HTTPS client or an OpenSSL-based curl under the same permission. This error alone does not establish a DNS or network outage; do not repeat the same request or change permissions automatically.]'
  return undefined
}
function wrapsPowerShell(command: string): boolean {
  const words = command.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? []
  if (words[0] === '&') words.shift()
  const executable =
    words
      .shift()
      ?.replace(/^["']|["']$/g, '')
      .split(/[\\/]/)
      .pop() ?? ''
  if (!/^(powershell|pwsh)(\.exe)?$/i.test(executable)) return false
  for (const word of words) {
    if (/^-f(?:ile)?$/i.test(word)) return false
    if (/^-(?:command|c)$/i.test(word)) return true
  }
  return false
}
export function shellGuidance(ctx: ToolContext, command: string, stopped = 0): string[] {
  const notes: string[] = []
  if (ctx.platform.shell === 'powershell' && wrapsPowerShell(command))
    notes.push('[the session already runs PowerShell; omit the extra powershell/pwsh -Command wrapper]')
  if (stopped > 0)
    notes.push(
      `[stopped ${stopped} descendant process(es) still running when the command ended; processes the command did not start itself with & or nohup (for example from a subshell, or a program that forked into the background) do not outlive it. ` +
        (toolReach(ctx, 'job_kill') === 'callable'
          ? 'Start long-running work such as a server with background: true]'
          : 'Keep commands in the foreground unless you can monitor and stop them safely.]'),
    )
  return notes
}

/**
 * apt's own error line for a package name it does not know. On a machine whose package lists were
 * never downloaded (a fresh container image ships without them) every name is unknown, so the note
 * names the step that usually fixes it.
 */
export function packageListsNote(stdout: string, stderr: string): string | undefined {
  return /^E: Unable to locate package /m.test(`${stdout}\n${stderr}`)
    ? '[apt found no such package; a fresh container often has no package lists yet. Run `apt-get update`, then retry the install.]'
    : undefined
}

export function timeoutGuidance(ctx: ToolContext, command: string, cwd: string, empty: boolean): string {
  const key = JSON.stringify([ctx.session.key, ctx.session.lane, cwd, command])
  const count = (timeouts.get(key) ?? 0) + 1
  timeouts.delete(key)
  timeouts.set(key, count)
  const oldest = timeouts.keys().next()
  if (timeouts.size > 256 && !oldest.done) timeouts.delete(oldest.value)
  return `[${empty ? 'the command printed no output; ' : ''}${count > 1 ? `this command has timed out ${count} times here; ` : ''}do not rerun it unchanged. Inspect the current state, split the work or request a longer timeoutMs within the deployment limit.]`
}

/** The part of a turn's time limit a foreground command leaves free for the model to wrap up. */
export const deadlineMarginMs = (timeLimitMs: number) => Math.max(15_000, Math.round(timeLimitMs * 0.05))
/** The shortest wait a command gets near the deadline, so a quick check can still run. */
const DEADLINE_FLOOR_MS = 1_000

/**
 * How long a foreground command may run in a turn with a time limit: its own timeout, cut down to the
 * time the turn has left less a margin, so one long command cannot run past the deadline with the
 * model unable to wrap up. `capped` says the turn's deadline, not the command's own timeout, decided.
 * A turn without a time limit leaves the timeout unchanged.
 */
export function deadlineWait(
  ctx: ToolContext,
  timeoutMs: number,
  opts: { continues?: boolean } = {},
): { waitMs: number; capped: boolean } {
  const limit = ctx.turnTimeLimit
  if (!limit) return { waitMs: timeoutMs, capped: false }
  const usable = limit.deadlineAt - Date.now() - deadlineMarginMs(limit.timeLimitMs)
  // A wait whose process keeps running after it ends gives control back with half the usable time
  // still left, so the model can act on what it sees; cut at the margin, one wait could take the
  // whole rest of the turn. A wait that kills its process at the cut keeps all of it.
  const allowed = Math.max(DEADLINE_FLOOR_MS, opts.continues ? Math.floor(usable / 2) : usable)
  return allowed < timeoutMs ? { waitMs: allowed, capped: true } : { waitMs: timeoutMs, capped: false }
}

/** `4m20s`, `45s`, `1h05m`: whole seconds rounded down, so the model never hears it has more. */
function duration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = total % 60
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}m`
  if (m > 0) return `${m}m${String(sec).padStart(2, '0')}s`
  return `${sec}s`
}

/** Why a capped foreground wait ended, and what the turn has left, measured when the call returns. */
export function deadlineStop(ctx: ToolContext, waitMs: number): string {
  const deadlineAt = ctx.turnTimeLimit?.deadlineAt ?? Date.now()
  const at = new Date(deadlineAt).toISOString().slice(11, 19)
  return `stopped after ${waitMs}ms because this turn's time limit is nearly up: about ${duration(deadlineAt - Date.now())} of the turn remains (deadline ${at} UTC)`
}

/** Why a capped wait whose process continues ended early, and what the turn has left. */
export function deadlineYield(ctx: ToolContext, waitMs: number, requestedMs: number): string {
  const deadlineAt = ctx.turnTimeLimit?.deadlineAt ?? Date.now()
  const at = new Date(deadlineAt).toISOString().slice(11, 19)
  return `stopped after ${waitMs}ms (requested ${requestedMs}ms) to leave time in this turn: about ${duration(deadlineAt - Date.now())} of the turn remains (deadline ${at} UTC)`
}

/** The part of a turn's time limit from which a cut-short wait also says to wrap up (`limit_note: plain`). */
const WRAP_UP_FROM = 0.75

/**
 * `model.limit_note: plain`: a capped wait whose process continues, as facts only and in seconds,
 * the unit the lean shell's `timeout` is given in. `requestedMs` is what the model asked for, before
 * anything cut it. The wrap-up advice follows only once most of the turn is used.
 */
export function plainDeadlineYield(
  ctx: ToolContext,
  waitMs: number,
  requestedMs: number,
): { text: string; wrapUp: boolean } {
  const limit = ctx.turnTimeLimit as NonNullable<ToolContext['turnTimeLimit']>
  const left = limit.deadlineAt - Date.now()
  const at = new Date(limit.deadlineAt).toISOString().slice(11, 19)
  return {
    text: `stopped after ${Math.floor(waitMs / 1000)}s (requested ${Math.floor(requestedMs / 1000)}s) because of this turn's time limit: about ${duration(left)} of the turn remains (deadline ${at} UTC)`,
    wrapUp: left <= limit.timeLimitMs * (1 - WRAP_UP_FROM),
  }
}

export const DEADLINE_ADVICE =
  'Use the time left for short steps: leave the work in its best checked state and end with a short summary.'

/**
 * The cap on one foreground observation of a process that may continue in the background.
 * An opt-in preset tools.shell_observation_ms supplies a shorter window without changing lifetime.
 * A call that asks for nothing still waits the default command timeout (two minutes). A longer
 * request waits up to five minutes, the same bound as one job_output wait: a 600 s apt-get no longer
 * parks a whole turn (it held ten minutes of a 40-minute one), and a `sleep 150; tail log` poll keeps
 * its tail instead of being moved to the background at two minutes and costing a second step.
 * In a turn with a time limit, `deadlineWait` still ends the wait well before the deadline.
 */
export const FOREGROUND_WAIT_MAX_MS = 300_000

const JOB_TOOLS = ['job_output', 'job_list', 'job_kill'] as const

/**
 * How to reach a job, naming only the job tools this request offers in full: a deferred tool named
 * here would be called without its schema. A runtime that cannot say keeps naming all three.
 */
export function jobToolsHint(ctx: Pick<ToolContext, 'tools'>, jobId: string): string {
  const availability = ctx.tools?.availability
  if (!availability) return 'use job_output, job_list or job_kill'
  // The lean tool set: the result is delivered when the task ends, and stop is its only control.
  if (availability('stop').status === 'offered')
    return `its result is delivered to you when it ends, so do not wait or poll for it; to end it early use stop with id ${jobId}`
  const offered = JOB_TOOLS.filter((name) => availability(name).status === 'offered')
  if (offered.length === JOB_TOOLS.length) return `use job_output, job_list or job_kill with jobId ${jobId}`
  if (offered.length)
    return offered
      .map((name) => {
        if (name === 'job_list') return 'use job_list without arguments to check status'
        if (name === 'job_kill') return `use job_kill with jobId ${jobId} only if this job should stop`
        return `use job_output with jobId ${jobId}`
      })
      .join('. ')
  return availability('job_output').status === 'deferred' &&
    availability('tool_describe').status === 'offered'
    ? 'to check on it, load job_output with tool_describe'
    : 'job controls are not offered. Check for completion with available tools before retrying to avoid duplicate starts'
}

/**
 * A job whose command ended while a process it detached into its own session (a daemon such as
 * nginx) still held its output. Stopping the command's process group does not reach that process,
 * so it keeps running, and its identity is unknown to AGH.
 */
export const DETACHED_OUTPUT_NOTE =
  '[after the command ended, a process it detached into its own session (such as a daemon) still held its output; AGH left the process running, and its later output is not captured. Find it with ps and stop it by PID if it should not keep running.]'

/**
 * A shell that ended on a signal AGH did not send. `pkill -f` and `killall` match their own shell's
 * command line, which holds the pattern, so a command that uses them most likely ended itself.
 */
export function signalNote(command: string, signal: string): string {
  const self = /\b(pkill|killall)\b/.test(command)
    ? " pkill -f and killall match the command line of the shell running them, which contains the pattern, so this command probably ended its own shell. Match a narrower pattern (for example pkill -f '[s]erver.py') or use a PID."
    : ''
  return `[the command's shell was ended by ${signal}, which AGH did not send.${self}]`
}
