import { withTimeout } from '@agnes/core-effects/effects/wrap'
import type { RequestHeader as RequestHeaderData, RequestBody as WireBody } from '@agnes/protocol'
import { inputBound } from '../../request/model-limits.js'
import { onlyFrameImages } from '../../request/to-provider.js'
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

// These transport options change serialization, but cannot add a prompt or
// template. Only the adapter can bound the rendered request including them.
const frameOptions = new Set([
  'supportsStore',
  'maxTokensField',
  'requiresReasoningContentOnAssistantMessages',
  'thinkingFormat',
  'supportsStrictMode',
  'supportsMidConvoSystemMessages',
])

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
  const compat = Object.keys(record?.compat ?? {})
  const mapped =
    compat.length > 0 ||
    Object.keys(record?.thinkingLevelMap ?? {}).length > 0 ||
    (wire.sampling?.thinking !== undefined && wire.sampling.thinking !== 'off')
  if (
    (priced && !record) ||
    wire.contractId !== null ||
    record?.contract_id != null ||
    (mapped &&
      (!record || !onlyFrameImages(wire, imageCount) || !compat.every((key) => frameOptions.has(key)))) ||
    Object.entries(record?.samplingParams ?? {}).some(
      ([key, value]) =>
        !Number.isFinite(value) ||
        !['temperature', 'top_p', 'max_tokens', 'max_output_tokens', 'max_completion_tokens'].includes(key),
    )
  )
    return null
  // A reasoning route cannot use the raw wire alone. Require a finite
  // adapter envelope as well as the Host's verified placeholder measurement.
  const rendered = mapped ? s.d.provider.localBounds?.(wire)?.requestBytes : 1
  if (rendered === undefined || !Number.isSafeInteger(rendered) || rendered <= 0) return null
  try {
    const bound = await withTimeout(
      Promise.resolve(fallback({ wire, ...(media ? { media } : {}), imageCount, signal })),
      5000,
      'imageInputTokenFallback',
      signal,
    )
    return bound &&
      bound.imageCount === imageCount &&
      Number.isSafeInteger(bound.imageCount) &&
      Number.isSafeInteger(bound.tokens) &&
      bound.tokens > 0
      ? Math.max(bound.tokens, rendered)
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
