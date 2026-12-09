import { CoreError } from '@agnes/core-common/types'
import type { ModelRecord, Provider, RequestBody } from '@agnes/protocol'

export function primaryOutputLimit(configured: number | undefined, record: ModelRecord | undefined) {
  return configured === undefined ? undefined : Math.min(configured, record?.maxTokens ?? configured)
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

export function fitsPrimaryBounds(
  provider: Provider,
  wire: RequestBody,
  record: ModelRecord | undefined,
  input: number,
  window: number,
) {
  if (
    !Number.isSafeInteger(window) ||
    (record && !Number.isSafeInteger(record.contextWindow)) ||
    input + (wire.sampling?.maxTokens ?? record?.maxTokens ?? Infinity) >
      Math.min(window, record?.contextWindow ?? Infinity)
  )
    return false
  return fitsRequestBytes(provider, wire, record)
}

export function inputBound(provider: Provider, wire: RequestBody, counted?: number) {
  const bound = counted && counted > 0 ? counted : provider.localBounds?.(wire)?.inputTokens
  return bound !== undefined && Number.isSafeInteger(bound) && bound > 0 ? bound : undefined
}
