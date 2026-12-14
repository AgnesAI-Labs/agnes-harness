/**
 * capability: sdk_export:attachments
 *
 * 能力名：attachments
 * 它做什么：提供持久附件写入与引用接口。插件用 saveImage 保存图片附件，返回 attachmentId、媒体类型、
 *   字节数和宽高，后续消息可通过 attachmentId 回放；保存前校验图片文件头和尺寸。
 * 源码里的调用形态：
 *   const attachments = ctx.get('attachments')
 *   await attachments.saveImage({ data, mediaType: 'image/png', name: 'template.png' })
 * 为什么现有插件面替代不了：AGH 没有持久附件存储接口，
 *   模板参考图和源页缩略图无法作为可信附件跨轮次回放。
 */
import { Buffer } from 'node:buffer'

export type SupportedImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface SaveImageInput {
  data: Uint8Array
  mediaType: SupportedImageMediaType
  name?: string
  originalDimensions?: { width: number; height: number }
}

export interface SavedImage {
  attachmentId: string
  mediaType: SupportedImageMediaType
  bytes: number
  width: number
  height: number
  name?: string
  originalDimensions?: { width: number; height: number }
}

export interface DurableAttachmentHost {
  put(input: {
    data: Uint8Array
    mediaType: SupportedImageMediaType
    name?: string
  }): Promise<{ attachmentId: string }>
}

export interface AttachmentsService {
  saveImage(input: SaveImageInput): Promise<SavedImage>
}

const MAX_IMAGE_BYTES = 64 * 1024 * 1024
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function readBigEndian16(bytes: Buffer, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1]
}

function readBigEndian32(bytes: Buffer, offset: number): number {
  return (bytes[offset] * 0x1000000) + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3]
}

function probePng(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 24) throw new Error('PNG image is truncated')
  if (!PNG_SIGNATURE.every((value, index) => bytes[index] === value)) throw new Error('PNG signature is invalid')
  return { width: readBigEndian32(bytes, 16), height: readBigEndian32(bytes, 20) }
}

function probeGif(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 10) throw new Error('GIF image is truncated')
  const header = bytes.toString('ascii', 0, 6)
  if (header !== 'GIF87a' && header !== 'GIF89a') throw new Error('GIF signature is invalid')
  return {
    width: bytes[6] | (bytes[7] << 8),
    height: bytes[8] | (bytes[9] << 8)
  }
}

function probeJpeg(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('JPEG signature is invalid')
  let offset = 2
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    let marker = bytes[offset + 1]
    offset += 2
    while (marker === 0xff && offset < bytes.length) {
      marker = bytes[offset]
      offset += 1
    }
    if (marker === 0xd8 || marker === 0xd9) continue
    if (offset + 2 > bytes.length) break
    const length = readBigEndian16(bytes, offset)
    if (length < 2 || offset + length > bytes.length) break
    const isFrame = marker >= 0xc0 && marker <= 0xcf &&
      marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isFrame) {
      if (offset + 7 > bytes.length) break
      return {
        height: readBigEndian16(bytes, offset + 3),
        width: readBigEndian16(bytes, offset + 5)
      }
    }
    offset += length
  }
  throw new Error('JPEG frame header was not found')
}

function probeWebp(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 30) throw new Error('WebP image is truncated')
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') {
    throw new Error('WebP signature is invalid')
  }
  const fourcc = bytes.toString('ascii', 12, 16)
  if (fourcc === 'VP8X') {
    return {
      width: 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16),
      height: 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16)
    }
  }
  if (fourcc === 'VP8 ') {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      throw new Error('WebP VP8 frame header is invalid')
    }
    return {
      width: (bytes[26] | (bytes[27] << 8)) & 0x3fff,
      height: (bytes[28] | (bytes[29] << 8)) & 0x3fff
    }
  }
  if (fourcc === 'VP8L') {
    if (bytes[20] !== 0x2f) throw new Error('WebP VP8L signature is invalid')
    const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24)
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1
    }
  }
  throw new Error('Unsupported WebP chunk type')
}

export function probeImageDimensions(
  data: Uint8Array,
  mediaType: SupportedImageMediaType
): { width: number; height: number } {
  const bytes = Buffer.from(data)
  let dimensions: { width: number; height: number }
  if (mediaType === 'image/png') dimensions = probePng(bytes)
  else if (mediaType === 'image/jpeg') dimensions = probeJpeg(bytes)
  else if (mediaType === 'image/gif') dimensions = probeGif(bytes)
  else if (mediaType === 'image/webp') dimensions = probeWebp(bytes)
  else throw new Error(`Unsupported image media type: ${String(mediaType)}`)
  if (!Number.isInteger(dimensions.width) || dimensions.width <= 0 ||
      !Number.isInteger(dimensions.height) || dimensions.height <= 0) {
    throw new Error('Image dimensions are invalid')
  }
  return dimensions
}

export function createAttachmentsService(host: DurableAttachmentHost): AttachmentsService {
  return {
    async saveImage(input) {
      if (!input || !(input.data instanceof Uint8Array)) {
        throw new Error('attachments.saveImage requires image bytes')
      }
      if (input.mediaType !== 'image/png' && input.mediaType !== 'image/jpeg' &&
          input.mediaType !== 'image/webp' && input.mediaType !== 'image/gif') {
        throw new Error('attachments.saveImage mediaType must be png, jpeg, webp or gif')
      }
      if (input.data.byteLength === 0 || input.data.byteLength > MAX_IMAGE_BYTES) {
        throw new Error('attachments.saveImage bytes must be between 1 byte and 64 MiB')
      }
      if (input.name !== undefined && (typeof input.name !== 'string' || input.name.length > 240)) {
        throw new Error('attachments.saveImage name must be a short string')
      }
      const dimensions = probeImageDimensions(input.data, input.mediaType)
      if (input.originalDimensions !== undefined) {
        const original = input.originalDimensions
        if (!Number.isInteger(original.width) || original.width <= 0 ||
            !Number.isInteger(original.height) || original.height <= 0) {
          throw new Error('attachments.saveImage originalDimensions is invalid')
        }
      }
      const stored = await host.put({
        data: input.data,
        mediaType: input.mediaType,
        ...(input.name === undefined ? {} : { name: input.name })
      })
      if (!stored || typeof stored.attachmentId !== 'string' || stored.attachmentId === '') {
        throw new Error('attachments host returned an invalid attachment id')
      }
      return {
        attachmentId: stored.attachmentId,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: dimensions.width,
        height: dimensions.height,
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.originalDimensions === undefined ? {} : { originalDimensions: { ...input.originalDimensions } })
      }
    }
  }
}
