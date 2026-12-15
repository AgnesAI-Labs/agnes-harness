import { conservativeModelCredits } from '@agnes/core-child-control/child/credits'
import { canonicalJson } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { ModelRecord } from '@agnes/protocol'
import type { SessionImpl } from '../step/session.js'
import type { TreeBudgetTarget, TreeRootOptions } from './runtime-budget.js'

/** Quote the same deployment credits the provider binds to the original physical attempt. */
export function summaryQuote(
  s: SessionImpl,
  target: TreeBudgetTarget,
  input: number,
  output: number,
  pricing = s.d.provider.catalogPricing?.(target.route, target.model),
) {
  if (
    pricing?.unit !== 'USD/1M tokens' ||
    pricing.rounding !== 'nearest-microcredit' ||
    !Number.isFinite(pricing.creditsPerUsd) ||
    pricing.creditsPerUsd <= 0 ||
    [pricing.rates.input, pricing.rates.output, pricing.rates.cacheRead, pricing.rates.cacheWrite].some(
      (n) => !Number.isFinite(n) || n < 0,
    ) ||
    !Number.isSafeInteger(input) ||
    input < 0 ||
    !Number.isSafeInteger(output) ||
    output <= 0
  )
    throw new CoreError('E_BUDGET', 'summary has no authoritative price bound')
  return conservativeModelCredits(input, output, pricing.rates, pricing.creditsPerUsd)
}

export function reservationQuote(
  s: SessionImpl,
  target: TreeBudgetTarget,
  model: ModelRecord | undefined,
  hardCap: number | undefined,
  input: number,
  opts: TreeRootOptions,
) {
  const complete =
    model &&
    Number.isFinite(model.maxTokens) &&
    model.maxTokens > 0 &&
    Number.isFinite(model.cost.input) &&
    Number.isFinite(model.cost.output)
  if (
    hardCap !== undefined &&
    (!model ||
      model.pricingUnknown === true ||
      (opts.quotedCost && s.d.provider.bindPricing && opts.creditsPerUsd === undefined) ||
      (opts.quotedCost && canonicalJson(opts.quotedCost) !== canonicalJson(model.cost)) ||
      (Object.values(model.cost).some((n) => n > 0) &&
        !(Number.isFinite(opts.creditsPerUsd) && opts.creditsPerUsd! > 0)) ||
      !complete ||
      !Number.isFinite(model.cost.cacheRead) ||
      !Number.isFinite(model.cost.cacheWrite) ||
      Object.values(model.cost).some((rate) => rate < 0))
  )
    return
  const hasCatalogPricing = typeof s.d.provider.catalogPricing === 'function'
  if (hasCatalogPricing) {
    const price = s.d.provider.catalogPricing?.(target.route, target.model)
    // A model the deployment has no price for cannot be charged to a tree, so a request holds
    // nothing against it. A hard cap was refused above.
    if (!price && hardCap === undefined && model) {
      return complete
        ? { upper: 0, maxTokens: Math.min(opts.maxOutputTokens ?? Infinity, model.maxTokens) }
        : { upper: 0 }
    }
    if (!price || !model || !Number.isSafeInteger(model.maxTokens) || model.maxTokens <= 0) return
    const pricing = structuredClone(price)
    try {
      const upper = summaryQuote(s, target, input, opts.maxOutputTokens ?? model.maxTokens, pricing)
      return {
        upper: hardCap === undefined ? upper : Math.max(upper, ratedCredits(model, input, opts)),
        pricing,
        maxTokens: model.maxTokens,
      }
    } catch (error) {
      if (!(error instanceof CoreError) || error.code !== 'E_BUDGET') throw error
      return
    }
  }
  // A v1 provider can resolve a pinned model without publishing it in its local catalogue.
  return complete
    ? {
        upper: ratedCredits(model, input, opts),
        maxTokens: Math.min(opts.maxOutputTokens ?? Infinity, model.maxTokens),
      }
    : { upper: 0 }
}

function ratedCredits(model: ModelRecord, input: number, opts: TreeRootOptions) {
  return conservativeModelCredits(
    input,
    Math.min(opts.maxOutputTokens ?? Infinity, model.maxTokens),
    model.cost,
    opts.creditsPerUsd ?? 1,
  )
}
