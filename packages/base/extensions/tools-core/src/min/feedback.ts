import type { ToolContext, ToolResult } from '@agnes/extension-api'
import { displayPath, failureCode, scrubFeedback, toolFailure } from '../guards/feedback.js'
import { guardedResult } from '../guards/output.js'

/**
 * A failed file operation as the minimal-harness tools report it. Where the standard tools point at
 * ls and find, these name `read`, which also lists directories; the rest of the wording is shared.
 */
export async function fsFailure(
  ctx: ToolContext,
  operation: string,
  path: string,
  error: unknown,
): Promise<ToolResult> {
  const code = failureCode(error, 'FS_OPERATION_FAILED')
  const reasons: Record<string, string> = {
    ENOENT:
      'path does not exist; read its parent directory to check the name, or create a new file with write',
    ENOTDIR: 'a path component is not a directory; read its parent directory and correct the path',
    EISDIR: 'path is a directory; read it to list its entries, then choose a file',
    EACCES: 'permission denied; choose an accessible path or ask the user to adjust access',
    EPERM: 'permission denied; choose an accessible path or ask the user to adjust access',
    E_FS_DENIED:
      'denied by file policy; choose an allowed path or ask the user to change the workspace/access policy',
  }
  const why =
    reasons[code] ?? 'filesystem operation failed; inspect the path and current state before retrying'
  const shown = displayPath(ctx, path)
  const message = (target: string) => `${operation} failed for ${target} (${code}): ${why}.`
  // A whole path segment of hex is a content address (a run's digest directory), not key material.
  // Judged with it masked, so it no longer hides the path and the recovery hint from the model.
  const masked = message(shown.replace(DIGEST_SEGMENT, 'digest'))
  if (scrubFeedback(masked) !== masked) return toolFailure(ctx, code, masked)
  return { ...(await guardedResult(ctx, message(shown))), isError: true, details: { code } }
}

const DIGEST_SEGMENT = /(?<=["/])[A-Fa-f0-9]{32,128}(?=["/])/g
