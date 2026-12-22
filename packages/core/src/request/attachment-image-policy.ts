import type { ModelRecord } from '@agnes/protocol'
import { resolveImageDeliveryLimits, resolveToolImageDeliveryLimits } from '@agnes/protocol-validation'
import type { RequestMediaLimits } from '../orchestrator/request-media.js'
import { resolveModel } from '../step/inference.js'
import { resolvedModelRecord } from '../step/model-tools.js'
import type { SessionImpl } from '../step/session.js'

export function attachmentImagePolicy(session: SessionImpl) {
  const model = resolvedModelRecord(session.d.provider, resolveModel(session, 'primary'))
  return resolveImageDeliveryLimits(model, 'user')
}

export function toolMediaLimits(model: ModelRecord | undefined, limits: RequestMediaLimits) {
  const delivery = resolveImageDeliveryLimits(model, 'tool')
  return {
    ...limits,
    minDimensionPerImage: Math.max(delivery.minDimension, limits.minDimensionPerImage ?? 0),
    maxBytesPerImage: Math.min(limits.maxBytesPerImage, delivery.maxBytes),
  }
}

/** Model, runtime and (where applicable) screenshot limits can only narrow one another. */
export function toolDeliveryPolicy(
  model: ModelRecord | undefined,
  limits: RequestMediaLimits | undefined,
  highResolution: boolean,
  capture?: { maxImageDimension: number; maxBytesPerImage: number },
) {
  const delivery = resolveToolImageDeliveryLimits(model, !capture && highResolution)
  if (!limits) return delivery
  const edge = Math.min(limits.maxDimensionPerImage, capture?.maxImageDimension ?? Infinity)
  return {
    ...delivery,
    minDimension: Math.max(delivery.minDimension, limits.minDimensionPerImage ?? 0),
    maxWidth: Math.min(edge, delivery.maxWidth),
    maxHeight: Math.min(edge, delivery.maxHeight),
    maxBytes: Math.min(
      delivery.maxBytes,
      limits.maxBytesPerImage,
      limits.maxSelectedBytes,
      capture?.maxBytesPerImage ?? Infinity,
    ),
    maxPixels: Math.min(delivery.maxPixels, limits.maxPixelsPerImage, limits.maxSelectedPixels),
  }
}
