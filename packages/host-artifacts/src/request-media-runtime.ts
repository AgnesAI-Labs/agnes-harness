import { createHash } from 'node:crypto'
import { types as utilTypes } from 'node:util'
import { imageTokenBound, isVerifiedInlineToolImage, type KernelOptions } from '@agnes/core'
import {
  decodeAttachmentData,
  deliveryDigest,
  TOOL_IMAGE_ORIGINAL_LIMITS,
  validateRequestMedia,
} from '@agnes/protocol'

type RequestMediaRuntime = NonNullable<KernelOptions['requestMedia']>
type ImageInputTokenFallback = NonNullable<KernelOptions['imageInputTokenFallback']>

export type ProductionRequestMediaConfiguration = Readonly<{
  /** Session/lane-scoped trusted reader. It must resolve ownership before returning bytes. */
  readArtifact: RequestMediaRuntime['readArtifact']
  /** Explicit product limits frozen from production evidence; Host deliberately supplies no defaults. */
  surfaceLimits: RequestMediaRuntime['surfaceLimits']
  /** Explicit product limits frozen from production evidence; Host deliberately supplies no defaults. */
  mediaLimits: RequestMediaRuntime['mediaLimits']
}>

const SURFACE_LIMITS = Object.freeze([
  'maxLedgerEvents',
  'maxSurfaceNodes',
  'maxContentBlocks',
  'maxManifestEntries',
  'maxCandidateBytes',
  'maxCandidatePixels',
] as const)

const MEDIA_LIMITS = Object.freeze([
  'maxManifestEntries',
  'maxSelectedImages',
  'maxSelectedBlocks',
  'maxBytesPerImage',
  'maxDimensionPerImage',
  'maxPixelsPerImage',
  'maxSelectedBytes',
  'maxSelectedPixels',
] as const)

function invalid(): TypeError {
  return new TypeError('production request-media configuration is invalid')
}

function dataDescriptors(value: unknown, keys: readonly string[]): PropertyDescriptorMap {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    utilTypes.isProxy(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw invalid()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (
    Reflect.ownKeys(descriptors).length !== keys.length ||
    keys.some(
      (key) => descriptors[key]?.enumerable !== true || !Object.hasOwn(descriptors[key] ?? {}, 'value'),
    )
  )
    throw invalid()
  return descriptors
}

function limits<K extends string>(value: unknown, keys: readonly K[]): Readonly<Record<K, number>> {
  const descriptors = dataDescriptors(value, keys)
  return Object.freeze(
    Object.fromEntries(
      keys.map((key) => {
        const limit = descriptors[key]?.value as unknown
        if (!Number.isSafeInteger(limit) || (limit as number) < 1) throw invalid()
        return [key, limit as number]
      }),
    ) as Record<K, number>,
  )
}

/**
 * Builds the production Core media port only from an explicit authority and explicit reviewed
 * limits. The exact-shape snapshots prevent accessors/proxies from changing policy after assembly,
 * and the surface intentionally cannot mint auxiliary-vision production admission.
 */
export function composeProductionRequestMedia(
  input: ProductionRequestMediaConfiguration,
): RequestMediaRuntime {
  try {
    const descriptors = dataDescriptors(input, ['readArtifact', 'surfaceLimits', 'mediaLimits'])
    const readArtifact = descriptors.readArtifact?.value as unknown
    if (typeof readArtifact !== 'function' || utilTypes.isProxy(readArtifact)) throw invalid()
    const surfaceLimits = limits(descriptors.surfaceLimits?.value, SURFACE_LIMITS)
    const media = descriptors.mediaLimits?.value
    const mediaLimits = limits(
      media,
      media && !utilTypes.isProxy(media) && Object.hasOwn(media, 'minDimensionPerImage')
        ? [...MEDIA_LIMITS, 'minDimensionPerImage' as const]
        : MEDIA_LIMITS,
    )
    return Object.freeze({
      readArtifact: readArtifact as RequestMediaRuntime['readArtifact'],
      surfaceLimits,
      mediaLimits,
    })
  } catch {
    throw invalid()
  }
}

// A CLI process may host several sessions. Serialize original reads through the end of rendering.
let localReading = false
const waiting = new Set<() => void>()
async function acquireLocalRead(signal: AbortSignal) {
  if (signal.aborted) return false
  if (!localReading) {
    localReading = true
    return true
  }
  if (waiting.size >= 4) return false
  return new Promise<boolean>((resolve) => {
    const cancel = () => {
      waiting.delete(start)
      resolve(false)
    }
    const start = () => {
      signal.removeEventListener('abort', cancel)
      waiting.delete(start)
      resolve(true)
    }
    signal.addEventListener('abort', cancel, { once: true })
    waiting.add(start)
  })
}

function serialLocalReader(reader: RequestMediaRuntime['readArtifact']): RequestMediaRuntime['readArtifact'] {
  return async (request) => {
    if (!(await acquireLocalRead(request.signal))) return undefined
    let released = false
    const release = () => {
      if (released) return
      released = true
      const next = waiting.values().next().value
      if (next) next()
      else localReading = false
    }
    let handedOff = false
    try {
      if (request.signal.aborted) return undefined
      const result = await reader(request)
      if (result instanceof Uint8Array && request.onRelease) {
        request.onRelease(release)
        handedOff = true
      }
      return result
    } finally {
      if (!handedOff) release()
    }
  }
}

const MAX_TOOL_IMAGE_BYTES = 4 * 1024 ** 2

type Capture = NonNullable<RequestMediaRuntime['toolImages']>['capture']

/** One product budget for all optional tool pixels, with a narrower screenshot subquota. */
export function createToolMediaRuntime(
  computerUse: { capture: Capture; retention: { maxRecentPerSession: number } },
  readArtifact: RequestMediaRuntime['readArtifact'],
  host: 'worker' | 'cli',
  highResolution = false,
): RequestMediaRuntime {
  if ((host !== 'worker' && host !== 'cli') || typeof highResolution !== 'boolean') throw invalid()
  const capture = computerUse.capture
  const screenshot = limits(
    {
      maxImageDimension: capture.maxImageDimension,
      maxBytesPerImage: capture.maxBytesPerImage,
      maxImagesPerModelRequest: capture.maxImagesPerModelRequest,
    },
    ['maxImageDimension', 'maxBytesPerImage', 'maxImagesPerModelRequest'] as const,
  )
  const maxDimensionPerImage = highResolution ? 2048 : 1456
  // Files read in one step may use all eight places; other tools keep the budget of four.
  const maxSelectedImages = 8
  const nonRead = Object.freeze({ maxImages: 4, maxPixels: 4 * 1456 ** 2 })
  const maxManifestEntries = 100
  const runtime = composeProductionRequestMedia({
    readArtifact,
    surfaceLimits: {
      maxLedgerEvents: 10_000,
      maxSurfaceNodes: 2_048,
      maxContentBlocks: 4_096,
      maxManifestEntries,
      maxCandidateBytes: TOOL_IMAGE_ORIGINAL_LIMITS.maxAggregateBytes,
      maxCandidatePixels: TOOL_IMAGE_ORIGINAL_LIMITS.maxAggregatePixels,
    },
    mediaLimits: {
      maxManifestEntries,
      maxSelectedImages,
      maxSelectedBlocks: maxSelectedImages * 2,
      maxBytesPerImage: MAX_TOOL_IMAGE_BYTES,
      maxDimensionPerImage,
      maxPixelsPerImage: maxDimensionPerImage ** 2,
      maxSelectedBytes: 4 * MAX_TOOL_IMAGE_BYTES,
      maxSelectedPixels: maxSelectedImages * 1456 ** 2,
    },
  })
  return Object.freeze({
    ...runtime,
    ...(host === 'cli' ? { readArtifact: serialLocalReader(runtime.readArtifact) } : {}),
    toolImages: Object.freeze({
      host,
      highResolution,
      capture: screenshot,
      maxInspections: 8,
      nonRead,
    }),
  })
}

function decodedImage(data: string): Uint8Array | undefined {
  if (!data) return undefined
  try {
    return decodeAttachmentData(data, MAX_TOOL_IMAGE_BYTES)
  } catch {
    return undefined
  }
}

/**
 * Supplies Core's fail-closed image-budget fallback from the trusted Host boundary. The complete
 * serialized wire is used as a deliberately coarse upper bound: one token per JSON code unit for text
 * and tools, and `imageTokenBound` for each image in place of its data. Persisted tool images are accepted only
 * when their actual bytes and MIME types match the selected media manifest exactly.
 */
export function createProductionImageInputTokenFallback(): ImageInputTokenFallback {
  return async ({ wire, media, imageCount, signal }) => {
    if (signal.aborted) return null
    const images: Array<{ data: string; mimeType: string; persisted: boolean }> = []
    for (const message of wire.messages)
      for (const block of message.content)
        if (block.type === 'image')
          images.push({
            data: block.data,
            mimeType: block.mimeType,
            persisted:
              message.role === 'tool_result' && !isVerifiedInlineToolImage(wire, images.length, block),
          })
    if (images.length !== imageCount || !Number.isSafeInteger(imageCount) || imageCount < 1) return null

    const persisted = new Map<string, number>()
    for (const image of images) {
      if (!image.persisted) continue
      const bytes = decodedImage(image.data)
      if (!bytes) return null
      const key = `${createHash('sha256').update(bytes).digest('hex')}\0${image.mimeType}`
      persisted.set(key, (persisted.get(key) ?? 0) + 1)
    }

    if (media) {
      const checked = validateRequestMedia(media)
      if (!checked.ok) return null
      if (checked.value.media.route !== 'native-image') {
        if (persisted.size > 0) return null
      } else {
        for (const entry of checked.value.selected) {
          const key = `${deliveryDigest(entry)}\0${entry.mime}`
          const remaining = persisted.get(key) ?? 0
          if (remaining < 1) return null
          if (remaining === 1) persisted.delete(key)
          else persisted.set(key, remaining - 1)
        }
        if (persisted.size > 0) return null
      }
    } else if (persisted.size > 0) {
      return null
    }

    let serialized: string | undefined
    try {
      serialized = JSON.stringify(wire)
    } catch {
      return null
    }
    if (signal.aborted || typeof serialized !== 'string' || !Number.isSafeInteger(serialized.length))
      return null
    let tokens = serialized.length
    for (const { data } of images) tokens += imageTokenBound(wire.model, data) - data.length
    return { tokens, imageCount }
  }
}
