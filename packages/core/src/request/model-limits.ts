import { CoreError } from '@agnes/core-common/types'
import type { ModelRecord, Provider, RequestBody } from '@agnes/protocol'

export function primaryOutputLimit(configured: number | undefined, record: ModelRecord | undefined) {
  return configured === undefined ? undefined : Math.min(configured, record?.maxTokens ?? configured)
}

export function checkRequestBytes(provider: Provider, wire: RequestBody, record: ModelRecord | undefined) {
  const limit = record?.inputLimits?.maxRequestBytes
  if (limit === undefined) return
  const bytes = provider.localBounds?.(wire)?.requestBytes
  if (bytes === undefined || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > limit)
    throw new CoreError('E_BUDGET', 'route request byte bound unavailable or too large')
}

export function inputBound(provider: Provider, wire: RequestBody, counted?: number) {
  const bound = counted && counted > 0 ? counted : provider.localBounds?.(wire)?.inputTokens
  return bound !== undefined && Number.isSafeInteger(bound) && bound > 0 ? bound : undefined
}
