import { sha256Hex } from '@agnes/core-common/request/hash'
import type { AttachmentImagePolicy } from '@agnes/extension-api'
import { AttachmentError } from '@agnes/protocol'
import {
  decodeOriginalImage,
  decodeSafeImageBytes,
  pixelOnlyPng,
  USER_IMAGE_ORIGINAL_LIMITS,
  USER_MESSAGE_IMAGE_LIMITS,
} from '@agnes/protocol-validation'
import type { SessionImpl } from '../step/session.js'
import { attachmentOperation } from './attachment-operation.js'

export { pixelOnlyPng } from '@agnes/protocol-validation'

export function verifyImageReceipt(
  ref: { mime: string; size: number; sha256: string },
  bytes: Uint8Array,
  mime: string,
) {
  if (ref.mime !== mime || ref.size !== bytes.length || ref.sha256 !== sha256Hex(bytes))
    throw new AttachmentError('ATTACHMENT_HASH_MISMATCH')
}
/** Scoped derived bytes are verified before they become a tool-result or inline user image. */
export async function renderImage(
  session: SessionImpl,
  input: { bytes: Uint8Array; mimeType: string },
  policy: AttachmentImagePolicy & { maxPixels?: number },
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  if (input.bytes.length > USER_IMAGE_ORIGINAL_LIMITS.maxBytesPerImage)
    throw new AttachmentError('ATTACHMENT_BYTES')
  if (policy.maxBytes < 1) throw new AttachmentError('ATTACHMENT_BYTES')
  const store = session.d.runtime.attachmentStore()
  const limits = {
    ...USER_MESSAGE_IMAGE_LIMITS,
    minDimensionPerImage: policy.minDimension ?? 1,
    maxBytesPerImage: policy.maxBytes,
  }
  if ('maxPixels' in policy && typeof policy.maxPixels === 'number') {
    const source = await decodeOriginalImage(input, USER_IMAGE_ORIGINAL_LIMITS, signal)
    const scale = Math.min(1, Math.sqrt(policy.maxPixels / source.pixels))
    if (scale < 1) {
      const long = Math.max(source.width, source.height),
        short = Math.min(source.width, source.height)
      let edge = Math.max(1, Math.floor(long * scale))
      while (edge > 1 && edge * Math.max(1, Math.round((edge * short) / long)) > policy.maxPixels) edge--
      policy = {
        ...policy,
        maxWidth: Math.min(policy.maxWidth, edge),
        maxHeight: Math.min(policy.maxHeight, edge),
      }
    }
  }
  let bytes: Uint8Array
  let mime = input.mimeType
  if (store?.imageVersion) {
    const scope = { sessionKey: session.key, lane: session.lane }
    const pending = store.store(scope, input.bytes, input.mimeType, signal)
    const original = await attachmentOperation(pending, signal).catch((error: unknown) => {
      void pending.then((receipt) => store.discard(scope, receipt.id)).catch(() => {})
      throw error
    })
    try {
      if (
        original.artifact.mime !== input.mimeType ||
        original.artifact.size !== input.bytes.length ||
        original.artifact.sha256 !== sha256Hex(input.bytes)
      )
        throw new AttachmentError('ATTACHMENT_HASH_MISMATCH')
      const version = await attachmentOperation(
        store.imageVersion(scope, original.artifact, policy, signal),
        signal,
      )
      // Compact delivery may turn a PNG into a JPEG; nothing else changes the format.
      mime = version.artifact.mime
      if (
        (mime !== input.mimeType && !(policy.compact && mime === 'image/jpeg')) ||
        version.artifact.size > (policy.compact?.maxBytes ?? policy.maxBytes)
      )
        throw new AttachmentError('ATTACHMENT_DATA')
      bytes = await attachmentOperation(session.d.runtime.artifactGet(version.artifact), signal)
      if (bytes.length !== version.artifact.size || sha256Hex(bytes) !== version.artifact.sha256)
        throw new AttachmentError('ATTACHMENT_HASH_MISMATCH')
    } finally {
      await attachmentOperation(store.discard(scope, original.id), signal)
    }
  } else {
    bytes = await pixelOnlyPng(decodeSafeImageBytes(input, limits), signal)
  }
  signal.throwIfAborted()
  const image = decodeSafeImageBytes({ bytes, mimeType: mime }, limits)
  if (
    image.width > policy.maxWidth ||
    image.height > policy.maxHeight ||
    image.pixels > (policy.maxPixels ?? Infinity)
  )
    throw new AttachmentError('ATTACHMENT_PIXELS')
  return image
}
