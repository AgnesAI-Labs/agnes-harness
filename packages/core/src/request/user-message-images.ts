import { CoreError } from '@agnes/core-common/types'
import { type ContentBlock, modelImageInputError } from '@agnes/protocol'
import {
  AttachmentError,
  decodeSafeImages,
  resolveImageDeliveryLimits,
  SafeImageError,
  type SafeImageLimits,
  USER_IMAGE_ORIGINAL_LIMITS,
  USER_MESSAGE_IMAGE_LIMITS,
  validateUserAttachments,
} from '@agnes/protocol-validation'

import { resolveModel } from '../step/inference.js'
import { resolvedModelRecord } from '../step/model-tools.js'
import type { SessionImpl } from '../step/session.js'

export function validateQueuedImages(session: SessionImpl, content: readonly ContentBlock[]) {
  if (!Array.isArray(content) || !content.some((b) => b?.type === 'image'))
    return validateUserMessageImages(content)
  const scalable = !!session.d.runtime.attachmentStore()?.imageVersion
  const model = resolvedModelRecord(session.d.provider, resolveModel(session, 'primary'))
  const policy = resolveImageDeliveryLimits(model, 'user')
  validateUserMessageImages(
    content,
    {
      ...(scalable ? USER_IMAGE_ORIGINAL_LIMITS : USER_MESSAGE_IMAGE_LIMITS),
      minDimensionPerImage: policy.minDimension,
      ...(scalable ? {} : { maxBytesPerImage: policy.maxBytes }),
    },
    scalable,
  )
  const error = modelImageInputError(model, [{ content }], scalable ? 'original' : 'delivery')
  if (error) throw new CoreError('E_ENVELOPE', error)
}

type UserImage = Extract<ContentBlock, { type: 'image' }>

/** Validate untrusted image blocks before an inbox event can persist them. */
export function validateUserMessageImages(
  content: readonly ContentBlock[],
  limits: SafeImageLimits = USER_MESSAGE_IMAGE_LIMITS,
  deferImageDecode = false,
): void {
  try {
    validateUserAttachments(content, deferImageDecode)
  } catch (error) {
    throw new CoreError('E_ENVELOPE', error instanceof Error ? error.message : 'Invalid attachment.', {
      code:
        error instanceof AttachmentError
          ? error.code
          : error instanceof SafeImageError && error.code === 'BYTE_LIMIT'
            ? 'ATTACHMENT_BYTES'
            : 'ATTACHMENT_DATA',
    })
  }
  const images = content.filter((block): block is UserImage => block.type === 'image')
  if (images.length === 0) return

  try {
    if (!deferImageDecode) decodeSafeImages(images, limits)
    else if (images.some((image) => image.data.length > 4 * Math.ceil(limits.maxBytesPerImage / 3)))
      throw new SafeImageError('BYTE_LIMIT', 'Encoded original exceeds intake limit')
  } catch (error) {
    if (error instanceof SafeImageError)
      throw new CoreError('E_ENVELOPE', `user image rejected (${error.code})`, {
        code:
          error.code === 'BYTE_LIMIT'
            ? 'ATTACHMENT_BYTES'
            : error.code === 'PIXEL_LIMIT'
              ? 'ATTACHMENT_PIXELS'
              : error.code === 'MIME_MISMATCH'
                ? 'ATTACHMENT_MIME'
                : 'ATTACHMENT_DATA',
      })
    throw error
  }
}
