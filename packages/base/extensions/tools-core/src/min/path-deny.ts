import type { ToolContext } from '@agnes/extension-api'
import { WORKSPACE_SECRET_DIRS } from '@agnes/protocol'
import { displayPath } from '../guards/feedback.js'
import { normalizeWorkspacePath } from '../paths.js'

// Workspace-relative paths a deployment's defaults refuse to open: the secret store, the seam
// tables, the audit log and the session database. A tool that names directory entries has to keep
// out of them by itself. The kernel's own check compares the string it was handed against these
// names, so a tool that reaches them by absolute path never meets it, and one denial there is a
// credential or an audit trail handed to a model.
export const DENIED_PATHS = ['.git', ...WORKSPACE_SECRET_DIRS, 'secrets', 'tables', 'audit', 'sessions.db']

/** Lexical precheck only; the filesystem port independently enforces the session's access scope. */
export function allowed(ctx: ToolContext, abs: string): boolean {
  const w = normalizeWorkspacePath(abs, ctx.session.workspaceRoot)
  if (!w.inside) return ctx.session.fullAccess === true
  return !DENIED_PATHS.some((d) => w.rel === d || w.rel.startsWith(`${d}/`))
}

/** Why a directory may not be listed, or undefined when it may. Never names what is inside it. */
export function pathDenial(
  ctx: ToolContext,
  tool: string,
  path: string,
): { code: string; text: string } | undefined {
  if (allowed(ctx, path)) return undefined
  if (!normalizeWorkspacePath(path, ctx.session.workspaceRoot).inside)
    return {
      code: 'FS_OUTSIDE_WORKSPACE',
      text: `${tool} refused: path is outside the workspace. Select the target directory as the workspace (选择目标目录作为工作区) or ask the user to switch to Full permissions (完全权限).`,
    }
  return {
    code: 'E_FS_DENIED',
    text: `${tool} refused: ${displayPath(ctx, path)} is denied by policy; choose an allowed path or ask the user to adjust access.`,
  }
}
