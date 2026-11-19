import type { CostLedger, ObserverCost, ObserverTokens, UsageView } from '@agnes/protocol'
import { observeTokenUsage, TOKEN_BUCKETS } from '@agnes/protocol'

export type UsageAccountingRow = Pick<
  CostLedger,
  | 'effectId'
  | 'credits'
  | 'creditSource'
  | 'billing'
  | 'adjustment'
  | 'tokenObservation'
  | 'creditObservation'
  | 'creditsPerUsd'
> & {
  tokens?: CostLedger['tokens']
}

/**
 * Serializable accounting indexes; adapters may persist and segment these independently of source pages.
 *
 * Two ledgers of the same rows. The `legacy*` sums are what local views show: every credit and
 * billing figure the cost rows hold, as local billing and budgets recorded them. The unprefixed sums
 * are the canonical export's: a charge counts only when a gateway reported it or when every token
 * bucket it was estimated from is proven, and a side-call quote never counts.
 */
export type UsageAccountingState = {
  effects: Record<string, true>
  originals: Record<
    string,
    { lane: string; credits: boolean; legacyCredits: boolean; billing: boolean; legacyBilling: boolean }
  >
  totals: UsageView['totals']
  observedTokens: ObserverTokens
  originalsCount: number
  credits: number
  legacyCredits: number
  legacyCreditsCount: number
  legacyCreditsGateway: boolean
  usdMicros: number
  legacyUsdMicros: number
  creditsCount: number
  billingCount: number
  legacyBillingCount: number
  creditsGateway: boolean
  billingGateway: boolean
  legacyBillingGateway: boolean
  subscription: boolean
  reasoningComplete: boolean
  creditsPerUsd: number | null
  conversionComplete: boolean
}

export function createUsageAccountingState(): UsageAccountingState {
  return {
    effects: {},
    originals: {},
    totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    observedTokens: Object.fromEntries(
      TOKEN_BUCKETS.map((key) => [key, { value: 0, state: 'derived', rule: 'sum-v1' }]),
    ) as ObserverTokens,
    originalsCount: 0,
    credits: 0,
    legacyCredits: 0,
    legacyCreditsCount: 0,
    legacyCreditsGateway: true,
    usdMicros: 0,
    legacyUsdMicros: 0,
    creditsCount: 0,
    billingCount: 0,
    legacyBillingCount: 0,
    creditsGateway: true,
    billingGateway: true,
    legacyBillingGateway: true,
    subscription: true,
    reasoningComplete: true,
    creditsPerUsd: null,
    conversionComplete: true,
  }
}

/** A referenced adjustment changes only its original charge; duplicate effects never add spend. */
export function applyUsageAccounting(
  state: UsageAccountingState,
  seq: number,
  lane: string,
  row: UsageAccountingRow,
): boolean {
  if (Object.hasOwn(state.effects, row.effectId)) return false
  if (row.adjustment) {
    const original = state.originals[String(row.adjustment.of)]
    if (!original) return false
    Object.defineProperty(state.effects, row.effectId, {
      value: true,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    if (original.credits) state.credits += row.adjustment.delta
    if (original.legacyCredits) state.legacyCredits += row.adjustment.delta
    if (original.billing && row.adjustment.usdMicrosDelta !== undefined)
      state.usdMicros += row.adjustment.usdMicrosDelta
    if (original.legacyBilling && row.adjustment.usdMicrosDelta !== undefined)
      state.legacyUsdMicros += row.adjustment.usdMicrosDelta
    return true
  }
  Object.defineProperty(state.effects, row.effectId, {
    value: true,
    enumerable: true,
    configurable: true,
    writable: true,
  })
  const tokens = row.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const observed = observeTokenUsage({
    tokens,
    ...(row.tokenObservation ? { observation: row.tokenObservation } : {}),
  })
  // Local billing estimates from whatever tokens the wire reported; the export trusts such an
  // estimate only when every bucket is proven. A gateway's own figure stands either way.
  const proven = TOKEN_BUCKETS.every((key) => observed[key].value !== null)
  const observedCredits =
    row.credits !== undefined &&
    row.creditObservation !== 'quote' &&
    (row.creditSource === 'gateway' || proven)
  const observedBilling = row.billing !== undefined && (row.billing.source === 'gateway' || proven)
  state.originals[String(seq)] = {
    lane,
    credits: observedCredits,
    legacyCredits: row.credits !== undefined,
    billing: observedBilling,
    legacyBilling: row.billing !== undefined,
  }
  state.originalsCount++
  if (
    row.creditsPerUsd !== undefined &&
    Number.isFinite(row.creditsPerUsd) &&
    row.creditsPerUsd >= 0 &&
    state.conversionComplete
  ) {
    if (state.originalsCount === 1) state.creditsPerUsd = row.creditsPerUsd
    else if (state.creditsPerUsd !== row.creditsPerUsd) state.conversionComplete = false
  } else state.conversionComplete = false
  for (const key of TOKEN_BUCKETS) {
    state.totals[key] += tokens[key] ?? 0
    const previous = state.observedTokens[key]
    const next = observed[key]
    if (state.originalsCount === 1) {
      state.observedTokens[key] = next
      continue
    }
    if (
      previous.value === null ||
      next.value === null ||
      !Number.isSafeInteger(previous.value + next.value)
    ) {
      state.observedTokens[key] = {
        value: null,
        state: previous.state === 'unsupported' && next.state === 'unsupported' ? 'unsupported' : 'unknown',
      }
    } else
      state.observedTokens[key] =
        state.originalsCount === 1
          ? next
          : { value: previous.value + next.value, state: 'derived', rule: 'sum-v1' }
  }
  state.reasoningComplete &&= row.tokens?.reasoning !== undefined
  if (row.credits !== undefined) {
    state.legacyCredits += row.credits
    state.legacyCreditsCount++
    state.legacyCreditsGateway &&= row.creditSource === 'gateway'
    if (observedCredits) {
      state.credits += row.credits
      state.creditsCount++
      state.creditsGateway &&= row.creditSource === 'gateway'
    }
  }
  if (row.billing) {
    state.legacyUsdMicros += row.billing.usdMicros
    state.legacyBillingCount++
    state.legacyBillingGateway &&= row.billing.source === 'gateway'
    state.subscription &&= row.billing.subscription
    if (observedBilling) {
      state.usdMicros += row.billing.usdMicros
      state.billingCount++
      state.billingGateway &&= row.billing.source === 'gateway'
    }
  }
  return true
}

export function usageAccountingCost(state: Readonly<UsageAccountingState>): ObserverCost {
  const creditsComplete = state.originalsCount > 0 && state.creditsCount === state.originalsCount
  const complete =
    state.originalsCount > 0 &&
    state.billingCount === state.originalsCount &&
    Number.isSafeInteger(state.usdMicros)
  return {
    usdMicros: complete ? Math.max(0, state.usdMicros) : null,
    credits: creditsComplete ? Math.max(0, state.credits) : null,
    unit: 'credits',
    ...(state.conversionComplete && state.creditsPerUsd !== null
      ? { creditsPerUsd: state.creditsPerUsd }
      : {}),
    source: state.billingCount ? (state.billingGateway ? 'gateway' : 'estimated') : 'unknown',
    creditSource: state.creditsCount ? (state.creditsGateway ? 'gateway' : 'estimated') : 'unknown',
    complete,
    creditsComplete,
  }
}

/** The local view: totals, credits and charges as recorded, with the export's token observations. */
export function usageAccountingView(state: Readonly<UsageAccountingState>) {
  const any = state.originalsCount > 0
  const creditsComplete = any && state.legacyCreditsCount === state.originalsCount
  const billingComplete = any && state.legacyBillingCount === state.originalsCount
  return {
    totals: { ...state.totals },
    observedTokens: any
      ? structuredClone(state.observedTokens)
      : (Object.fromEntries(
          TOKEN_BUCKETS.map((key) => [key, { value: null, state: 'unknown' }]),
        ) as ObserverTokens),
    ...(state.legacyCreditsCount
      ? {
          credits: {
            amount: Math.max(0, state.legacyCredits),
            source:
              state.legacyCreditsGateway && creditsComplete ? ('gateway' as const) : ('estimated' as const),
            complete: creditsComplete,
          },
        }
      : {}),
    ...(state.legacyBillingCount
      ? {
          cost: {
            usdMicros: Math.max(0, state.legacyUsdMicros),
            source:
              state.legacyBillingGateway && billingComplete ? ('gateway' as const) : ('estimated' as const),
            subscription: state.subscription,
          },
        }
      : {}),
    reasoningComplete: any && state.reasoningComplete,
    billingComplete,
  }
}
