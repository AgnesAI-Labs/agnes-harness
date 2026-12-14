import { type Context, defineAgnesPlugin } from '@agnes/plugin-runtime'
import { agentTool } from './tools.js'

export * from './tools.js'

export default defineAgnesPlugin({
  inject: ['tools'],
  apply(ctx: Context) {
    return ctx.tools.register(agentTool)
  },
})
