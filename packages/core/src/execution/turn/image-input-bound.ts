import { withTimeout } from '@agnes/core-effects/effects/wrap'
import type { RequestHeader as RequestHeaderData, RequestBody as WireBody } from '@agnes/protocol'
import { inputBound } from '../../request/model-limits.js'
import {
  attemptProviderCount,
  calibrationFingerprint,
  type ProviderCountAttempt,
} from '../../step/calibrate.js'
import type { SessionImpl } from '../../step/session.js'

/** Keep the latest successful Host measurement within this admission, including equivalent remints. */
export function hostImageMeasurement(s: SessionImpl, media: RequestHeaderData['media'], estimate: number) {
  let bound: { stamp: string; tokens: number } | undefined
  return {
    async measure(wire: WireBody, images: number) {
      const stamp = calibrationFingerprint(s, wire)
      const tokens = await fallbackImageInputTokens(s, wire, media, images, estimate)
      if (tokens !== null) bound = { stamp, tokens }
      return tokens
    },
    tokens(wire: WireBody) {
      return bound && bound.stamp === calibrationFingerprint(s, wire) ? bound.tokens : undefined
    },
  }
}

export type MeasureHostImages = ReturnType<typeof hostImageMeasurement>['measure']

export async function measureImageInput(
  s: SessionImpl,
  wire: WireBody,
  host: MeasureHostImages,
  images: number,
  estimate: number,
  counted?: ProviderCountAttempt,
) {
  let count = counted ?? (await attemptProviderCount(s, wire, estimate))
  if (count.kind === 'counted' && count.count.tokens > 0) return { count, tokens: count.count.tokens }
  // A zero count cannot describe a nonempty image request.
  if (count.kind === 'counted') count = { kind: 'unavailable', reason: 'failed' }
  const tokens = !s.ac.signal.aborted
    ? (inputBound(s.d.provider, wire) ?? (await host(wire, images)) ?? undefined)
    : undefined
  return { count, tokens }
}

export function wireImageCount(wire: WireBody): number {
  let count = 0
  for (const message of wire.messages)
    for (const block of message.content) if (block.type === 'image') count++
  return count
}

/**
 * Upper bound, in bytes, of what a thinking level renders into a request: the whole declared mapping
 * plus room for the field name. A token covers at least one byte, so this also bounds the tokens.
 */
const thinkingRenderBound = (map: unknown): number => Buffer.byteLength(JSON.stringify(map ?? {})) + 64

export async function fallbackImageInputTokens(
  s: SessionImpl,
  wire: WireBody,
  media: RequestHeaderData['media'],
  imageCount: number,
  estimate: number,
  signal = s.ac.signal,
): Promise<number | null> {
  const fallback = s.d.imageInputTokenFallback
  if (!fallback) return null
  const priced = typeof s.d.provider.catalogPricing === 'function'
  const record = s.d.provider.models().find((r) => r.route === wire.route && r.id === wire.model)
  if (
    (priced && !record) ||
    wire.contractId !== null ||
    record?.contract_id != null ||
    Object.keys(record?.compat ?? {}).length > 0 ||
    Object.entries(record?.samplingParams ?? {}).some(
      ([key, value]) =>
        !Number.isFinite(value) ||
        !['temperature', 'top_p', 'max_tokens', 'max_output_tokens', 'max_completion_tokens'].includes(key),
    )
  )
    return null
  try {
    const bound = await withTimeout(
      Promise.resolve(fallback({ wire, ...(media ? { media } : {}), imageCount, signal })),
      5000,
      'imageInputTokenFallback',
      signal,
    )
    // A thinking level adds a few rendered fields (an effort or budget value) that the serialized
    // wire does not carry; count their declared mapping on top so the bound stays an upper bound.
    const thinking = wire.sampling?.thinking !== undefined && wire.sampling.thinking !== 'off'
    const margin = thinking ? thinkingRenderBound(record?.thinkingLevelMap) : 0
    return bound &&
      bound.imageCount === imageCount &&
      Number.isSafeInteger(bound.imageCount) &&
      Number.isSafeInteger(bound.tokens) &&
      bound.tokens > 0
      ? bound.tokens + margin
      : null
  } catch (error) {
    await s.diag('budget-recount', {
      failed: true,
      estimate,
      message: `image token fallback failed: ${error instanceof Error ? error.message : String(error)}`,
    })
    return null
  }
}
