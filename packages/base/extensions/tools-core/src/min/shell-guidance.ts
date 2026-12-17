import type { ToolContext, ToolResult } from '@agnes/extension-api'
import { failureCode, toolFailure } from '../guards/feedback.js'

// What the minimal-harness shell says where its wording differs from the standard shell's. The notes
// the two share are imported from ../shell-guidance.ts where they are used.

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

/** Processes the Host stopped when the command ended: the model did not ask for that, so it is told. */
export function stoppedProcessesNote(stopped = 0): string | undefined {
  return stopped > 0
    ? `[stopped ${stopped} descendant process(es) still running when the command ended; processes the command did not start itself with & or nohup (for example from a subshell, or a program that forked into the background) do not outlive it. Start long-running work such as a server with background: true]`
    : undefined
}
