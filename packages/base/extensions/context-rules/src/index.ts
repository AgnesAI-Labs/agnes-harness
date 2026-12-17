import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import type { ProjectionDef } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin } from '@agnes/plugin-runtime'
import { HARNESS_FILE_SECTION, harnessSectionText } from '@agnes/protocol/minimal-harness'
import { loadContextRules, loadInstructionFiles, RULES_GUIDANCE, renderRuleFile } from './files.js'

type Scopes = { directories: string[] }
export const rulesProjection: ProjectionDef<Scopes> = {
  name: 'scopes',
  stateVersion: 1,
  stateSchema: {
    type: 'object',
    required: ['directories'],
    properties: { directories: { type: 'array', items: { type: 'string' } } },
    additionalProperties: false,
  },
  init: () => ({ directories: [] }),
  apply(state, event) {
    if (event.type !== 'tool/call') return state as Scopes
    const argv = (event.data as { args?: Record<string, unknown> }).args
    if (!argv || typeof argv !== 'object' || Array.isArray(argv)) return state as Scopes
    const directories = [...state.directories]
    for (const key of ['path', 'file_path', 'filePath', 'cwd']) {
      const path = argv[key]
      if (typeof path === 'string' && path.length <= 4096)
        directories.push(key === 'cwd' ? path : dirname(path))
    }
    const next = [...new Set(directories)].slice(-128)
    if (next.length === state.directories.length && next.every((dir, i) => dir === state.directories[i]))
      return state as Scopes
    return { directories: next }
  },
}
/**
 * With the bench switch `minimal-harness` (`tools.eval_tweaks`), the workspace root's instruction
 * files go to Core as `harness-file:` sections, which it states as session-context entries; the
 * scoped rule notes are not sent.
 */
export function createContextRulesExtension(preset: Record<string, unknown> = {}) {
  const minimal =
    (preset.tools as { eval_tweaks?: readonly string[] } | undefined)?.eval_tweaks?.includes(
      'minimal-harness',
    ) === true
  return defineAgnesPlugin({
    inject: ['hooks', 'projections'],
    apply(plugin: Context) {
      const disposers = [
        plugin.projections.register(rulesProjection),
        plugin.hooks.register('context', async (_payload, ctx) => {
          if (minimal) {
            const files = await loadInstructionFiles(ctx.session.workspaceRoot, undefined, ctx.signal)
            return {
              refreshOnRequest: true,
              sections: files.map(({ path, text, truncated }) => ({
                id: `${HARNESS_FILE_SECTION}${createHash('sha256').update(path).digest('hex').slice(0, 32)}`,
                order: 0,
                delivery: 'live-note' as const,
                content: harnessSectionText({ path, ...(truncated ? { truncated } : {}) }, text),
              })),
            }
          }
          const state = await ctx.projections.readOwn<Scopes>('scopes')
          const snapshot = await loadContextRules(
            ctx.session.workspaceRoot,
            state.status === 'available' ? state.value.directories : [],
            undefined,
            undefined,
            ctx.signal,
          )
          return {
            refreshOnRequest: true,
            sections: [
              { id: 'agents-md', order: 120, content: RULES_GUIDANCE },
              ...snapshot.files.map((file) => ({
                id: `agents-md:${createHash('sha256').update(file.path).digest('hex').slice(0, 48)}`,
                order: 120,
                delivery: 'live-note' as const,
                content: renderRuleFile(file),
              })),
            ],
          }
        }),
      ]
      return () => {
        for (const dispose of disposers.reverse()) dispose()
      }
    },
  })
}
export default createContextRulesExtension()
export {
  type ContextConfig,
  contextHome,
  parseContextConfig,
  readContextConfig,
  writeContextConfig,
} from './config.js'
export { loadContextRules, loadInstructionFiles, type RulesSnapshot } from './files.js'
