import { type ProviderPluginContext, type SystemPromptProvider, systemPromptKind } from '@agnes/extension-api'
import { loadSystemPrompt } from './system-text.js'

const deployment = (id: string, order: number, text: string) => ({
  id: `deployment:${id}`,
  order,
  source: 'profile:system-prompt',
  text,
})

/**
 * The system prompt is one fixed text. A deployment may replace it whole or put its own text before
 * and after it; without such a setting the request carries the file and nothing else.
 */
export const defaultSystemPrompt: SystemPromptProvider = {
  id: 'agnes.system-prompt',
  version: '1.0.0',
  compose(config, sections) {
    if (config.fullOverride !== undefined) {
      if (config.personaPrefix || config.personaSuffix || config.replyStyle)
        throw new Error('Full replacement conflicts with opening, closing or reply-style instructions')
      return [deployment('full-override', 100, config.fullOverride)]
    }
    return [
      ...(config.personaPrefix ? [deployment('persona-prefix', 1, config.personaPrefix)] : []),
      ...sections,
      ...(config.personaSuffix ? [deployment('persona-suffix', 10000, config.personaSuffix)] : []),
      ...(config.replyStyle ? [deployment('reply-style', 10001, config.replyStyle)] : []),
    ].sort((a, b) => a.order - b.order)
  },
  defaults: () => [
    { id: 'system', order: 100, source: '@agnes/code/prompts/system.md', text: loadSystemPrompt() },
  ],
}
export const systemPromptPlugin = {
  inject: ['providers'],
  apply(ctx: ProviderPluginContext) {
    ctx.providers.register(systemPromptKind, defaultSystemPrompt)
  },
}
