import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { ModelRecord } from '@agnes/protocol'
import { resolveImageDeliveryLimits } from '@agnes/protocol-validation'
import { KEPT_TOOL_IMAGES, type RequestMediaLimits } from '../orchestrator/request-media.js'
import { resolveModel } from '../step/inference.js'
import { resolvedModelRecord } from '../step/model-tools.js'
import type { SessionImpl } from '../step/session.js'

export function attachmentImagePolicy(session: SessionImpl) {
  const model = resolvedModelRecord(session.d.provider, resolveModel(session, 'primary'))
  return resolveImageDeliveryLimits(model, 'user')
}

/**
 * Limits for a session that keeps every tool image attached. The per-image limits stand; the ones
 * that count images in a request are widened to the number kept.
 */
export function keptImageLimits<
  M extends RequestMediaLimits,
  S extends { maxManifestEntries: number; maxCandidateBytes: number; maxCandidatePixels: number },
>(media: M, surface: S): { media: M; surface: S } {
  const n = KEPT_TOOL_IMAGES
  return {
    media: {
      ...media,
      nodeWindow: n,
      maxManifestEntries: Math.max(media.maxManifestEntries, n),
      maxSelectedImages: n,
      maxSelectedBlocks: 2 * n,
      maxSelectedBytes: n * media.maxBytesPerImage,
      maxSelectedPixels: n * media.maxPixelsPerImage,
    },
    surface: {
      ...surface,
      maxManifestEntries: Math.max(surface.maxManifestEntries, n),
      maxCandidateBytes: Math.max(surface.maxCandidateBytes, n * media.maxBytesPerImage),
      maxCandidatePixels: Math.max(surface.maxCandidatePixels, n * media.maxPixelsPerImage),
    },
  }
}

/**
 * How a kept tool image is delivered, since it is sent again with every later request. A PNG of
 * up to 288 KiB (384 KiB as base64) goes as it is, so small screenshots, diagrams and text stay
 * lossless. Anything larger goes as JPEG, at the first quality that fits 512 KiB, scaled down when
 * none does.
 */
export const KEPT_IMAGE_PNG_BYTES = 288 * 1024
export const KEPT_IMAGE_MAX_BYTES = 512 * 1024
export const KEPT_IMAGE_JPEG_QUALITIES: readonly number[] = [80, 70, 55, 40]

export function keptImageDelivery<D extends { maxBytes: number }>(delivery: D) {
  const maxBytes = Math.min(delivery.maxBytes, KEPT_IMAGE_MAX_BYTES)
  return {
    ...delivery,
    compact: {
      pngBytes: Math.min(maxBytes, KEPT_IMAGE_PNG_BYTES),
      maxBytes,
      jpegQualities: KEPT_IMAGE_JPEG_QUALITIES,
    },
  }
}

/**
 * The kept images are held to a budget: once they pass 24 MiB or the count a request may hold,
 * the oldest are left out down to 15 MiB and five eighths of that count. One cut frees room for
 * many more images, so the start of the request changes once and then stays as it is, which is
 * what a provider's prompt cache needs.
 */
export const KEPT_IMAGES_TRIGGER_BYTES = 24 * 1024 * 1024
export const KEPT_IMAGES_TARGET_BYTES = 15 * 1024 * 1024
const KEPT_IMAGES_TARGET_SHARE = 5 / 8

const imageUri = (block: { type: string; uri?: string; name?: string; mimeType?: string }) =>
  block.type === 'resource_link' && (block.name === 'image' || block.mimeType?.startsWith('image/'))
    ? block.uri
    : undefined

/**
 * The surface without the tool results whose images the budget leaves out. The cut is found by
 * going through every image-bearing result in order, so it depends on the ledger alone and falls
 * in the same place on every request until the budget is passed again. An image is counted at its
 * stored size, or at the delivery ceiling when it is larger, so nothing is read to find the cut:
 * a small PNG is delivered as stored, and no compact delivery is above the ceiling.
 */
export function withinKeptImageBudget(
  surface: readonly SurfaceNode[],
  model: ModelRecord | undefined,
): readonly SurfaceNode[] {
  const maxImages = Math.min(KEPT_TOOL_IMAGES, model?.inputLimits?.images?.maxPerRequest ?? Infinity)
  const targetImages = Math.floor(maxImages * KEPT_IMAGES_TARGET_SHARE)
  const results = surface.flatMap((node) => {
    if (node.kind !== 'tool_result') return []
    const data = node.event.data as {
      content?: Parameters<typeof imageUri>[0][]
      artifactRefs?: { sha256: string; size: number }[]
    }
    const uris = (data.content ?? []).flatMap((block) => imageUri(block) ?? [])
    const bytes = uris.reduce((sum, uri) => {
      const size = data.artifactRefs?.find((ref) => uri === `artifact://${ref.sha256}`)?.size
      return sum + Math.min(size ?? Infinity, KEPT_IMAGE_MAX_BYTES)
    }, 0)
    return uris.length ? [{ node, images: uris.length, bytes }] : []
  })
  let cut = 0
  let images = 0
  let bytes = 0
  for (const [index, result] of results.entries()) {
    images += result.images
    bytes += result.bytes
    if (images <= maxImages && bytes <= KEPT_IMAGES_TRIGGER_BYTES) continue
    // The newest result always stays, whatever it holds.
    for (; cut < index && (images > targetImages || bytes > KEPT_IMAGES_TARGET_BYTES); cut++) {
      images -= (results[cut] as (typeof results)[number]).images
      bytes -= (results[cut] as (typeof results)[number]).bytes
    }
  }
  if (cut === 0) return surface
  const left = new Set(results.slice(0, cut).map((result) => result.node))
  return surface.filter((node) => !left.has(node))
}

export function toolMediaLimits(model: ModelRecord | undefined, limits: RequestMediaLimits) {
  const delivery = resolveImageDeliveryLimits(model, 'tool')
  return {
    ...limits,
    minDimensionPerImage: Math.max(delivery.minDimension, limits.minDimensionPerImage ?? 0),
    maxBytesPerImage: Math.min(limits.maxBytesPerImage, delivery.maxBytes),
  }
}
