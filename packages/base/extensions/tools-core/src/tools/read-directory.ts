import type { FsEntry, ToolContext, ToolResult } from '@agnes/extension-api'
import { fsFailure } from '../guards/feedback.js'
import { allowed, pathDenial } from '../guards/path-deny.js'

export const DEFAULT_ENTRY_LIMIT = 500

// Every kind the filesystem can report gets its own mark. A symlink shown as an ordinary file hides
// the commonest way a path leads out of the workspace, and a socket or a device shown as a file
// invites a read that will not behave like one.
export const ENTRY_MARK: Record<FsEntry['kind'], string> = { file: '', dir: '/', symlink: '@', other: '?' }

/**
 * The entries of a directory a tool may name, in code-point order so one directory always lists the
 * same way, and how many were left out because policy denies them. `dir` is the path the filesystem
 * is asked for and `abs` the workspace path the deny rules judge. Not recursive and not filtered by
 * ignore files.
 */
export async function listEntries(
  ctx: ToolContext,
  dir: string,
  abs: string,
): Promise<{ kept: FsEntry[]; hidden: number }> {
  const entries = await ctx.fs.list(dir)
  const kept = entries
    .filter((e) => allowed(ctx, `${abs}/${e.name}`))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return { kept, hidden: entries.length - kept.length }
}

/** What `read` returns for a directory: a header naming the range, then one entry per line. */
export async function readDirectory(
  ctx: ToolContext,
  path: string,
  dir: string,
  abs: string,
  offset = 1,
  limit = DEFAULT_ENTRY_LIMIT,
): Promise<ToolResult> {
  const denied = pathDenial(ctx, 'read', abs)
  if (denied) return { content: [{ type: 'text', text: denied.text }], isError: true, details: denied }
  let listing: Awaited<ReturnType<typeof listEntries>>
  try {
    listing = await listEntries(ctx, dir, abs)
  } catch (e) {
    return fsFailure(ctx, 'read', path, e)
  }
  const { kept, hidden } = listing
  const total = kept.length
  const label = path.endsWith('/') ? path : `${path}/`
  const notes = hidden > 0 ? [`[${hidden} entries not listed: denied by policy]`] : []
  if (total === 0) return { content: [{ type: 'text', text: [`${label}, no entries`, ...notes].join('\n') }] }
  // A negative offset counts from the end, and one past the end shows the last page instead of nothing.
  const start =
    offset < 0
      ? Math.max(0, total + offset)
      : offset > total
        ? Math.max(0, total - limit)
        : Math.max(0, offset - 1)
  const shown = kept.slice(start, start + limit)
  const end = start + shown.length
  const rows = shown.map((e) => `${e.name}${ENTRY_MARK[e.kind]}`)
  if (end < total) notes.unshift(`[${total - end} more entries; continue with offset=${end + 1}]`)
  return {
    content: [
      {
        type: 'text',
        text: [`${label}, entries ${start + 1}-${end} of ${total}`, ...rows, ...notes].join('\n'),
      },
    ],
  }
}
