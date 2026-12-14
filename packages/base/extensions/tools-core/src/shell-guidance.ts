import type { ToolContext, ToolResult } from '@agnes/extension-api'
import { failureCode, toolFailure } from './guards/feedback.js'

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
      ? `Windows denied setting up the write restriction for ${aclTarget} (${label}). The command did not start. This account needs WRITE_DAC and WRITE_OWNER. ${review} For read-only work, use the read tool.`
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
export function sandboxDenialNote(ctx: ToolContext, exitCode: number, output: string): string | undefined {
  const enforcement = ctx.sandbox.enforcement()
  if (exitCode <= 0 || enforcement.level !== 'full' || !enforcement.scope.includes('file')) return undefined
  const denied = output.split('\n').some((line) => SANDBOX_DENIAL.test(line) && !AUTH_DENIAL.test(line))
  if (!denied) return undefined
  const attended = ctx.tools?.availability?.('ask_user_question').status === 'offered'
  const next = attended
    ? 'if the command needs that path, ask the user to allow access to it'
    : 'if the command needs that path, report that the sandbox blocks it'
  return `[the command reported a permission error while running inside AGH's sandbox, which may have blocked a path outside the folders this session may read or write. Prefer a path inside the workspace; ${next} instead of retrying it unchanged.]`
}

/** Processes the Host stopped when the command ended: the model did not ask for that, so it is told. */
export function stoppedProcessesNote(stopped = 0): string | undefined {
  return stopped > 0
    ? `[stopped ${stopped} descendant process(es) still running when the command ended; processes the command did not start itself with & or nohup (for example from a subshell, or a program that forked into the background) do not outlive it. Start long-running work such as a server with background: true]`
    : undefined
}

/** The part of a turn's time limit a waiting command leaves free for the model to wrap up. */
export const deadlineMarginMs = (timeLimitMs: number) => Math.max(15_000, Math.round(timeLimitMs * 0.05))
/** The shortest wait a command gets near the deadline, so a quick check can still run. */
const DEADLINE_FLOOR_MS = 1_000

/**
 * How long a call waits for its command in a turn with a time limit: its own timeout, cut down to
 * half of the time the turn has left less a margin. The command keeps running as a background task
 * after the wait, so control comes back with time for the model to act on what it sees. A turn
 * without a time limit leaves the timeout unchanged.
 */
export function deadlineWait(ctx: ToolContext, timeoutMs: number): { waitMs: number; capped: boolean } {
  const limit = ctx.turnTimeLimit
  if (!limit) return { waitMs: timeoutMs, capped: false }
  const usable = limit.deadlineAt - Date.now() - deadlineMarginMs(limit.timeLimitMs)
  const allowed = Math.max(DEADLINE_FLOOR_MS, Math.floor(usable / 2))
  return allowed < timeoutMs ? { waitMs: allowed, capped: true } : { waitMs: timeoutMs, capped: false }
}

/**
 * A job whose command ended while a process it detached into its own session (a daemon such as
 * nginx) still held its output. Stopping the command's process group does not reach that process,
 * so it keeps running, and its identity is unknown to AGH.
 */
export const DETACHED_OUTPUT_NOTE =
  '[after the command ended, a process it detached into its own session (such as a daemon) still held its output; AGH left the process running, and its later output is not captured. Find it with ps and stop it by PID if it should not keep running.]'
