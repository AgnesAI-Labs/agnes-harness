import { defineTool } from '@agnes/plugin-runtime'
import { failureCode } from '../guards/feedback.js'
import { observe, observedPaths, observedVersion } from '../guards/observed.js'
import { normalizeWorkspacePath } from '../paths.js'
import { isAttestedPreEffect } from './hidden-paragraphs.js'
import { MemoryDeleteParams } from './schemas.js'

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
    const fullPath = /[\\/]/.test(args.path) ? normalizeWorkspacePath(args.path, ctx.cwd).abs : undefined
    const leaf = args.path.split(/[\\/]/).at(-1)?.toLowerCase() ?? ''
    // Without a revision port, only a successful explicit-path removal confirms an observation.
    // With a revision port, also probe same-leaf observed paths (e.g. symlink/case spelling variants
    // on macOS/Windows); pre-remove revision + post-remove ENOENT ensure unrelated files stay intact.
    const candidateSet = new Set<string>()
    if (fullPath !== undefined) candidateSet.add(fullPath)
    if (revision && leaf) {
      for (const path of observedPaths(ctx.session.key)) {
        const entryLeaf = path.split('/').at(-1)?.toLowerCase() ?? ''
        if (entryLeaf === leaf) candidateSet.add(path)
      }
    }
    const targets = new Map<string, { seen: string; probe: string }>()
    for (const candidate of candidateSet) {
      const seen = observedVersion(ctx.session.key, candidate)
      if (seen === undefined) continue
      const probe = fullPath !== undefined && candidate === fullPath ? args.path : candidate
      try {
        if (!revision || (await revision(probe)) !== undefined) targets.set(candidate, { seen, probe })
      } catch {
        // An unreadable candidate cannot identify the memory topic.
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
    for (const [abs, { seen, probe }] of targets) {
      // Confirm the observed topic disappeared and leave newer observations alone.
      let deleted = !revision
      try {
        await revision?.(probe)
      } catch (error) {
        deleted = (error as { code?: string } | null)?.code === 'ENOENT'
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
