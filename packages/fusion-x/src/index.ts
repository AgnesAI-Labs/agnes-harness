import type { ChildAgentPluginContext, Context } from '@agnes/plugin-runtime'
import { registerHooks } from './hooks.js'
import { fusionProjection } from './projection.js'
import { registerServices } from './services.js'
import { registerTools } from './tools.js'
import type { FusionConfig } from './types.js'

export const fusionXPlugin = {
  inject: ['tools', 'hooks', 'projections', 'services', 'eventLog', 'childAgents', 'self'] as const,
  apply(plugin: Context & ChildAgentPluginContext, config: FusionConfig = {}) {
    plugin.projections.register(fusionProjection)
    const consume = registerServices(plugin, config)
    registerTools(plugin)
    registerHooks(plugin, config, consume)
  },
}
