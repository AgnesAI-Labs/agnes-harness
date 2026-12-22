import { sha256Hex } from '@agnes/core-common/request/hash'
import type { AttachmentImagePolicy } from '@agnes/extension-api'
import { AttachmentError } from '@agnes/protocol'
import {
  decodeOriginalImage,
  decodeSafeImageBytes,
  imagePixelEdge,
  imageRenditionLimits,
  NativeRenditionRequired,
  pixelOnlyPng,
  type RenditionOptions,
  type SafeImage,
  SafeImageError,
  USER_IMAGE_ORIGINAL_LIMITS,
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
  requested: AttachmentImagePolicy & RenditionOptions,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  if (input.bytes.length > USER_IMAGE_ORIGINAL_LIMITS.maxBytesPerImage)
    throw new AttachmentError('ATTACHMENT_BYTES')
  let policy = Object.freeze({ ...requested })
  if (policy.maxBytes < 1) throw new AttachmentError('ATTACHMENT_BYTES')
  const store = session.d.runtime.attachmentStore()
  const limits = imageRenditionLimits(policy)
  // Only a tighter area budget needs an additional pass to constrain dimension-only stores.
  if (store?.imageVersion && limits.maxPixelsPerImage < policy.maxWidth * policy.maxHeight) {
    const source = await decodeOriginalImage(input, USER_IMAGE_ORIGINAL_LIMITS, signal)
    const edge = imagePixelEdge(source.width, source.height, limits.maxPixelsPerImage)
    if (edge < limits.minDimensionPerImage) throw new AttachmentError('ATTACHMENT_PIXELS')
    policy = Object.freeze({
      ...policy,
      maxWidth: Math.min(policy.maxWidth, edge),
      maxHeight: Math.min(policy.maxHeight, edge),
    })
  }
  let image: SafeImage
  if (store?.imageVersion) {
    const scope = { sessionKey: session.key, lane: session.lane }
    const pending = store.store(scope, input.bytes, input.mimeType, signal)
    const original = await attachmentOperation(pending, signal).catch((error: unknown) => {
      void pending.then((receipt) => store.discard(scope, receipt.id)).catch(() => {})
      throw error
    })
    try {
      verifyImageReceipt(original.artifact, input.bytes, input.mimeType)
      const version = await attachmentOperation(
        store.imageVersion(scope, original.artifact, policy, signal),
        signal,
      )
      const artifact = Object.freeze({ ...version.artifact })
      const { width, height } = version
      if (
        artifact.mime !== input.mimeType ||
        !Number.isSafeInteger(artifact.size) ||
        artifact.size < 1 ||
        artifact.size > policy.maxBytes ||
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width < limits.minDimensionPerImage ||
        height < limits.minDimensionPerImage ||
        width > policy.maxWidth ||
        height > policy.maxHeight ||
        width * height > limits.maxPixelsPerImage
      )
        throw new AttachmentError('ATTACHMENT_DATA')
      const bytes = await attachmentOperation(session.d.runtime.artifactGet(artifact), signal)
      verifyImageReceipt(artifact, bytes, input.mimeType)
      // A store claiming success must return a valid rendition. Never classify forged output
      // as an optional source that merely failed to fit.
      try {
        image = decodeSafeImageBytes({ bytes, mimeType: input.mimeType }, limits)
      } catch (error) {
        if (error instanceof SafeImageError) throw new AttachmentError('ATTACHMENT_DATA')
        throw error
      }
      if (image.width !== width || image.height !== height) throw new AttachmentError('ATTACHMENT_DATA')
    } finally {
      await attachmentOperation(store.discard(scope, original.id), signal)
    }
  } else {
    const source = await decodeOriginalImage(input, USER_IMAGE_ORIGINAL_LIMITS, signal)
    if (
      source.width > policy.maxWidth ||
      source.height > policy.maxHeight ||
      source.pixels > limits.maxPixelsPerImage ||
      source.bytes.length > policy.maxBytes
    )
      throw new NativeRenditionRequired()
    if (Math.min(source.width, source.height) < limits.minDimensionPerImage)
      throw new AttachmentError('ATTACHMENT_PIXELS')
    const bytes = await pixelOnlyPng(source, signal)
    if (bytes.length > policy.maxBytes) throw new AttachmentError('ATTACHMENT_BYTES')
    image = decodeSafeImageBytes({ bytes, mimeType: input.mimeType }, limits)
    if (image.width !== source.width || image.height !== source.height)
      throw new AttachmentError('ATTACHMENT_DATA')
  }
  signal.throwIfAborted()
  return image
}
