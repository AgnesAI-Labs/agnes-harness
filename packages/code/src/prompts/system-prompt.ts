import { type ProviderPluginContext, type SystemPromptProvider, systemPromptKind } from '@agnes/extension-api'
import { loadPrompt, PROMPT_SECTIONS } from './sections.js'

export const defaultSystemPrompt: SystemPromptProvider = {
  id: 'agnes.system-prompt',
  version: '1.0.0',
  compose(config, sections) {
    if (config.fullOverride !== undefined) {
      if (config.personaPrefix || config.personaSuffix || config.replyStyle)
        throw new Error('Full replacement conflicts with opening, closing or reply-style instructions')
      return [
        {
          id: 'deployment:full-override',
          order: 100,
          source: 'profile:system-prompt',
          text: config.fullOverride,
        },
      ]
    }
    // These two built-in hooks teach calls outside the direct-only catalog. They run after
    // the prompt operation, so omit their guides here without touching other contributors.
    const direct = sections.some((s) => s.id === 'tools-direct' && s.source === '@agnes/code')
    const visible = direct
      ? sections.filter(({ id, source }) => {
          if (source === 'agnes/session-query' && id === 'session-query') return false
          if (source === 'agnes/skills' && id === 'skills') return false
          return true
        })
      : sections
    return [
      ...(config.personaPrefix
        ? [
            {
              id: 'deployment:persona-prefix',
              order: 1,
              source: 'profile:system-prompt',
              text: config.personaPrefix,
            },
          ]
        : []),
      ...visible,
      ...(config.personaSuffix
        ? [
            {
              id: 'deployment:persona-suffix',
              order: 10000,
              source: 'profile:system-prompt',
              text: config.personaSuffix,
            },
          ]
        : []),
      ...(config.replyStyle
        ? [
            {
              id: 'deployment:reply-style',
              order: 10001,
              source: 'profile:system-prompt',
              text: config.replyStyle,
            },
          ]
        : []),
    ].sort((a, b) => a.order - b.order)
  },
  defaults: () =>
    PROMPT_SECTIONS.filter((section) => section.source === 'file').map((section) => ({
      id: section.id,
      order: section.order,
      source: `@agnes/code/prompts/${section.id}.md`,
      text: loadPrompt(section.id),
    })),
}
export const systemPromptPlugin = {
  inject: ['providers'],
  apply(ctx: ProviderPluginContext) {
    ctx.providers.register(systemPromptKind, defaultSystemPrompt)
  },
}
