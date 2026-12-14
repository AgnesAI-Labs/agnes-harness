import type { ToolResult } from '@agnes/extension-api'
import { defineTool } from '@agnes/plugin-runtime'
import { fsFailure } from '../../../tools-core/src/guards/feedback.js'
import { normalizeWorkspacePath } from '../../../tools-core/src/paths.js'
import { DEFAULT_ENTRY_LIMIT, ENTRY_MARK, listEntries } from '../../../tools-core/src/tools/read-directory.js'
import { LsParams } from '../../../tools-core/src/tools/schemas.js'
import { type FoundPath, referencedResult } from './references.js'
import { SEARCH_META, searchPathError, searchRoot } from './walk.js'

export const lsTool = defineTool({
  name: 'ls',
  description:
    'List the entries of a directory. A directory is shown with a trailing slash, a symbolic link with @ and anything else with ?. Entries policy denies are not listed, and the result says how many were left out.',
  parameters: LsParams,
  meta: SEARCH_META,
  async execute(args, ctx): Promise<ToolResult> {
    const dir = await searchRoot(ctx, args.path)
    const abs = normalizeWorkspacePath(dir, ctx.cwd).abs
    const denied = searchPathError(ctx, 'ls', dir)
    if (denied) return denied
    let listing: Awaited<ReturnType<typeof listEntries>>
    try {
      listing = await listEntries(ctx, dir, abs)
    } catch (e) {
      return fsFailure(ctx, 'ls', dir, e)
    }
    const { kept, hidden } = listing
    const lines = kept
      .slice(0, args.limit ?? DEFAULT_ENTRY_LIMIT)
      .map((e) => `${e.name}${ENTRY_MARK[e.kind]}`)
    const shown = lines.length
    if (kept.length > shown) lines.push(`[${kept.length - shown} more; increase limit or narrow path]`)
    if (hidden > 0) lines.push(`[${hidden} entries not listed: denied by policy]`)
    const rows = lines.slice(0, shown)
    const found = kept.map(
      (e, i): FoundPath => ({
        abs: `${abs}/${e.name}`,
        kind: e.kind === 'dir' ? 'directory' : e.kind,
        ...(i < shown ? { rows: [{ row: i, label: (rows[i] as string).length }] } : {}),
      }),
    )
    // An empty answer is indistinguishable from a broken tool, so an empty directory says so.
    return referencedResult(
      ctx,
      lines.length > 0 ? lines.join('\n') : '(no entries)',
      rows,
      found,
      shown,
      false,
    )
  },
})
