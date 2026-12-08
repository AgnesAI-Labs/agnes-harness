import { type CatalogPricing, catalogCredits, type TokenCounts } from '@agnes/protocol'

export type RawUsage = {
  inputTotal: number
  output: number
  buckets?: TokenCounts
  bucketSource?: 'transport'
}
export function measuredBuckets(u: RawUsage) {
  return u.bucketSource === 'transport' ? u.buckets : undefined
}

export function priceObserved(pricing: CatalogPricing | undefined, u: RawUsage) {
  if (
    pricing?.unit !== 'USD/1M tokens' ||
    pricing.rounding !== 'nearest-microcredit' ||
    !Number.isFinite(pricing.creditsPerUsd) ||
    pricing.creditsPerUsd <= 0
  )
    return NaN
  const rates = pricing.rates
  if (
    !rates ||
    [rates.input, rates.output, rates.cacheRead, rates.cacheWrite].some((r) => !Number.isFinite(r) || r < 0)
  )
    return NaN
  const measured = measuredBuckets(u)
  const buckets = measured ?? { input: u.inputTotal, output: u.output, cacheRead: 0, cacheWrite: 0 }
  if (!measured && (rates.input !== rates.cacheRead || rates.input !== rates.cacheWrite)) return NaN
  if (
    [buckets.input, buckets.output, buckets.cacheRead, buckets.cacheWrite].some(
      (n) => !Number.isSafeInteger(n) || n < 0,
    ) ||
    buckets.input + buckets.cacheRead + buckets.cacheWrite !== u.inputTotal ||
    buckets.output !== u.output
  )
    return NaN
  return catalogCredits(rates, buckets, pricing.creditsPerUsd, 'itemized').microCredits
}
