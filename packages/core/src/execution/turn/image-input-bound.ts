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

const SAFE_IMAGE_FALLBACK_COMPAT = new Map<string, ReadonlySet<string>>([
  ['promptCacheKeyMode', new Set(['auto', 'enabled', 'disabled'])],
  ['maxTokensField', new Set(['max_tokens', 'max_completion_tokens'])],
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function unsafeImageFallbackCompat(compat: unknown): boolean {
  if (compat === undefined || compat === null) return false
  if (!isPlainRecord(compat)) return true
  return Object.entries(compat).some(([key, value]) => {
    const allowed = SAFE_IMAGE_FALLBACK_COMPAT.get(key)
    return !allowed || typeof value !== 'string' || !allowed.has(value)
  })
}

function unsafeThinkingLevelMap(map: unknown): boolean {
  if (map === undefined || map === null) return false
  if (!isPlainRecord(map)) return true
  return Object.values(map).some((value) => typeof value !== 'string')
}

/**
 * Upper bound, in bytes, of what thinking configuration renders into a request (including
 * `openai-responses` encrypted-content includes and disabled-thinking fields on reasoning models).
 * A token covers at least one byte, so this also bounds the tokens.
 */
const thinkingRenderBound = (map: Record<string, string> | undefined): number =>
  Buffer.byteLength(JSON.stringify(map ? Object.fromEntries(Object.entries(map)) : {})) + 192

/**
 * Upper bound, in bytes, of safe wire-routing fields rendered alongside the serialized wire (such
 * as `prompt_cache_key` derived from `sessionKey`, whether explicit or auto-enabled on known hosts).
 */
const wireRoutingRenderBound = (sessionKey: string, compat: Record<string, string> | undefined): number =>
  Math.max(64, Buffer.byteLength(JSON.stringify(sessionKey))) +
  (compat ? Buffer.byteLength(JSON.stringify(Object.fromEntries(Object.entries(compat)))) : 0) +
  96

function autoPromptCacheKeyHost(api: string | undefined, baseUrl: string | undefined): boolean {
  if (api !== 'openai-completions' || !baseUrl) return false
  const parsed = URL.parse(baseUrl)
  if (parsed?.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase()
  return host === 'api.openai.com' || host === 'baseten.co' || host.endsWith('.baseten.co')
}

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
  // A charged request needs a verified bound for its wire shape. An unpriced model with no hard cap
  // is charged nothing, so the host estimate admits it across custom compat or thinking gateways.
  const charged =
    s.turn?.hardBudgetCap !== undefined || !!s.d.provider.catalogPricing?.(wire.route, wire.model) || !priced
  if (
    charged &&
    ((priced && !record) ||
      wire.contractId !== null ||
      record?.contract_id != null ||
      unsafeImageFallbackCompat(record?.compat) ||
      unsafeThinkingLevelMap(record?.thinkingLevelMap) ||
      Object.entries(record?.samplingParams ?? {}).some(
        ([key, value]) =>
          !Number.isFinite(value) ||
          !['temperature', 'top_p', 'max_tokens', 'max_output_tokens', 'max_completion_tokens'].includes(key),
      ))
  )
    return null
  try {
    const bound = await withTimeout(
      Promise.resolve(fallback({ wire, ...(media ? { media } : {}), imageCount, signal })),
      5000,
      'imageInputTokenFallback',
      signal,
    )
    const thinkingLevelMap =
      isPlainRecord(record?.thinkingLevelMap) && !unsafeThinkingLevelMap(record?.thinkingLevelMap)
        ? (record.thinkingLevelMap as Record<string, string>)
        : undefined
    const thinkingActive =
      (wire.sampling?.thinking !== undefined && wire.sampling.thinking !== 'off') ||
      record?.reasoning === true ||
      (thinkingLevelMap !== undefined && Object.keys(thinkingLevelMap).length > 0)
    const compat =
      isPlainRecord(record?.compat) && !unsafeImageFallbackCompat(record?.compat)
        ? (record.compat as Record<string, string>)
        : undefined
    const routingActive =
      (compat !== undefined && Object.keys(compat).length > 0) ||
      autoPromptCacheKeyHost(record?.api, record?.baseUrl)
    const margin =
      (thinkingActive ? thinkingRenderBound(thinkingLevelMap) : 0) +
      (routingActive ? wireRoutingRenderBound(wire.sessionKey, compat) : 0)
    const total = bound ? bound.tokens + margin : NaN
    return bound &&
      bound.imageCount === imageCount &&
      Number.isSafeInteger(bound.imageCount) &&
      Number.isSafeInteger(bound.tokens) &&
      bound.tokens > 0 &&
      Number.isSafeInteger(total)
      ? total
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
