import { type Context, defineAgnesPlugin } from '@agnes/plugin-runtime'
import { loadInstructionFiles } from './files.js'

/** States the workspace root's instruction files as session context entries, read for every request. */
export default defineAgnesPlugin({
  inject: ['hooks'],
  apply(plugin: Context) {
    return plugin.hooks.register('context', async (_payload, ctx) => ({
      entries: await loadInstructionFiles(ctx.session.workspaceRoot, undefined, ctx.signal),
    }))
  },
})
export {
  type ContextConfig,
  contextHome,
  parseContextConfig,
  readContextConfig,
  writeContextConfig,
} from './config.js'
export { loadContextRules, loadInstructionFiles, type RulesSnapshot } from './files.js'
