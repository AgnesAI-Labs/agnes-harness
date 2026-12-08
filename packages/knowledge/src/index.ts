import type { PluginContextFacets } from '@agnes/extension-api'

/** Optional bundled knowledge base plugin. Tools and context sections are registered by `apply`. */
export const knowledgePlugin = {
  inject: ['tools', 'hooks', 'self'] as const,
  apply(_plugin: PluginContextFacets) {
    return () => {}
  },
}
