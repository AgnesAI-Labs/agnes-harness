import { AttachmentError } from './attachment-errors.js'
import { decodeSafeImage, TOOL_IMAGE_ORIGINAL_LIMITS, USER_MESSAGE_IMAGE_LIMITS } from './safe-image.js'

// An internal lifecycle hook. The caller can stop waiting before the native codec stops running.
export type RenditionOptions = {
  maxPixels?: number
  onNativeWork?: (settled: Promise<void>) => void
}

type ImageModel = {
  baseUrl?: string
  route?: string
  input?: readonly string[]
  inputLimits?: {
    images?: {
      maxPerMessage?: number
      maxPerRequest?: number
      resize?: { maxWidth?: number; maxHeight?: number; maxBytes?: number; jpegQuality?: number }
    }
  }
}
type ImageBlock = { type: string; data?: string; mimeType?: string }

const defaultEdge = 1456
const pilotEdge = 2048
const deliveryBytes = 4 * 1024 * 1024

/** Product limits remain independent of the provider's optional catalogue limits. */
export function userImagePolicy(model: ImageModel | undefined) {
  const limits = model?.inputLimits?.images
  return {
    supported: model?.input?.includes('image') === true && (limits?.resize?.maxBytes ?? Infinity) >= 4,
    maxCount: Math.min(limits?.maxPerMessage ?? 50, limits?.maxPerRequest ?? 8),
    maxWidth: Math.min(defaultEdge, limits?.resize?.maxWidth ?? Infinity),
    maxHeight: Math.min(defaultEdge, limits?.resize?.maxHeight ?? Infinity),
    maxBase64Bytes: limits?.resize?.maxBytes,
    jpegQuality: limits?.resize?.jpegQuality,
  }
}

/** Decoded delivery bytes and visually oriented dimensions for the selected transport. */
export function resolveImageDeliveryLimits(model: ImageModel | undefined, source: 'tool' | 'user') {
  const policy = userImagePolicy(model)
  const host = model?.baseUrl && URL.canParse(model.baseUrl) ? new URL(model.baseUrl).hostname : ''
  const ark =
    /^(?:ark|volcengine-ark)$/i.test(model?.route ?? '') ||
    /^ark\.[a-z0-9-]+\.(?:volces|volcengineapi)\.com$/i.test(host)
  return {
    minDimension: ark ? 14 : source === 'tool' ? 8 : 2,
    maxWidth: policy.maxWidth,
    maxHeight: policy.maxHeight,
    maxBytes: Math.min(deliveryBytes, Math.floor((policy.maxBase64Bytes ?? Infinity) / 4) * 3),
    jpegQuality: policy.jpegQuality ?? 85,
  }
}

/** Only a trusted ordinary tool selection may opt in. Undeclared axes keep their default. */
export function resolveToolImageDeliveryLimits(model: ImageModel | undefined, highResolution: boolean) {
  const delivery = resolveImageDeliveryLimits(model, 'tool')
  const resize =
    highResolution === true && model?.input?.includes('image') ? model.inputLimits?.images?.resize : undefined
  const axis = (declared: number | undefined, fallback: number) =>
    declared !== undefined && Number.isSafeInteger(declared) ? Math.min(pilotEdge, declared) : fallback
  const maxWidth = axis(resize?.maxWidth, delivery.maxWidth)
  const maxHeight = axis(resize?.maxHeight, delivery.maxHeight)
  const maxPixels = Math.max(maxWidth, maxHeight) > defaultEdge ? pilotEdge ** 2 : defaultEdge ** 2
  return { ...delivery, maxWidth, maxHeight, maxPixels }
}

/** Hard codec bounds shared by Core and the local store. The caller supplies the selected policy. */
export function imageRenditionLimits(policy: {
  minDimension?: number
  maxWidth: number
  maxHeight: number
  maxPixels?: number
  maxBytes: number
  jpegQuality: number
}) {
  const { maxWidth, maxHeight, maxBytes, jpegQuality, minDimension = 1 } = policy
  const maxPixels = policy.maxPixels ?? maxWidth * maxHeight
  if (
    ![maxWidth, maxHeight, maxPixels, maxBytes, jpegQuality, minDimension].every(Number.isSafeInteger) ||
    minDimension < 1 ||
    maxWidth < 1 ||
    maxHeight < 1 ||
    maxWidth > pilotEdge ||
    maxHeight > pilotEdge ||
    maxPixels < 1 ||
    maxPixels > pilotEdge ** 2 ||
    maxBytes < 1 ||
    maxBytes > deliveryBytes ||
    jpegQuality < 1 ||
    jpegQuality > 100
  )
    throw new AttachmentError('ATTACHMENT_DATA')
  if (maxWidth < minDimension || maxHeight < minDimension || maxPixels < minDimension ** 2)
    throw new AttachmentError('ATTACHMENT_PIXELS')
  return {
    ...USER_MESSAGE_IMAGE_LIMITS,
    minDimensionPerImage: minDimension,
    maxBytesPerImage: maxBytes,
    maxPixelsPerImage: Math.min(maxPixels, maxWidth * maxHeight),
  }
}

// Shared pre-decode policy for workspace reads and stored originals. Dimensions in the
// encoded header are raw axes. Both renderers rotate before fitting the delivery rectangle.
export function rasterDecodePlan(
  width: number,
  height: number,
  meta: {
    depth?: string | undefined
    channels?: number | undefined
    orientation?: number | undefined
    isProgressive?: boolean | undefined
  },
) {
  const sample =
    meta.depth === 'uchar' || meta.depth === 'char'
      ? 1
      : meta.depth === 'ushort' || meta.depth === 'short'
        ? 2
        : 0
  if (!sample) return undefined
  const pixels = width * height
  const decodedBytes = pixels * Math.max(4, meta.channels ?? 4) * sample
  const rotated = (meta.orientation ?? 1) >= 5 && (meta.orientation ?? 1) <= 8
  return {
    pixels,
    decodedBytes,
    visualWidth: rotated ? height : width,
    visualHeight: rotated ? width : height,
    fits:
      Number.isSafeInteger(decodedBytes) &&
      pixels <= TOOL_IMAGE_ORIGINAL_LIMITS.maxPixelsPerImage &&
      decodedBytes <= 256 * 1024 ** 2 &&
      (!meta.isProgressive || (pixels <= 16_000_000 && decodedBytes <= 64 * 1024 ** 2)),
  }
}

/** Translate an area cap to a long edge for stores that resize by dimensions only.
 * Rounding the short edge must not put the resulting rectangle back over budget. */
export function imagePixelEdge(width: number, height: number, maxPixels: number) {
  const long = Math.max(width, height)
  const short = Math.min(width, height)
  if (long * short <= maxPixels) return long
  let edge = Math.min(maxPixels, Math.floor(long * Math.sqrt(maxPixels / (long * short))))
  while (edge > 1 && edge * Math.max(1, Math.round((edge * short) / long)) > maxPixels) edge--
  return edge
}

/** Check every provider-visible message. Only opt in verified ordinary tool positions (zero-based
 * message and content indices, including non-image blocks), never all images in a mixed request. */
export function modelImageInputError(
  model: ImageModel | undefined,
  messages: readonly { role?: string; content: readonly ImageBlock[] }[],
  stage: 'original' | 'delivery' = 'delivery',
  highResolutionToolImage?: (messageIndex: number, blockIndex: number) => boolean,
): string | undefined {
  const groups = messages.map((message) =>
    message.content.flatMap((image, blockIndex) => (image.type === 'image' ? [{ image, blockIndex }] : [])),
  )
  const count = groups.reduce((sum, images) => sum + images.length, 0)
  if (!count) return undefined
  if (!model) return 'Image input is unavailable until the model capabilities are loaded.'
  if (!model.input?.includes('image')) return 'The selected model does not support image input.'
  const limits = model.inputLimits?.images
  const perMessage = limits?.maxPerMessage
  if (perMessage !== undefined && groups.some((images) => images.length > perMessage))
    return `The model accepts at most ${perMessage} images per message.`
  if (limits?.maxPerRequest !== undefined && count > limits.maxPerRequest)
    return `The model accepts at most ${limits.maxPerRequest} images per request, including history and tool results.`
  if (stage === 'original') return undefined
  const resize = limits?.resize
  for (const [index, images] of groups.entries()) {
    if (!images.length) continue
    const role = messages[index]?.role
    const tool = role === 'tool_result' || role === 'tool'
    for (const { image, blockIndex } of images) {
      const delivery = tool
        ? resolveToolImageDeliveryLimits(model, highResolutionToolImage?.(index, blockIndex) === true)
        : {
            ...resolveImageDeliveryLimits(model, 'user'),
            maxPixels: USER_MESSAGE_IMAGE_LIMITS.maxPixelsPerImage,
          }
      if (typeof image.data !== 'string' || typeof image.mimeType !== 'string') return 'Invalid image input.'
      if (resize?.maxBytes !== undefined && image.data.length > resize.maxBytes)
        return `An image exceeds the model's ${resize.maxBytes}-byte Base64 limit.`
      try {
        const decoded = decodeSafeImage(
          { data: image.data, mimeType: image.mimeType },
          {
            ...USER_MESSAGE_IMAGE_LIMITS,
            maxBytesPerImage: delivery.maxBytes,
            maxPixelsPerImage: delivery.maxPixels,
            minDimensionPerImage: delivery.minDimension,
          },
        )
        if (decoded.width > delivery.maxWidth || decoded.height > delivery.maxHeight)
          return 'An image exceeds the model image dimensions. Resize it before sending.'
      } catch {
        return 'The image format, size or dimensions could not be validated for this model.'
      }
    }
  }
  return undefined
}
