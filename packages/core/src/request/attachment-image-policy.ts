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

export function toolMediaLimits(model: ModelRecord | undefined, limits: RequestMediaLimits) {
  const delivery = resolveImageDeliveryLimits(model, 'tool')
  return {
    ...limits,
    minDimensionPerImage: Math.max(delivery.minDimension, limits.minDimensionPerImage ?? 0),
    maxBytesPerImage: Math.min(limits.maxBytesPerImage, delivery.maxBytes),
  }
}
