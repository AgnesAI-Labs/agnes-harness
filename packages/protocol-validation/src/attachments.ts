import { AttachmentError } from './attachment-errors.js'
import { decodeAttachmentData, USER_MESSAGE_IMAGE_LIMITS } from './safe-image.js'
import { validateStoredAttachment } from './stored-attachments.js'

export const USER_MESSAGE_ATTACHMENT_LIMITS = Object.freeze({
  maxCount: 50,
  maxAggregateBytes: USER_MESSAGE_IMAGE_LIMITS.maxAggregateBytes,
})

/** Applies to files and images together, independently of the model's image limits. */
export function validateUserAttachments(
  content: readonly {
    type: string
    data?: string
    name?: string
    mimeType?: string
    uri?: string
    attachment?: unknown
  }[],
  deferImageDecode = false,
): void {
  const attachments = content.filter(
    (block) =>
      block.type === 'file' ||
      block.type === 'image' ||
      (block.type === 'resource_link' &&
        (block.attachment !== undefined || block.uri?.startsWith('agnes-upload:'))),
  )
  if (attachments.length > USER_MESSAGE_ATTACHMENT_LIMITS.maxCount)
    throw new AttachmentError(
      'ATTACHMENT_COUNT',
      'ATTACHMENT_COUNT: A message can hold at most 50 attachments.',
    )
  let total = 0
  for (const block of attachments) {
    if (block.type === 'resource_link' && block.attachment !== undefined) {
      validateStoredAttachment(block)
      total += block.attachment.artifact.size
      if (!Number.isSafeInteger(total) || total > USER_MESSAGE_ATTACHMENT_LIMITS.maxAggregateBytes)
        throw new AttachmentError('ATTACHMENT_BYTES')
      continue
    }
    if (block.type === 'resource_link') {
      if (
        !/^agnes-upload:\/\/[a-f0-9]{64}\/[a-f0-9]{64}\/[0-9]+\/[a-f0-9-]{36}$/u.test(block.uri ?? '') ||
        !Number.isSafeInteger(Number(block.uri?.split('/')[4])) ||
        !block.name ||
        block.name.length > 256 ||
        [...block.name].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
        !block.mimeType ||
        block.mimeType.length > 128 ||
        !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu.test(block.mimeType)
      )
        throw new Error('Uploaded attachment reference is invalid.')
      continue
    }
    if (typeof block.data !== 'string') throw new Error('Attachment data must be Base64.')
    if (
      block.type === 'file' &&
      (typeof block.name !== 'string' ||
        block.name.length === 0 ||
        block.name.length > 256 ||
        [...block.name].some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ) ||
        typeof block.mimeType !== 'string' ||
        !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu.test(block.mimeType) ||
        block.mimeType.length > 128)
    )
      throw new Error('Attachment name or MIME type is invalid.')
    const remaining = USER_MESSAGE_ATTACHMENT_LIMITS.maxAggregateBytes - total
    const decodedSize =
      (block.data.length / 4) * 3 - (block.data.endsWith('==') ? 2 : block.data.endsWith('=') ? 1 : 0)
    if (decodedSize > remaining)
      throw new AttachmentError(
        'ATTACHMENT_BYTES',
        'Attachments in one message must total no more than 100 MiB.',
      )
    if (block.type === 'image' && deferImageDecode) {
      total += decodedSize
      continue
    }
    const bytes = decodeAttachmentData(block.data, Math.max(remaining, 1))
    total += bytes.byteLength
    if (total > USER_MESSAGE_ATTACHMENT_LIMITS.maxAggregateBytes)
      throw new AttachmentError(
        'ATTACHMENT_BYTES',
        'Attachments in one message must total no more than 100 MiB.',
      )
  }
}

export * from './attachment-errors.js'
export * from './stored-attachments.js'
