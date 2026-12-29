import { piChatModels } from './adapters/pi/known-thinking-corrections.js'

/** Defaults for accounts that declare their own models. Endpoint and account declarations take precedence. */
export type KnownModel = Readonly<{
  contextWindow: number
  maxTokens: number
  thinkingReplay: 'native'
  input?: readonly ('text' | 'image')[]
}>

const vision = Object.freeze(['text', 'image'] as const)
const text = Object.freeze(['text'] as const)
const capacities = (contextWindow: number, maxTokens: number, input?: KnownModel['input']): KnownModel =>
  Object.freeze({ contextWindow, maxTokens, thinkingReplay: 'native', ...(input ? { input } : {}) })

// Keep DeepSeek Harness's conservative 256K output policy on V4 compatible endpoints.
const deepseek = capacities(1_000_000, 256_000)
const catalogue = new Map<string, KnownModel>()
for (const model of piChatModels) {
  if (!/^(?:glm-5|kimi-k[23]|qwen3|claude-|gemini-|gpt-[56])/.test(model.id)) continue
  const input = model.input.includes('image') || model.id === 'glm-5.3' ? vision : text
  catalogue.set(model.id, capacities(model.contextWindow, model.maxTokens, input))
}

// Aliases and earlier series absent from the pinned provider catalogues.
for (const id of ['qwen3.8', 'qwen3.8-vl']) catalogue.set(id, capacities(1_000_000, 131_072, vision))
for (const id of ['kimi-k2', 'kimi-k2-instruct', 'kimi-k2-thinking'])
  catalogue.set(id, capacities(131_072, 32_768, text))
catalogue.set('kimi-k2.5', capacities(262_144, 98_304, vision))
for (const id of ['qwen3', 'qwen3-32b', 'qwen3-235b-a22b'])
  catalogue.set(id, capacities(131_072, 32_768, text))
for (const id of ['gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-pro'])
  catalogue.set(id, capacities(400_000, 128_000, vision))
catalogue.set('gpt-6', capacities(272_000, 128_000, vision))
catalogue.set('gpt-6.2', capacities(272_000, 128_000, vision))
catalogue.set('glm-5', capacities(202_752, 16_384, text))
catalogue.set('glm-5-turbo', capacities(202_752, 131_072, text))
for (const id of ['glm-5.2-highspeed', 'glm-5.3-highspeed'])
  catalogue.set(id, capacities(1_000_000, 131_072, text))

export function knownModel(id: string): KnownModel | undefined {
  const name = id
    .toLowerCase()
    .replace(/^(?:deepseek|z-ai|zai|zhipuai|moonshotai|qwen|alibaba|anthropic|google|openai)\//, '')
  const base = name.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{4})$/, '')
  if (/^deepseek-v4(?:\.1)?-(?:flash|pro)$/.test(base) || name.startsWith('deepseek-v4.1-flash-'))
    return deepseek
  return catalogue.get(name) ?? catalogue.get(base)
}
