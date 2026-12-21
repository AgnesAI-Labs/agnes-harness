import type { FsEntry, ToolContext, ToolMeta, ToolResult } from '@agnes/extension-api'
import { WORKSPACE_SECRET_DIRS } from '@agnes/protocol'
import { displayPath } from '../../../tools-core/src/guards/feedback.js'
import { normalizeWorkspacePath } from '../../../tools-core/src/paths.js'
import { MAX_READ_BYTES } from '../../../tools-core/src/tools/read.js'

// Directory names a search walks past. They hold build output and dependency trees: matches in
// them are almost never what was asked for, and they are usually the bulk of the tree. Which ones
// were passed over is reported with the results, because a search that quietly skips a directory
// tells the caller there was nothing in it.
export const DEFAULT_SKIP = new Set(['node_modules', '.git', 'dist', '.agnes-tmp'])

// Older filesystem providers cannot identify their data directory. Keep their conservative defaults.
export const DENIED_PATHS = ['.git', ...WORKSPACE_SECRET_DIRS, 'secrets', 'tables', 'audit', 'sessions.db']

// The meta the three search tools share. All eight keys are written out here rather than in each
// tool, because they genuinely are the same answer: reading a tree changes nothing, costs nothing
// worth quoting, and accesses local files through the Host's filesystem port.
const searchPath = { arg: 'path', access: 'read', default: '.', relativeTo: 'cwd' } as const

export const SEARCH_META: ToolMeta = {
  paths: [searchPath],
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe',
  costHint: {},
  deferLoading: false,
  requiresApproval: 'never',
}

export const GREP_META: ToolMeta = {
  ...SEARCH_META,
  paths: [{ ...searchPath, nonWorkspaceSchemes: ['artifact'] }],
}

export function toolError(text: string, code = 'FS_SEARCH_FAILED'): ToolResult {
  return { content: [{ type: 'text', text }], isError: true, details: { code } }
}

/** The memory provider can return a different view of a file than a direct disk read. */
export function memoryPath(ctx: ToolContext, abs: string) {
  const memoryRoot = (ctx.fs as Record<symbol, unknown>)[Symbol.for('agnes.fs.memoryRoot')]
  if (typeof memoryRoot !== 'string') return
  const path = ctx.platform.fs.caseSensitive
    ? normalizeWorkspacePath(abs, memoryRoot)
    : normalizeWorkspacePath(abs.toLowerCase(), memoryRoot.toLowerCase())
  return path.inside ? path : undefined
}

/** Lexical precheck only; the filesystem port independently enforces the session's access scope. */
export function allowed(
  ctx: ToolContext,
  abs: string,
  source: 'root' | 'listed' | 'process' = 'root',
): boolean {
  const memory = memoryPath(ctx, abs)
  // Only the provider may list the flat Markdown directory or read its turn snapshot.
  if (memory) return source !== 'process' && !memory.rel.includes('/')
  if (ctx.fs.maySearch) return ctx.fs.maySearch(abs, source === 'listed')
  const w = normalizeWorkspacePath(abs, ctx.session.workspaceRoot)
  if (!w.inside) return ctx.session.fullAccess === true
  return !DENIED_PATHS.some((d) => w.rel === d || w.rel.startsWith(`${d}/`))
}

export async function searchRoot(ctx: ToolContext, path?: string) {
  const abs = normalizeWorkspacePath(path ?? ctx.cwd, ctx.cwd).abs
  if (!allowed(ctx, abs)) return abs
  return (await ctx.fs.resolveResource?.(abs)) ?? abs
}

export function searchPathError(ctx: ToolContext, tool: string, path: string): ToolResult | undefined {
  if (allowed(ctx, path)) return undefined
  if (!ctx.session.fullAccess && !normalizeWorkspacePath(path, ctx.session.workspaceRoot).inside)
    return toolError(
      `${tool} refused: path is outside the workspace. Select the target directory as the workspace (选择目标目录作为工作区) or ask the user to switch to Full permissions (完全权限).`,
      'FS_OUTSIDE_WORKSPACE',
    )
  return toolError(
    `${tool} refused: ${displayPath(ctx, path)} is denied by policy; choose an allowed path or ask the user to adjust access.`,
    'E_FS_DENIED',
  )
}

export type WalkEntry = { rel: string; abs: string; kind: FsEntry['kind'] }

/** What a walk passed over. Every field turns into a line of the result, so nothing is lost silently. */
export type WalkReport = {
  truncated: boolean
  skipped: Set<string>
  denied: number
  unreadable: number
  oversize: number
  binary: number
  searched: number
  failures: string[]
}

export function newWalkReport(): WalkReport {
  return {
    truncated: false,
    skipped: new Set(),
    denied: 0,
    unreadable: 0,
    oversize: 0,
    binary: 0,
    searched: 0,
    failures: [],
  }
}

export function unreadable(report: WalkReport, path: string, error: unknown): void {
  report.unreadable++
  const code = (error as { code?: unknown })?.code
  if (report.failures.length < 10)
    report.failures.push(
      `${path}: ${typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'read failed'}`,
    )
}

export function walkNotes(report: WalkReport, maxEntries: number): string[] {
  const out: string[] = []
  if (report.skipped.size > 0) out.push(`[not searched: ${[...report.skipped].sort().join(', ')}]`)
  if (report.denied > 0)
    out.push(`[${report.denied} path(s) skipped: outside the workspace or denied by policy]`)
  if (report.unreadable > 0)
    out.push(
      `[${report.unreadable} path(s) could not be read; use ls on an accessible parent and correct the path/access]`,
    )
  out.push(...report.failures.map((failure) => `[${failure}]`))
  if (report.binary) out.push(`[${report.binary} binary file(s) not searched; use a format-aware tool]`)
  if (report.oversize > 0)
    out.push(
      `[${report.oversize} file(s) skipped: larger than ${MAX_READ_BYTES} bytes; narrow to a smaller file or use a bounded shell search]`,
    )
  if (report.truncated)
    out.push(`[stopped after ${maxEntries} entries; the tree was not fully walked; narrow path or pattern]`)
  return out
}

export function globToRegExp(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // `**/` may also match nothing at all, so `**/*.ts` finds a file at the top level as well
        // as one nested; a bare `**` at the end of a pattern spans separators.
        const slash = glob[i + 2] === '/'
        re += slash ? '(?:.*/)?' : '.*'
        i += slash ? 2 : 1
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

/**
 * Breadth-first walk of a tree through the context's filesystem, yielding every entry it is allowed
 * to see and recording everything it passed over in `report`.
 *
 * Symlinks are yielded but never descended: a link is the ordinary way out of a workspace, and
 * following one by name would walk a tree the fence never cleared.
 */
export async function* walk(
  ctx: ToolContext,
  root: string,
  report: WalkReport,
  opts: { maxEntries: number },
): AsyncGenerator<WalkEntry> {
  try {
    const kind = (await ctx.fs.stat(root)).kind
    if (kind === 'symlink') await ctx.fs.read(root, { limit: 1 })
    if (kind === 'file' || kind === 'symlink') {
      const label = ctx.platform.fs.pathSep === '\\' ? root.replaceAll('\\', '/') : root
      yield { rel: label.split('/').pop() || root, abs: root, kind: 'file' }
      return
    }
  } catch (error) {
    unreadable(report, root, error)
    return
  }
  const base = root.replace(/\/+$/, '')
  const queue: string[] = ['']
  let seen = 0
  while (queue.length > 0) {
    const rel = queue.shift() as string
    let entries: FsEntry[]
    try {
      entries = await ctx.fs.list(rel === '' ? root : `${base}/${rel}`)
    } catch (error) {
      unreadable(report, rel === '' ? root : `${base}/${rel}`, error)
      continue
    }
    // Code points, not the machine's collation: a listing whose order moves with the host's locale
    // cannot be compared between two runs of the same search.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      if (DEFAULT_SKIP.has(e.name)) {
        report.skipped.add(e.name)
        continue
      }
      const childRel = rel === '' ? e.name : `${rel}/${e.name}`
      const abs = `${base}/${childRel}`
      if (!allowed(ctx, abs, 'listed')) {
        report.denied++
        continue
      }
      // Counted before it is handed out, and the ceiling is reported rather than returned into:
      // a walk that stops early without saying so reads as "there is nothing more to find".
      if (++seen > opts.maxEntries) {
        report.truncated = true
        return
      }
      yield { rel: childRel, abs, kind: e.kind }
      if (e.kind === 'dir') queue.push(childRel)
    }
  }
}
