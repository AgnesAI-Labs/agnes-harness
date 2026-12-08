export interface UsageAmounts {
  promptTokens: number
  cachedTokens: number
  completionTokens: number
  reasoningTokens: number
}

export interface ModelPricingSpec {
  readonly pricesAssumed: true
  readonly currency: 'USD'
  readonly cnyPerUsd: number
  readonly model: string
  readonly perMillionTokensUsd: {
    readonly uncachedInput: number
    readonly cachedInput: number
    readonly output: number
  }
  readonly note: string
}

const PRICING_BY_MODEL: Record<string, { uncachedInput: number; cachedInput: number; output: number }> = {
  'deepseek-v4.1-flash-1017': {
    uncachedInput: 0.27,
    cachedInput: 0.07,
    output: 1.1,
  },
  'doubao-seed-evolving': {
    uncachedInput: 0.4,
    cachedInput: 0.08,
    output: 1.6,
  },
}

/**
 * Reference pricing table per model.
 * Flagged explicitly as pricesAssumed=true in config-snapshot.json and report;
 * raw token breakdowns (prompt, cached, completion, reasoning) are exact gateway measurements.
 */
export function getAssumedPricing(model = 'deepseek-v4.1-flash-1017'): ModelPricingSpec | null {
  if (!Object.hasOwn(PRICING_BY_MODEL, model)) return null
  const rates = PRICING_BY_MODEL[model]!
  return {
    pricesAssumed: true,
    currency: 'USD',
    cnyPerUsd: 7.2,
    model,
    perMillionTokensUsd: rates,
    note: 'Reference unit prices assumed (pricesAssumed: true); raw token breakdowns (prompt, cached, completion, reasoning) are exact gateway measurements.',
  }
}

// ModelRecord requires numeric rates. The proxy calculates report costs independently from measured usage.
export function modelRecordCost(model: string) {
  const rates = getAssumedPricing(model)?.perMillionTokensUsd
  return {
    input: rates?.uncachedInput ?? 0,
    output: rates?.output ?? 0,
    cacheRead: rates?.cachedInput ?? 0,
    cacheWrite: 0,
  }
}

export const ASSUMED_PRICING = getAssumedPricing('deepseek-v4.1-flash-1017')

export function estimateCostUsd(
  u: Omit<UsageAmounts, 'reasoningTokens'>,
  model = 'deepseek-v4.1-flash-1017',
): number | null {
  const pricing = getAssumedPricing(model)
  if (!pricing) return null
  const { uncachedInput, cachedInput, output } = pricing.perMillionTokensUsd
  const cached = Math.max(0, Math.min(u.cachedTokens, u.promptTokens))
  const uncached = Math.max(0, u.promptTokens - cached)
  const usd =
    (uncached / 1_000_000) * uncachedInput +
    (cached / 1_000_000) * cachedInput +
    (Math.max(0, u.completionTokens) / 1_000_000) * output
  return Number(usd.toFixed(6))
}
