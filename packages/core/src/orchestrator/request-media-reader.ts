import { types as utilTypes } from 'node:util'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { AttachmentError } from '@agnes/protocol'
import {
  decodeAttachmentData,
  decodeOriginalImage,
  decodeSafeImageBytes,
  NativeRenditionRequired,
  pixelOnlyPng,
  SafeImageError,
  TOOL_IMAGE_ORIGINAL_LIMITS,
} from '@agnes/protocol-validation'
import type { LegacyCandidate } from '../request/legacy-image-surface.js'
import type { ToolImagePolicy } from '../request/tool-image-policy.js'
import { type RequestMediaLimits, recordVerifiedRequestMediaImage } from './request-media.js'
export type RequestMediaSurfaceLimits = Readonly<{
  maxLedgerEvents: number
  maxSurfaceNodes: number
  maxContentBlocks: number
  maxManifestEntries: number
  maxCandidateBytes: number
  maxCandidatePixels: number
}>
export type RequestMediaArtifactRead = Readonly<{
  sessionKey: string
  lane: string
  nodeSeq: number
  sha256: string
  maxBytes?: number
  onRelease?: (release: () => void | Promise<void>) => void
  signal: AbortSignal
}>
/**
 * What a reader returns for an artifact that retention reclaimed on purpose. The image is left out
 * of the request instead of failing it; a plain `undefined` still means the bytes are missing.
 */
export const REQUEST_MEDIA_ARTIFACT_RECLAIMED: unique symbol = Symbol('request media artifact reclaimed')
export const REQUEST_MEDIA_ARTIFACT_TOO_LARGE: unique symbol = Symbol(
  'authorized artifact exceeds read limit',
)
type ReaderResult =
  | Uint8Array
  | typeof REQUEST_MEDIA_ARTIFACT_RECLAIMED
  | typeof REQUEST_MEDIA_ARTIFACT_TOO_LARGE
  | undefined
export type RequestMediaArtifactReader = (
  input: RequestMediaArtifactRead,
) => Promise<ReaderResult> | ReaderResult
export class RequestMediaSurfaceError extends Error {
  constructor(
    readonly code:
      | 'SURFACE_INVALID'
      | 'SURFACE_LIMIT'
      | 'MANIFEST_LIMIT'
      | 'INVALID_ARTIFACT_URI'
      | 'INLINE_IMAGE_UNSUPPORTED'
      | 'DUPLICATE_POSITION'
      | 'ARTIFACT_BYTES_MISSING'
      | 'ARTIFACT_DIGEST_MISMATCH'
      | 'IMAGE_INVALID'
      | 'CANDIDATE_BUDGET'
      | 'RESTORE_SOURCE_DRIFT'
      | 'ARTIFACT_RECLAIMED',
    message: string,
  ) {
    super(message)
    this.name = 'RequestMediaSurfaceError'
  }
}

const mediaDecodeLimits = (media: RequestMediaLimits) => ({
  maxBytesPerImage: media.maxBytesPerImage,
  maxPixelsPerImage: media.maxPixelsPerImage,
  maxAggregateBytes: media.maxSelectedBytes,
  maxAggregatePixels: media.maxSelectedPixels,
})
type Delivered = ReturnType<typeof decodeSafeImageBytes>
export type Rendition = (
  bytes: Uint8Array,
  mimeType: string,
  signal: AbortSignal,
  sourceTool: string,
  onNativeWork: (settled: Promise<void>) => void,
  storage: 'artifact' | 'inline',
) => Promise<Delivered>
export type CandidateBudget = { inspected: number; bytes: number; pixels: number }

export function fail(code: RequestMediaSurfaceError['code'], message: string): never {
  throw new RequestMediaSurfaceError(code, message)
}
function sniffMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' {
  if (bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b))
    return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  fail('IMAGE_INVALID', 'artifact is not a PNG or JPEG')
}

type Reference = Readonly<{
  nodeSeq: number
  sha256: string
  size?: number
  declared: string | undefined
  sourceTool: string
}>
type Authority = Readonly<{ sessionKey: string; lane: string; signal: AbortSignal }>
type Skipped = typeof REQUEST_MEDIA_ARTIFACT_RECLAIMED | typeof REQUEST_MEDIA_ARTIFACT_TOO_LARGE

async function readOriginal(
  ref: Reference | LegacyCandidate,
  reader: RequestMediaArtifactReader,
  authority: Authority,
  extra: Pick<RequestMediaArtifactRead, 'maxBytes' | 'onRelease'>,
): Promise<Uint8Array | Skipped> {
  if ('inline' in ref) {
    authority.signal.throwIfAborted()
    return decodeAttachmentData(ref.inline, extra.maxBytes ?? TOOL_IMAGE_ORIGINAL_LIMITS.maxBytesPerImage)
  }
  try {
    authority.signal.throwIfAborted()
    const value = await reader(
      Object.freeze({ ...authority, nodeSeq: ref.nodeSeq, sha256: ref.sha256, ...extra }),
    )
    authority.signal.throwIfAborted()
    if (
      value === REQUEST_MEDIA_ARTIFACT_RECLAIMED ||
      (extra.maxBytes && value === REQUEST_MEDIA_ARTIFACT_TOO_LARGE)
    )
      return value
    if (
      value instanceof Uint8Array &&
      !utilTypes.isProxy(value) &&
      Object.getPrototypeOf(value) === Uint8Array.prototype &&
      value.buffer instanceof ArrayBuffer &&
      value.length <= (extra.maxBytes ?? Infinity)
    )
      return new Uint8Array(value)
  } catch {
    // Never expose credentials, paths, or provider details from a reader.
  }
  fail('ARTIFACT_BYTES_MISSING', 'Request image could not be read')
}

/** Release the transport permit only after inspection and rendering have both settled. */
export async function readDecoded(
  ref: Reference | LegacyCandidate,
  reader: RequestMediaArtifactReader,
  authority: Authority,
  media: RequestMediaLimits,
  surface: RequestMediaSurfaceLimits,
  used: CandidateBudget,
  render?: Rendition,
  policy?: ToolImagePolicy,
  optional = false,
): Promise<Delivered | Skipped> {
  const bytesLeft = surface.maxCandidateBytes - used.bytes
  const pixelsLeft = surface.maxCandidatePixels - used.pixels
  if (bytesLeft < 1 || pixelsLeft < 1) fail('CANDIDATE_BUDGET', 'candidate inspection budget exhausted')
  const capture = ref.sourceTool === 'computer_use' ? policy?.capture : undefined
  const original = policy && render ? TOOL_IMAGE_ORIGINAL_LIMITS : media
  const maxBytesPerImage = Math.min(
    original.maxBytesPerImage,
    bytesLeft,
    capture?.maxBytesPerImage ?? Infinity,
  )
  const maxPixelsPerImage = Math.min(
    original.maxPixelsPerImage,
    pixelsLeft,
    capture ? capture.maxImageDimension ** 2 : Infinity,
  )
  const limits = {
    maxBytesPerImage,
    maxPixelsPerImage,
    maxAggregateBytes: bytesLeft,
    maxAggregatePixels: pixelsLeft,
  }
  let release: (() => void | Promise<void>) | undefined
  let native: Promise<void> | undefined
  let inspected = false
  used.inspected++
  try {
    const bytes = await readOriginal(
      ref,
      reader,
      authority,
      policy || 'inline' in ref
        ? {
            maxBytes: maxBytesPerImage,
            onRelease: (done) => {
              release = done
            },
          }
        : {},
    )
    if (typeof bytes === 'symbol') return bytes
    if (
      'sha256' in ref &&
      ((ref.size !== undefined && ref.size !== bytes.length) || (policy && sha256Hex(bytes) !== ref.sha256))
    )
      fail('ARTIFACT_DIGEST_MISMATCH', 'Artifact bytes differ from its URI')
    used.bytes += bytes.length
    const mimeType = sniffMime(bytes)
    if ((policy || 'inline' in ref) && ref.declared !== 'legacy' && ref.declared !== mimeType)
      fail('IMAGE_INVALID', 'Image format differs from declared MIME')
    const input = { bytes, mimeType }
    const image =
      policy && render
        ? await decodeOriginalImage(input, limits, authority.signal)
        : decodeSafeImageBytes(input, limits)
    if (!policy && 'sha256' in ref && sha256Hex(image.bytes) !== ref.sha256)
      fail('ARTIFACT_DIGEST_MISMATCH', 'Artifact bytes differ from its URI')
    used.pixels += image.pixels
    inspected = true
    if (
      policy &&
      (Math.min(image.width, image.height) < (media.minDimensionPerImage ?? 8) ||
        (capture && Math.max(image.width, image.height) > capture.maxImageDimension))
    )
      return REQUEST_MEDIA_ARTIFACT_TOO_LARGE
    const delivered = render
      ? await render(
          image.bytes,
          image.mime,
          authority.signal,
          ref.sourceTool,
          (settled) => {
            native = settled
          },
          'inline' in ref ? 'inline' : 'artifact',
        )
      : decodeSafeImageBytes(
          { bytes: await pixelOnlyPng(image, authority.signal), mimeType: image.mime },
          mediaDecodeLimits(media),
        )
    authority.signal.throwIfAborted()
    if (policy && delivered.mime !== image.mime) fail('IMAGE_INVALID', 'Rendition changed image format')
    if ('sha256' in ref) recordVerifiedRequestMediaImage(delivered, sha256Hex(delivered.bytes))
    return delivered
  } catch (error) {
    if (
      optional &&
      !authority.signal.aborted &&
      (error instanceof NativeRenditionRequired ||
        (policy &&
          inspected &&
          error instanceof AttachmentError &&
          (error.code === 'ATTACHMENT_PIXELS' || error.code === 'ATTACHMENT_BYTES')))
    )
      return REQUEST_MEDIA_ARTIFACT_TOO_LARGE
    if (error instanceof SafeImageError) {
      if (error.code === 'BYTE_LIMIT' || error.code === 'PIXEL_LIMIT') {
        if (policy && optional && !inspected && !authority.signal.aborted)
          return REQUEST_MEDIA_ARTIFACT_TOO_LARGE
        fail('CANDIDATE_BUDGET', 'Image exceeds inspection budget')
      }
      fail('IMAGE_INVALID', `Unsafe image (${error.code})`)
    }
    throw error
  } finally {
    // Cancellation and deadlines reject promptly. The transport permit must outlive late native work.
    if (native && release) void native.then(release, release).catch(() => undefined)
    else await release?.()
  }
}
