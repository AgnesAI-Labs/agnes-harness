import type { ModelRecord } from '@agnes/protocol'
import { resolveImageDeliveryLimits } from '@agnes/protocol-validation'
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
