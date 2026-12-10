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
  USER_IMAGE_ORIGINAL_LIMITS,
  USER_MESSAGE_IMAGE_LIMITS,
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
    scope: AttachmentScope,
    original: ArtifactRef,
    policy: AttachmentImagePolicy,
    caller: AbortSignal,
  ) => {
    caller.throwIfAborted()
    const minimum = policy.minDimension ?? 1
    codec ??= createRequire(import.meta.url)('sharp') as typeof import('sharp')
    const sharp = codec
    if (
      ![policy.maxWidth, policy.maxHeight, policy.maxBytes, policy.jpegQuality, minimum].every(
        Number.isSafeInteger,
      ) ||
      minimum < 1 ||
      policy.maxWidth < minimum ||
      policy.maxHeight < minimum ||
      policy.maxWidth > 1456 ||
      policy.maxHeight > 1456 ||
      policy.maxBytes < 1 ||
      policy.maxBytes > USER_MESSAGE_IMAGE_LIMITS.maxBytesPerImage ||
      policy.jpegQuality < 1 ||
      policy.jpegQuality > 100
    )
      throw new AttachmentError('ATTACHMENT_DATA')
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
        try {
          if (await cancellable(store.authorize(scope, cached, signal), signal)) {
            const data = await cancellable(bytes.get(cached.artifact), signal)
            signal.throwIfAborted()
            const image = decodeSafeImageBytes(
              { bytes: data, mimeType: cached.artifact.mime },
              USER_MESSAGE_IMAGE_LIMITS,
            )
            if (
              data.length === cached.artifact.size &&
              cached.artifact.mime === original.mime &&
              new IncrementalSha256().update(data).digest() === cached.artifact.sha256 &&
              Math.min(image.width, image.height) >= minimum &&
              data.length <= policy.maxBytes &&
              image.width === cached.width &&
              image.height === cached.height &&
              image.width <= policy.maxWidth &&
              image.height <= policy.maxHeight
            )
              return { id: cached.id, artifact: cached.artifact, width: cached.width, height: cached.height }
          }
        } catch {
          signal.throwIfAborted()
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
          const decoder = sharp(input, {
            limitInputPixels: 64_000_000,
            failOn: 'warning',
            sequentialRead: true,
          })
          const meta = await decoder.metadata()
          if (
            (meta.pages ?? 1) !== 1 ||
            (meta.isProgressive &&
              (image.pixels > 16_000_000 ||
                image.pixels * Math.max(4, meta.channels ?? 4) > 64 * 1024 * 1024)) ||
            !['uchar', 'char', 'ushort', 'short'].includes(meta.depth ?? '') ||
            image.pixels * Math.max(4, meta.channels ?? 4) * (meta.depth?.includes('short') ? 2 : 1) >
              256 * 1024 * 1024
          )
            throw new AttachmentError('ATTACHMENT_PIXELS')
          const rotated = (meta.orientation ?? 1) >= 5 && (meta.orientation ?? 1) <= 8
          const visualWidth = rotated ? image.height : image.width
          const visualHeight = rotated ? image.width : image.height
          const scale = Math.min(1, policy.maxWidth / visualWidth, policy.maxHeight / visualHeight)
          let edge = Math.round(Math.max(visualWidth, visualHeight) * scale)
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
              const checked = decodeSafeImageBytes(
                { bytes: output, mimeType: original.mime },
                USER_IMAGE_ORIGINAL_LIMITS,
              )
              if (
                Math.min(checked.width, checked.height) < minimum ||
                checked.width > policy.maxWidth ||
                checked.height > policy.maxHeight
              )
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
      if (signal.aborted) {
        await store.discard(scope, version.id)
        signal.throwIfAborted()
      }
      const entries = cache.entries()
      const evicted = entries.length >= capacity ? entries[0] : undefined
      if (evicted) cache.delete(evicted.key)
      cache.set(key, { ...version, scope })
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
