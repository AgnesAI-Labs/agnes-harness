import { type CatalogPricing, catalogCredits, type TokenCounts } from '@agnes/protocol'

export type RawUsage = {
  inputTotal: number
  output: number
  /** Cache hits included in the raw provider input total. */
  cachedRead?: number | null
  buckets?: TokenCounts
  bucketSource?: 'transport'
}
export function measuredCacheRead(u: Pick<RawUsage, 'bucketSource' | 'cachedRead'>) {
  return u.bucketSource === 'transport' ? u.cachedRead : null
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
  // A provider can report cache hits without separating ordinary input from cache writes.
  // Price their combined remainder only at an identical rate. Never publish an inferred split.
  if (!measured && rates.input !== rates.cacheWrite) return NaN
  const hits = measuredCacheRead(u)
  if (!measured && rates.input !== rates.cacheRead && hits == null) return NaN
  const cacheRead = rates.input === rates.cacheRead ? 0 : (hits ?? 0)
  const buckets = measured ?? { input: u.inputTotal - cacheRead, output: u.output, cacheRead, cacheWrite: 0 }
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
