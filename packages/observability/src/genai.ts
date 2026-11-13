import { type ObserverCallView, TOKEN_BUCKETS } from '@agnes/protocol'

// Reviewed against semantic-conventions-genai e6658f14c9d9ea0760825f029cb82e7673f48fab.
const TOKEN_ATTRIBUTES = {
  input: 'gen_ai.usage.input_tokens',
  output: 'gen_ai.usage.output_tokens',
  cacheRead: 'gen_ai.usage.cache_read.input_tokens',
  cacheWrite: 'gen_ai.usage.cache_write.input_tokens',
  reasoning: 'gen_ai.usage.reasoning.output_tokens',
} as const
// Exact public model identities only; custom labels need trusted classification before export.
const PUBLIC_MODELS = new Set(['gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano'])

/** Pure wire projection of canonical accounting; never estimates charges or infers provider identity. */
export function mapGenAiAttributes(
  input: Readonly<ObserverCallView>,
): Readonly<Record<string, string | number | boolean>> {
  const result: Record<string, string | number | boolean> = {}
  if (PUBLIC_MODELS.has(input.model)) result['gen_ai.request.model'] = input.model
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
