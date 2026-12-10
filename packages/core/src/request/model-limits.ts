import { CoreError } from '@agnes/core-common/types'
import type { ModelRecord, Provider, RequestBody } from '@agnes/protocol'

export function primaryOutputLimit(configured: number | undefined, record: ModelRecord | undefined) {
  // Structured projections and their eventual requests must carry the same explicit window reserve.
  return configured === undefined ? record?.maxTokens : Math.min(configured, record?.maxTokens ?? configured)
}

function fitsRequestBytes(provider: Provider, wire: RequestBody, record: ModelRecord | undefined) {
  const limit = record?.inputLimits?.maxRequestBytes
  if (limit === undefined) return true
  const bytes = provider.localBounds?.(wire)?.requestBytes
  return bytes !== undefined && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= limit
}

export function checkRequestBytes(provider: Provider, wire: RequestBody, record: ModelRecord | undefined) {
  if (!fitsRequestBytes(provider, wire, record))
    throw new CoreError('E_BUDGET', 'route request byte bound unavailable or too large')
}

export function fundedOutputLimit(provider: Provider, wire: RequestBody, fallback = Infinity) {
  const requested = wire.sampling?.maxTokens ?? fallback
  const bounds = provider.localBounds?.(wire)
  const funded = Math.max(requested, bounds?.minimumOutputTokens ?? 1)
  const effective = bounds?.outputTokens
  if (
    effective === null ||
    (effective === undefined && provider.catalogPricing?.(wire.route, wire.model) != null) ||
    (effective !== undefined && (!Number.isSafeInteger(effective) || effective < 1 || effective > funded))
  )
    return Infinity
  return funded
}

export function fitsPrimaryBounds(
  provider: Provider,
  wire: RequestBody,
  record: ModelRecord | undefined,
  input: number,
  window: number,
) {
  const output = fundedOutputLimit(provider, wire, record?.maxTokens)
  if (
    !Number.isSafeInteger(window) ||
    (record && !Number.isSafeInteger(record.contextWindow)) ||
    (record && output > record.maxTokens) ||
    input + output > Math.min(window, record?.contextWindow ?? Infinity)
  )
    return false
  return fitsRequestBytes(provider, wire, record)
}

export function inputBound(provider: Provider, wire: RequestBody, counted?: number) {
  const bound = counted && counted > 0 ? counted : provider.localBounds?.(wire)?.inputTokens
  return bound !== undefined && Number.isSafeInteger(bound) && bound > 0 ? bound : undefined
}

/** A local text count can size a window without bounding the provider's bill.
 * Use the adapter's conservative token envelope for holds when available. */
export function reservationInput(provider: Provider, wire: RequestBody, tokens: number, local: boolean) {
  const upper = local && provider.localBounds?.(wire)?.inputTokens
  return typeof upper === 'number' && Number.isSafeInteger(upper) ? Math.max(tokens, upper) : tokens
}
