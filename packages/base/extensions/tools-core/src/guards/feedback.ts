import { isUtf8 } from 'node:buffer'
import { looksLikeSecret, redactText } from '@agnes/error-sanitization'
import type { ToolContext, ToolDef, ToolResult } from '@agnes/extension-api'
import { normalizeWorkspacePath } from '../paths.js'
import { hasRecentShell } from './observed.js'
import { guardedResult, toolReach } from './output.js'

/** Never reflect backend exception messages: they can contain secrets and resolved private paths. */
export function failureCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) && !looksLikeSecret(code)
    ? code
    : fallback
}

export function displayPath(ctx: ToolContext, path: string): string {
  const p = normalizeWorkspacePath(path, ctx.session.workspaceRoot)
  return p.inside ? JSON.stringify(p.rel || '.') : '[requested path outside workspace]'
}

/**
 * The refusal of a change to a file the session has not read. It names the path exactly as the model
 * gave it (quoted, so a space or a newline cannot blur it), even outside the workspace: the model
 * wrote it, so echoing it discloses nothing, and it says which tool clears the way.
 */
export const notObservedText = (tool: 'edit' | 'write', path: string) =>
  `${tool} refused: read ${JSON.stringify(path)} with the read tool in this session before ${tool === 'edit' ? 'editing' : 'overwriting'} it`

export const scrubFeedback = (text: string) =>
  redactText(text, { secrets: true, paths: false, pii: false, custom: [] })
    .text.split('\n')
    .map((line) => (looksLikeSecret(line) ? '[REDACTED:secret]' : line))
    .join('\n')

export async function toolFailure(ctx: ToolContext, code: string, message: string): Promise<ToolResult> {
  const safe = scrubFeedback(message)
  return { ...(await guardedResult(ctx, safe)), isError: true, details: { code } }
}

/** A launch refusal has no process exit status; its stable code still reaches the ledger. */
export async function shellFailure(ctx: ToolContext, code: string, message: string): Promise<ToolResult> {
  const result = await toolFailure(ctx, code, message)
  const details = { ...(result.structured as object), code }
  return { ...result, structured: details, details }
}

export async function fsFailure(
  ctx: ToolContext,
  operation: string,
  path: string,
  error: unknown,
): Promise<ToolResult> {
  const code = failureCode(error, 'FS_OPERATION_FAILED')
  const list = toolReach(ctx, 'ls') === 'callable'
  const reasons: Record<string, string> = {
    ENOENT:
      list && toolReach(ctx, 'find') === 'callable'
        ? 'path does not exist; use ls/find to locate it or create a new file with write'
        : 'path does not exist; check the working directory and correct the path',
    ENOTDIR: list
      ? 'a path component is not a directory; use ls on its parent and correct the path'
      : 'a path component is not a directory; check its parent and correct the path',
    EISDIR: list ? 'path is a directory; use ls, then choose a file' : 'path is a directory; choose a file',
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

/** A preview is diagnostic. Only a read may refresh the stale observation. */
export function shellWritePreview(
  ctx: ToolContext,
  bytes: Uint8Array,
  text: string,
  version: string | undefined,
): string | undefined {
  if (
    !version ||
    !hasRecentShell(ctx.session.key) ||
    bytes.length > Math.min(32 * 1024, ctx.outputMaxBytes) ||
    bytes.includes(0) ||
    !isUtf8(bytes) ||
    scrubFeedback(text) !== text
  )
    return
  const preview = JSON.stringify(text)
  if (Buffer.byteLength(preview) + 1024 > ctx.outputMaxBytes) return
  return preview
}

/** A recent shell is a possible cause. The stale version and the original refusal remain authoritative. */
export function withStaleWriteHint(tool: ToolDef): ToolDef {
  return {
    ...tool,
    async execute(args, ctx) {
      const result = await tool.execute(args, ctx)
      const first = result.content[0]
      const details = result.details as { code?: string; path?: string } | undefined
      if (
        first?.type !== 'text' ||
        result.content.length > 1 ||
        details?.code !== 'FS_STALE_VERSION' ||
        !hasRecentShell(ctx.session.key)
      )
        return result
      const current = details.path ? await ctx.fs.stat(details.path).catch(() => undefined) : undefined
      const size = current?.kind === 'file' ? ` The current file is ${current.size} bytes.` : ''
      return {
        ...result,
        content: [
          {
            ...first,
            text:
              first.text +
              `\nA shell ran recently in this session.${size} Read the current file and compare its changes before retrying write.`,
          },
          ...result.content.slice(1),
        ],
      }
    },
  }
}
