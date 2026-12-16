import { decodeSafeImage, USER_MESSAGE_IMAGE_LIMITS } from './safe-image.js'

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

/** Product limits remain independent of the provider's optional catalogue limits. */
export function userImagePolicy(model: ImageModel | undefined) {
  const limits = model?.inputLimits?.images
  return {
    supported: model?.input?.includes('image') === true && (limits?.resize?.maxBytes ?? Infinity) >= 4,
    maxCount: Math.min(limits?.maxPerMessage ?? 50, limits?.maxPerRequest ?? 8),
    maxWidth: Math.min(1456, limits?.resize?.maxWidth ?? Infinity),
    maxHeight: Math.min(1456, limits?.resize?.maxHeight ?? Infinity),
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
    maxBytes: Math.min(4 * 1024 * 1024, Math.floor((policy.maxBase64Bytes ?? Infinity) / 4) * 3),
    jpegQuality: policy.jpegQuality ?? 85,
  }
}

/**
 * Images that passed the delivery check, by their Base64 text, with the limits they passed under.
 * A request repeats the images of the one before it, and decoding one costs far more than finding
 * its text here. Only a pass is kept, and only the same text under the same limits finds it, so an
 * image not seen before is always decoded. The least recently checked leave first, within a bound
 * on the text held.
 */
const PASSED_IMAGE_CHARS = 64 * 1024 * 1024
const passedImages = new Map<string, string>()
let passedImageChars = 0

function rememberPassedImage(data: string, limits: string): void {
  if (passedImages.delete(data)) passedImageChars -= data.length
  passedImages.set(data, limits)
  passedImageChars += data.length
  for (const oldest of passedImages.keys()) {
    if (passedImageChars <= PASSED_IMAGE_CHARS) break
    passedImages.delete(oldest)
    passedImageChars -= oldest.length
  }
}

/** Check every provider-visible message, including historical and tool-result images. No mutation. */
export function modelImageInputError(
  model: ImageModel | undefined,
  messages: readonly { role?: string; content: readonly ImageBlock[] }[],
  stage: 'original' | 'delivery' = 'delivery',
): string | undefined {
  const groups = messages.map((message) => message.content.filter((block) => block.type === 'image'))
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
    const delivery = resolveImageDeliveryLimits(
      model,
      role === 'tool_result' || role === 'tool' ? 'tool' : 'user',
    )
    for (const image of images) {
      if (typeof image.data !== 'string' || typeof image.mimeType !== 'string') return 'Invalid image input.'
      if (resize?.maxBytes !== undefined && image.data.length > resize.maxBytes)
        return `An image exceeds the model's ${resize.maxBytes}-byte Base64 limit.`
      const limits = `${image.mimeType} ${delivery.maxBytes} ${delivery.minDimension} ${delivery.maxWidth} ${delivery.maxHeight}`
      if (passedImages.get(image.data) === limits) {
        rememberPassedImage(image.data, limits)
        continue
      }
      try {
        const decoded = decodeSafeImage(
          { data: image.data, mimeType: image.mimeType },
          {
            ...USER_MESSAGE_IMAGE_LIMITS,
            maxBytesPerImage: delivery.maxBytes,
            minDimensionPerImage: delivery.minDimension,
          },
        )
        if (decoded.width > delivery.maxWidth || decoded.height > delivery.maxHeight)
          return 'An image exceeds the model image dimensions. Resize it before sending.'
        rememberPassedImage(image.data, limits)
      } catch {
        return 'The image format, size or dimensions could not be validated for this model.'
      }
    }
  }
  return undefined
}
