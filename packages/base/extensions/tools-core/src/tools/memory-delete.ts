import { defineTool } from '@agnes/plugin-runtime'
import { failureCode } from '../guards/feedback.js'
import { observe, observedPaths, observedVersion } from '../guards/observed.js'
import { normalizeWorkspacePath } from '../paths.js'
import { isAttestedPreEffect } from './hidden-paragraphs.js'
import { MemoryDeleteParams } from './schemas.js'

function isWithinMemoryRoot(abs: string, memoryRoot: string): boolean {
  const root = memoryRoot.replace(/\\/g, '/').replace(/\/+$/, '')
  const norm = abs.replace(/\\/g, '/').replace(/\/+$/, '')
  if (norm.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return true
  const unprivate = root.startsWith('/private/') ? root.slice('/private'.length) : undefined
  return unprivate !== undefined && norm.toLowerCase().startsWith(`${unprivate.toLowerCase()}/`)
}

export const memoryDeleteTool = defineTool({
  name: 'memory_delete',
  description:
    'Delete an agent-authored workspace memory topic. MEMORY.md, linked topics, and topics containing hidden or human-authored content are protected.',
  parameters: MemoryDeleteParams,
  meta: {
    paths: [{ arg: 'path', access: 'write' }],
    isReadOnly: false,
    isDestructive: true,
    isConcurrencySafe: false,
    isOpenWorld: false,
    replay: 'never',
    deferLoading: true,
    requiresApproval: 'destructive',
  },
  async execute(args, ctx) {
    if (!ctx.fs.remove)
      return {
        isError: true,
        structured: { code: 'MEMORY_DELETE_UNAVAILABLE' },
        content: [{ type: 'text', text: 'Memory topic deletion is unavailable.' }],
      }
    const revision = ctx.fs.revision?.bind(ctx.fs)
    const resource = await ctx.fs.resolveResource?.(args.path)
    if (resource) args = { ...args, path: resource }
    const rawMemoryRoot = (ctx.fs as Record<symbol, unknown>)[Symbol.for('agnes.fs.memoryRoot')]
    const memoryRoot =
      typeof rawMemoryRoot === 'string' && rawMemoryRoot
        ? normalizeWorkspacePath(rawMemoryRoot, ctx.cwd).abs
        : undefined
    const fullPath = /[\\/]/.test(args.path) ? normalizeWorkspacePath(args.path, ctx.cwd).abs : undefined
    const leaf = args.path.split(/[\\/]/).at(-1)?.toLowerCase() ?? ''
    // Only clear observations scoped to the active memory provider: prefer revision() when it
    // identifies the file, and fall back to stat() strictly inside memoryRoot so concurrent
    // workspace changes can never clear a workspace stale-read observation.
    const candidateSet = new Set<string>()
    if (fullPath !== undefined) candidateSet.add(fullPath)
    if (leaf && (revision || memoryRoot)) {
      for (const path of observedPaths(ctx.session.key)) {
        const entryLeaf = path.split(/[\\/]/).at(-1)?.toLowerCase() ?? ''
        if (entryLeaf === leaf) candidateSet.add(path)
      }
    }
    type Confirmation = 'revision' | 'stat' | 'explicit-remove'
    const targets = new Map<string, { seen: string; probe: string; confirm: Confirmation }>()
    for (const candidate of candidateSet) {
      const seen = observedVersion(ctx.session.key, candidate)
      if (seen === undefined) continue
      const probe = fullPath !== undefined && candidate === fullPath ? args.path : candidate
      const inMemoryRoot = memoryRoot !== undefined && isWithinMemoryRoot(candidate, memoryRoot)
      if (revision) {
        try {
          if ((await revision(probe)) !== undefined) {
            targets.set(candidate, { seen, probe, confirm: 'revision' })
            continue
          }
        } catch {
          // An unreadable candidate cannot identify an existing memory topic via revision().
        }
      }
      if (
        inMemoryRoot ||
        (!revision && memoryRoot === undefined && fullPath !== undefined && candidate === fullPath)
      ) {
        try {
          await ctx.fs.stat(probe)
          targets.set(candidate, { seen, probe, confirm: 'stat' })
        } catch {
          if (fullPath !== undefined && candidate === fullPath)
            targets.set(candidate, { seen, probe, confirm: 'explicit-remove' })
        }
      }
    }
    try {
      await ctx.fs.remove(args.path)
    } catch (error) {
      if (!isAttestedPreEffect(error)) throw error
      const code = failureCode(error, 'MEMORY_SCOPE_DENIED')
      return {
        isError: true,
        structured: { code },
        content: [
          {
            type: 'text',
            text:
              code === 'MEMORY_TOPIC_REFERENCED'
                ? 'Remove the topic link from MEMORY.md first, or ask the user to remove it on the Memory page.'
                : `${code}. Check the topic on the Memory page before trying again.`,
          },
        ],
      }
    }
    for (const [abs, { seen, probe, confirm }] of targets) {
      // Confirm the observed topic disappeared and leave newer observations alone.
      let deleted = confirm === 'explicit-remove'
      if (confirm === 'revision' && revision) {
        try {
          deleted = (await revision(probe)) === undefined
        } catch (error) {
          deleted = (error as { code?: string } | null)?.code === 'ENOENT'
        }
      } else if (confirm === 'stat') {
        try {
          await ctx.fs.stat(probe)
        } catch (error) {
          deleted = (error as { code?: string } | null)?.code === 'ENOENT'
        }
      }
      if (deleted && observedVersion(ctx.session.key, abs) === seen) observe(ctx.session.key, abs, undefined)
    }
    return {
      content: [
        {
          type: 'text',
          text: `Deleted memory topic ${args.path}. It is immediately hidden from read, list, and memory_recall in this turn. The injected memory snapshot updates next turn, when the topic can be recreated.`,
        },
      ],
    }
  },
})
