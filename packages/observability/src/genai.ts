import { type ObserverCallView, TOKEN_BUCKETS } from '@agnes/protocol'

// Reviewed against semantic-conventions-genai e6658f14c9d9ea0760825f029cb82e7673f48fab.
const TOKEN_ATTRIBUTES = {
  input: 'gen_ai.usage.input_tokens',
  output: 'gen_ai.usage.output_tokens',
  cacheRead: 'gen_ai.usage.cache_read.input_tokens',
  cacheWrite: 'gen_ai.usage.cache_write.input_tokens',
  reasoning: 'gen_ai.usage.reasoning.output_tokens',
} as const
// Public identifier allowlist v1; it is not evidence of provider identity or a complete model catalog.
const PUBLIC_MODELS = new Set(['gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano'])

export const isPublicGenAiModel = (model: string): boolean => PUBLIC_MODELS.has(model)

/** Pure wire projection of canonical accounting; never estimates charges or infers provider identity. */
export function mapGenAiAttributes(
  input: Readonly<ObserverCallView>,
): Readonly<Record<string, string | number | boolean>> {
  const result: Record<string, string | number | boolean> = {}
  if (isPublicGenAiModel(input.model)) result['gen_ai.request.model'] = input.model
  for (const key of TOKEN_BUCKETS) {
    const bucket = input.tokens[key]
    result[`agh.tokens.${key}.observation`] = bucket.state
    if (bucket.state === 'derived') result[`agh.tokens.${key}.rule`] = bucket.rule
    if (key !== 'input' && bucket.value !== null) result[TOKEN_ATTRIBUTES[key]] = bucket.value
  }
  // AGH bills uncached input separately from cache reads/writes. OTel input includes both.
  // Output already includes reasoning: the reasoning attribute is a breakdown, never added again.
  const prompt = ['input', 'cacheRead', 'cacheWrite'] as const
  const values = prompt.map((key) => input.tokens[key].value)
  const total = values.reduce<number>((sum, value) => sum + (value ?? 0), 0)
  if (values.every((value) => value !== null) && Number.isSafeInteger(total))
    result[TOKEN_ATTRIBUTES.input] = total
  result['agh.tokens.complete'] = TOKEN_BUCKETS.every((key) => input.tokens[key].value !== null)
  result['agh.cost.source'] = input.cost.source
  result['agh.cost.credit_source'] = input.cost.creditSource
  result['agh.cost.unit'] = input.cost.unit
  result['agh.cost.complete'] = input.cost.complete
  result['agh.cost.credits_complete'] = input.cost.creditsComplete
  if (input.cost.usdMicros !== null) result['agh.cost.usd_micros'] = input.cost.usdMicros
  if (input.cost.credits !== null) result['agh.cost.credits'] = input.cost.credits
  return Object.freeze(result)
}

// Reviewed original @agnes/base@0.0.0 default tool definition fingerprints, label revision v1.
// Different package versions/configurations remain unknown; semantic categories stay owner-defined.
const REVIEWED_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  '1738f81e90cdc81c77fe4059ff939023ceb19f8828b060f0f856b6233d59e676': 'read',
  d7c635c0b223638bbda2acba06bce9daa3a5045cbf61786885c13cf47a956e18: 'write',
  '30327c1cc30f63c06b32d6315751004bb5ab8d68532e511d2b71843082e031d8': 'edit',
  a8399e919ef9249109123db46be0eadedfa2237c387d67e75fcb87d4cb6645a8: 'shell',
  bd2786035109694946c260b4972f3ecfb80ec9cad6792ebfc94b7b576702d6a4: 'todo',
})
export function mapReviewedToolAttributes(proof: {
  definitionFingerprint?: string
  version?: string
}): Readonly<Record<string, string>> {
  const name =
    proof.version === 'sha256' &&
    proof.definitionFingerprint &&
    Object.hasOwn(REVIEWED_TOOLS, proof.definitionFingerprint)
      ? REVIEWED_TOOLS[proof.definitionFingerprint]
      : undefined
  return Object.freeze(name ? { 'gen_ai.tool.name': name } : {})
}
