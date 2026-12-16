import { createRequire } from 'node:module'
import type {
  AttachmentImagePolicy,
  AttachmentImageVersion,
  AttachmentScope,
  AttachmentStore,
  PersistenceMetadataNamespace,
} from '@agnes/extension-api'
import type { ArtifactsSeam } from '@agnes/extension-api/seams'
import { type ArtifactRef, AttachmentError, IncrementalSha256 } from '@agnes/protocol'
import {
  decodeOriginalImage,
  decodeSafeImageBytes,
  imagePixelEdge,
  imageRenditionLimits,
  NativeRenditionRequired,
  SafeImageError,
  USER_IMAGE_ORIGINAL_LIMITS,
} from '@agnes/protocol-validation'

function cancellable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () =>
      reject(
        new AttachmentError(
          signal.reason?.name === 'TimeoutError' ? 'ATTACHMENT_TIMEOUT' : 'ATTACHMENT_CANCELLED',
        ),
      )
    signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}
let codec: typeof import('sharp') | undefined
let running = 0
const waiters: (() => void)[] = []
async function acquire(signal: AbortSignal) {
  signal.throwIfAborted()
  if (running < 2) {
    running++
    return
  }
  if (waiters.length >= 4) throw new AttachmentError('ATTACHMENT_QUOTA')
  await new Promise<void>((resolve, reject) => {
    const ready = () => {
      signal.removeEventListener('abort', abort)
      resolve()
    }
    const abort = () => {
      const at = waiters.indexOf(ready)
      if (at >= 0) {
        waiters.splice(at, 1)
        reject(signal.reason)
      }
    }
    waiters.push(ready)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}
function release() {
  const next = waiters.shift()
  if (next) next()
  else running--
}

/** Cache keys include codec policy version, original identity, scope and every output constraint.
 * Cached receipts are GC roots, never authority to the original. Damaged cache entries regenerate.
 */
export function imageVersions(
  store: AttachmentStore,
  bytes: Pick<ArtifactsSeam, 'get'>,
  cache: PersistenceMetadataNamespace,
  capacity = 128,
): NonNullable<AttachmentStore['imageVersion']> {
  type Shared = { result: Promise<AttachmentImageVersion>; stop: AbortController; callers: number }
  const inflight = new Map<string, Shared>()
  const join = async (key: string, entry: Shared, caller: AbortSignal) => {
    entry.callers++
    try {
      return await cancellable(entry.result, caller)
    } finally {
      if (--entry.callers === 0 && inflight.get(key) === entry) {
        inflight.delete(key)
        entry.stop.abort()
      }
    }
  }
  return async (
    requestedScope: AttachmentScope,
    ref: ArtifactRef,
    requested: AttachmentImagePolicy & { maxPixels?: number },
    caller: AbortSignal,
  ) => {
    caller.throwIfAborted()
    // Bind the queued read and receipt to the identity used for the cache key.
    const scope = { sessionKey: requestedScope.sessionKey, lane: requestedScope.lane }
    const { sha256, size, mime } = Object.getOwnPropertyDescriptors(ref)
    if (
      typeof sha256?.value !== 'string' ||
      typeof size?.value !== 'number' ||
      (mime?.value !== 'image/png' && mime?.value !== 'image/jpeg')
    )
      throw new AttachmentError('ATTACHMENT_DATA')
    const original = { sha256: sha256.value, size: size.value, mime: mime.value }
    const policy = { ...requested }
    const limits = imageRenditionLimits(policy)
    const minimum = limits.minDimensionPerImage
    const areaLimited = limits.maxPixelsPerImage < policy.maxWidth * policy.maxHeight
    if (original.size > USER_IMAGE_ORIGINAL_LIMITS.maxBytesPerImage)
      throw new AttachmentError('ATTACHMENT_BYTES')
    try {
      codec ??= createRequire(import.meta.url)('sharp') as typeof import('sharp')
    } catch {
      throw new NativeRenditionRequired()
    }
    const sharp = codec
    const key = new IncrementalSha256()
      .update(
        new TextEncoder().encode(
          JSON.stringify([
            'image-v5',
            sharp.versions,
            minimum,
            scope.sessionKey,
            scope.lane,
            original.sha256,
            original.size,
            original.mime,
            policy.maxWidth,
            policy.maxHeight,
            policy.maxBytes,
            policy.jpegQuality,
            // Keep existing keys for dimension-only policies.
            ...(areaLimited ? [limits.maxPixelsPerImage] : []),
          ]),
        ),
      )
      .digest()
    const inProgress = inflight.get(key)
    if (inProgress) return join(key, inProgress, caller)
    const stop = new AbortController()
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)])
    const produce = async () => {
      const cached = cache.get(key) as AttachmentImageVersion | undefined
      if (cached) {
        if (
          cached.artifact?.size <= policy.maxBytes &&
          cached.artifact.mime === original.mime &&
          (await cancellable(store.authorize(scope, cached, signal), signal))
        ) {
          try {
            const data = await cancellable(bytes.get(cached.artifact), signal)
            signal.throwIfAborted()
            const image = decodeSafeImageBytes({ bytes: data, mimeType: cached.artifact.mime }, limits)
            if (
              data.length === cached.artifact.size &&
              new IncrementalSha256().update(data).digest() === cached.artifact.sha256 &&
              image.width === cached.width &&
              image.height === cached.height &&
              image.width <= policy.maxWidth &&
              image.height <= policy.maxHeight
            )
              return { id: cached.id, artifact: cached.artifact, width: cached.width, height: cached.height }
          } catch (error) {
            signal.throwIfAborted()
            // Only damaged or expired derived content is replaceable. Authority and I/O errors propagate.
            if (
              !(error instanceof SafeImageError) &&
              !(
                error instanceof AttachmentError &&
                (error.code === 'ATTACHMENT_MISSING' || error.code === 'ATTACHMENT_HASH_MISMATCH')
              )
            )
              throw error
          }
        }
        cache.delete(key)
        await cancellable(store.discard(scope, cached.id), signal)
      }
      await acquire(signal)
      const work = (async () => {
        try {
          signal.throwIfAborted()
          const input = await bytes.get(original)
          const image = await decodeOriginalImage(
            { bytes: input, mimeType: original.mime },
            USER_IMAGE_ORIGINAL_LIMITS,
            signal,
          )
          sharp.cache(false)
          const decoder = sharp(image.bytes, {
            limitInputPixels: USER_IMAGE_ORIGINAL_LIMITS.maxPixelsPerImage,
            failOn: 'warning',
            sequentialRead: true,
          })
          const meta = await decoder.metadata()
          signal.throwIfAborted()
          if (
            meta.format !== (image.mime === 'image/png' ? 'png' : 'jpeg') ||
            meta.width !== image.width ||
            meta.height !== image.height
          )
            throw new AttachmentError('ATTACHMENT_DATA')
          const sampleBytes =
            meta.depth === 'uchar' || meta.depth === 'char'
              ? 1
              : meta.depth === 'ushort' || meta.depth === 'short'
                ? 2
                : 0
          const decodedBytes = image.pixels * Math.max(4, meta.channels ?? 4) * sampleBytes
          if (
            (meta.pages ?? 1) !== 1 ||
            !sampleBytes ||
            decodedBytes > 256 * 1024 * 1024 ||
            (meta.isProgressive && (image.pixels > 16_000_000 || decodedBytes > 64 * 1024 * 1024))
          )
            throw new AttachmentError('ATTACHMENT_PIXELS')
          const rotated = (meta.orientation ?? 1) >= 5 && (meta.orientation ?? 1) <= 8
          const visualWidth = rotated ? image.height : image.width
          const visualHeight = rotated ? image.width : image.height
          const scale = Math.min(1, policy.maxWidth / visualWidth, policy.maxHeight / visualHeight)
          let edge = Math.round(Math.max(visualWidth, visualHeight) * scale)
          if (areaLimited)
            edge = Math.min(edge, imagePixelEdge(visualWidth, visualHeight, limits.maxPixelsPerImage))
          const minEdge =
            minimum === 1
              ? 1
              : Math.ceil(
                  ((minimum - 0.5) * Math.max(visualWidth, visualHeight)) /
                    Math.min(visualWidth, visualHeight),
                )
          if (Math.min(visualWidth, visualHeight) < minimum || edge < minEdge)
            throw new AttachmentError('ATTACHMENT_PIXELS')
          while (edge >= minEdge) {
            signal.throwIfAborted()
            const dimensions = visualWidth >= visualHeight ? { width: edge } : { height: edge }
            const resized = decoder
              .clone()
              .rotate()
              .toColourspace('srgb')
              .resize({ ...dimensions, fit: 'inside', withoutEnlargement: true })
              .timeout({ seconds: 30 })
            let output: Buffer
            if (original.mime === 'image/png' && meta.hasAlpha) {
              const { data, info } = await resized
                .ensureAlpha()
                .raw({ depth: 'uchar' })
                .toBuffer({ resolveWithObject: true })
              signal.throwIfAborted()
              for (let i = 0; i < data.length; i += 4) {
                if (data[i + 3] === 0) data.fill(0, i, i + 3)
              }
              // Sharp has already unpremultiplied raw output after resizing.
              const { width, height, channels } = info
              output = await sharp(data, { raw: { width, height, channels } }).png().toBuffer()
            } else {
              output = await (original.mime === 'image/png'
                ? resized.png()
                : resized.jpeg({ quality: policy.jpegQuality })
              ).toBuffer()
            }
            signal.throwIfAborted()
            if (output.length <= policy.maxBytes) {
              const checked = decodeSafeImageBytes({ bytes: output, mimeType: original.mime }, limits)
              if (checked.width > policy.maxWidth || checked.height > policy.maxHeight)
                throw new AttachmentError('ATTACHMENT_PIXELS')
              const receipt = await store.store(scope, output, original.mime, signal)
              return { ...receipt, width: checked.width, height: checked.height }
            }
            if (edge === minEdge) break
            edge = Math.max(
              minEdge,
              Math.floor(edge * Math.min(0.9, Math.sqrt(policy.maxBytes / output.length))),
            )
          }
          throw new AttachmentError('ATTACHMENT_BYTES')
        } finally {
          release()
        }
      })()
      // The shared slot is released by the native work. Discard publication if its final caller left.
      const version = await cancellable(work, signal).catch((error: unknown) => {
        if (signal.aborted) void work.then((v) => store.discard(scope, v.id)).catch(() => {})
        throw error
      })
      let evicted: { key: string; value: unknown } | undefined
      try {
        signal.throwIfAborted()
        evicted = cache.transaction(() => {
          const entries = cache.entries()
          const old = entries.length >= capacity ? entries[0] : undefined
          if (old) cache.delete(old.key)
          cache.set(key, { ...version, scope })
          return old
        })
      } catch (error) {
        await store.discard(scope, version.id)
        throw error
      }
      if (evicted) {
        const old = evicted.value as AttachmentImageVersion & { scope?: AttachmentScope }
        if (old.scope) await store.discard(old.scope, old.id)
      }
      return version
    }
    const entry: Shared = {
      stop,
      callers: 0,
      result: produce().finally(() => {
        if (inflight.get(key) === entry) inflight.delete(key)
      }),
    }
    inflight.set(key, entry)
    return join(key, entry, caller)
  }
}
