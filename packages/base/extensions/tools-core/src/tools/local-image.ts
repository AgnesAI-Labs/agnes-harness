import { createRequire } from 'node:module'
import type { ToolContext, ToolResult } from '@agnes/extension-api'

import { rasterDecodePlan, TOOL_IMAGE_ORIGINAL_LIMITS } from '@agnes/protocol-validation'

type Codec = typeof import('sharp')
let loaded: Codec | undefined
export const MAX_IMAGE_FILE_BYTES = TOOL_IMAGE_ORIGINAL_LIMITS.maxBytesPerImage
export const MAX_IMAGE_INPUT_PIXELS = TOOL_IMAGE_ORIGINAL_LIMITS.maxPixelsPerImage
export const MAX_CONCURRENT_DECODES = 2
export const IMAGE_PREPARE_TIMEOUT_MS = 30_000
const fail = (text: string, code = 'FS_IMAGE_INVALID'): ToolResult => ({
  content: [{ type: 'text', text }],
  isError: true,
  details: { code },
})

function codec(): Codec | undefined {
  if (loaded) return loaded
  try {
    const value: Codec = createRequire(import.meta.url)('sharp')
    value.cache(false)
    loaded = value
    return value
  } catch {
    return undefined
  }
}

export function localImageMime(bytes: Uint8Array) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  const header = String.fromCharCode(...bytes.subarray(0, 12))
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif'
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp'
  return undefined
}

function animatedPng(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let offset = 8; offset + 8 <= bytes.length; ) {
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    if (type === 'acTL') return true
    if (type === 'IDAT' || type === 'IEND') return false
    offset += view.getUint32(offset) + 12
  }
  return false
}

let active = 0
const queue: (() => void)[] = []
class Deadline extends Error {}
const check = (signal: AbortSignal, deadline: number) => {
  signal.throwIfAborted()
  if (performance.now() >= deadline) throw new Deadline()
}

async function slot(signal: AbortSignal, deadline: number): Promise<void> {
  check(signal, deadline)
  if (queue.length >= 4) throw new Error('Image decoder is busy')
  if (active < MAX_CONCURRENT_DECODES) {
    active++
    return
  }
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    const ready = () => {
      cleanup()
      resolve()
    }
    const leave = (reason: unknown) => {
      const index = queue.indexOf(ready)
      if (index < 0) return
      queue.splice(index, 1)
      cleanup()
      reject(reason)
    }
    const abort = () => leave(signal.reason)
    const timer = setTimeout(() => leave(new Deadline()), Math.max(0, deadline - performance.now()))
    queue.push(ready)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}
function release() {
  const next = queue.shift()
  if (next) next()
  else active--
}

/** Cancellation ends the caller's wait, but the slot stays occupied until native work stops. */
function bounded<T>(work: Promise<T>, signal: AbortSignal, deadline: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    const timer = setTimeout(() => reject(new Deadline()), Math.max(0, deadline - performance.now()))
    signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    })
    if (signal.aborted) abort()
  })
}

/** Only bytes from the workspace port reach the codec; there is no path-based second open. */
export async function readLocalImage(
  bytes: Uint8Array,
  name: string,
  ctx: ToolContext,
  maxEdge?: number,
): Promise<ToolResult> {
  const policy = await ctx.session.imageInputPolicy?.()
  if (!policy?.supported || !ctx.session.imageInput)
    return {
      content: [
        {
          type: 'text',
          text: 'The selected model does not support image input. Image pixels were not inspected; select a vision-capable model to read them.',
        },
      ],
    }
  if (bytes.length > MAX_IMAGE_FILE_BYTES)
    return fail(
      `Workspace image is ${bytes.length} bytes (limit ${MAX_IMAGE_FILE_BYTES}); resize/compress it before reading.`,
      'FS_IMAGE_SIZE_LIMIT',
    )
  const mimeType = localImageMime(bytes)
  if (!mimeType)
    return fail(
      'Only single-frame PNG, JPEG, WebP and GIF images are supported; convert a copy to single-frame PNG/JPEG.',
      'FS_IMAGE_FORMAT',
    )
  if (mimeType === 'image/png' && animatedPng(bytes))
    return fail('Animated images are unsupported; export one frame as PNG/JPEG.', 'FS_IMAGE_FORMAT')
  const sharp = codec()
  if (!sharp)
    return fail(
      'The image codec is unavailable; ask the user to install/repair the image codec or use another available image tool.',
      'FS_IMAGE_CODEC_UNAVAILABLE',
    )
  const deadline = performance.now() + IMAGE_PREPARE_TIMEOUT_MS
  try {
    await slot(ctx.signal, deadline)
    const prepare = async (): Promise<ToolResult> => {
      check(ctx.signal, deadline)
      const decoder = sharp(bytes, {
        limitInputPixels: MAX_IMAGE_INPUT_PIXELS,
        failOn: 'warning',
        sequentialRead: true,
      })
      const metadata = await decoder.metadata()
      check(ctx.signal, deadline)
      const width = metadata.width ?? 0,
        height = metadata.height ?? 0
      if ((metadata.pages ?? 1) !== 1)
        return fail('Animated images are unsupported; export one frame as PNG/JPEG.', 'FS_IMAGE_FORMAT')
      if (metadata.format !== mimeType.slice('image/'.length) || width < 1 || height < 1)
        return fail('The image is invalid; export a valid single-frame PNG/JPEG and retry.')
      const plan = rasterDecodePlan(width, height, metadata)
      if (!plan)
        return fail('The image sample depth is unsupported; export an 8-bit PNG/JPEG.', 'FS_IMAGE_FORMAT')
      const { pixels, decodedBytes, visualWidth, visualHeight } = plan
      if (!plan.fits)
        return fail(
          `The image is ${width}x${height} (${pixels} pixels, estimated ${decodedBytes} decoded bytes); exceeds safe decoder limits. Resize/export a smaller non-progressive PNG/JPEG.`,
          'FS_IMAGE_DECODE_LIMIT',
        )
      const edge = maxEdge ?? Math.min(2048, Math.max(policy.maxWidth, policy.maxHeight))
      if (maxEdge !== undefined && (!Number.isSafeInteger(edge) || edge < 8 || edge > 1456))
        return fail(`max_edge=${edge} is invalid; use an integer between 8 and 1456.`, 'FS_IMAGE_EDGE')
      const scale = Math.min(
        1,
        Math.min(edge, policy.maxWidth) / visualWidth,
        Math.min(edge, policy.maxHeight) / visualHeight,
        Math.sqrt(policy.maxPixels / pixels),
      )
      let targetWidth = Math.floor(visualWidth * scale),
        targetHeight = Math.floor(visualHeight * scale)
      for (let attempt = 0; attempt < 8 && targetWidth >= 8 && targetHeight >= 8; attempt++) {
        check(ctx.signal, deadline)
        const resized = decoder
          .clone()
          .rotate()
          .resize({ width: targetWidth, height: targetHeight, fit: 'inside', withoutEnlargement: true })
          .timeout({ seconds: Math.max(1, Math.ceil((deadline - performance.now()) / 1000)) })
        // Normalize GIF and WebP to PNG to preserve transparency and the existing wire formats.
        const jpeg = mimeType === 'image/jpeg'
        const output = await (jpeg ? resized.jpeg({ quality: 85 }) : resized.png()).toBuffer()
        check(ctx.signal, deadline)
        if (output.length <= policy.maxBytes)
          return ctx.session.imageInput!({ bytes: output, mimeType: jpeg ? 'image/jpeg' : 'image/png', name })
        targetWidth = Math.floor(targetWidth * 0.7)
        targetHeight = Math.floor(targetHeight * 0.7)
      }
      return fail(
        'The image cannot fit the active model image limits; use a smaller crop or select a model with larger image limits.',
        'FS_IMAGE_MODEL_LIMIT',
      )
    }
    const work = prepare()
    work.then(release, release)
    return await bounded(work, ctx.signal, deadline)
  } catch (error) {
    ctx.signal.throwIfAborted()
    return fail(
      error instanceof Deadline
        ? 'Image preparation exceeded its total time limit; resize the source image before retrying.'
        : 'The image is invalid, the decoder is busy, or decoder limits were exceeded; wait for active reads or export a smaller valid PNG/JPEG.',
    )
  }
}
