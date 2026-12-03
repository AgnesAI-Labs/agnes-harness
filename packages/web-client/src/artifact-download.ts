import {
  ARTIFACT_READ_RPC_MAX_BYTES,
  type ArtifactReadResult,
  type ArtifactRef,
  IncrementalSha256,
} from '@agnes/protocol'
import type { HostAgnesClient } from './services.js'

type ArtifactClient = Pick<HostAgnesClient, 'call'>
type DownloadRef = Pick<ArtifactRef, 'sha256' | 'size' | 'mime'>
type Base64Bytes = Uint8ArrayConstructor & {
  fromBase64?(input: string): Uint8Array
}

function snapshotArtifactRef(laneId: string, reference: DownloadRef): DownloadRef {
  const artifact = { sha256: reference.sha256, size: reference.size, mime: reference.mime }
  if (
    !/^[0-9a-f]{64}$/.test(artifact.sha256) ||
    !Number.isSafeInteger(artifact.size) ||
    artifact.size < 0 ||
    artifact.size > 100 * 1024 * 1024 ||
    !laneId ||
    laneId.length > 512 ||
    !artifact.mime
  )
    throw new Error('invalid deliverable reference')
  return artifact
}

/** `fromBase64` returns an exact ArrayBuffer on the measured engines. Copy only a shared or wider view. */
function exactBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  )
    return bytes as Uint8Array<ArrayBuffer>
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength))
  copy.set(bytes)
  return copy
}

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const fromBase64 = (Uint8Array as Base64Bytes).fromBase64
  if (typeof fromBase64 === 'function') return exactBytes(fromBase64.call(Uint8Array, base64))
  const decoded = globalThis.atob(base64)
  const bytes = new Uint8Array(new ArrayBuffer(decoded.length))
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
  return bytes
}

function decodeChunk(base64: string, length: number): Uint8Array<ArrayBuffer> {
  if (typeof base64 !== 'string' || base64.length > Math.ceil(length / 3) * 4)
    throw new Error('deliverable length mismatch')
  const bytes = decodeBase64(base64)
  if (bytes.length !== length) throw new Error('deliverable length mismatch')
  return bytes
}

async function digestHex(bytes: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function verifyDigest(bytes: ArrayBuffer, expected: string): Promise<void> {
  if ((await digestHex(bytes)) !== expected) throw new Error('deliverable digest mismatch')
}

/** Read each authorized range. The next range waits until `consume` accepts this one. */
async function consumeArtifactChunks(
  client: ArtifactClient,
  sessionId: string,
  laneId: string,
  artifact: DownloadRef,
  consume: (chunk: Uint8Array<ArrayBuffer>) => void | Promise<void>,
  signal?: AbortSignal,
) {
  let received = 0
  for (let start = 0; start < artifact.size || start === 0; start += ARTIFACT_READ_RPC_MAX_BYTES) {
    signal?.throwIfAborted()
    const end = Math.min(start + ARTIFACT_READ_RPC_MAX_BYTES, artifact.size)
    const length = end - start
    const range = artifact.size > ARTIFACT_READ_RPC_MAX_BYTES ? `bytes=${start}-${end - 1}` : undefined
    const result = await client.call<ArtifactReadResult>(
      '_agnes/v1/artifact.read',
      {
        sessionId,
        laneId,
        artifact,
        ...(range ? { range } : {}),
      },
      signal ? { signal } : undefined,
    )
    signal?.throwIfAborted()
    if (!result.ok)
      throw Object.assign(new Error(`deliverable unavailable: ${result.code}`), { code: result.code })
    if (
      result.artifact.sha256 !== artifact.sha256 ||
      result.artifact.size !== artifact.size ||
      result.artifact.mime !== artifact.mime ||
      result.contentLength !== length ||
      (range &&
        (result.status !== 206 || result.contentRange !== `bytes ${start}-${end - 1}/${artifact.size}`))
    )
      throw new Error('deliverable identity mismatch')
    const bytes = decodeChunk(result.base64, length)
    await consume(bytes)
    received += bytes.byteLength
    if (!artifact.size) break
  }
  signal?.throwIfAborted()
  if (received !== artifact.size) throw new Error('deliverable length mismatch')
}

/** Download through the existing session/lane-authorized bounded RPC. No raw path or URL input. */
export async function downloadArtifact(
  client: ArtifactClient,
  sessionId: string,
  laneId: string,
  artifact: DownloadRef,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const snapshot = snapshotArtifactRef(laneId, artifact)
  // HTML and unknown types download as bytes; active content never receives a same-origin document.
  const mime = /^(text\/plain|application\/pdf|image\/(png|jpeg|webp)|video\/(mp4|webm))$/.test(snapshot.mime)
    ? snapshot.mime
    : 'application/octet-stream'
  const blob =
    snapshot.size > ARTIFACT_READ_RPC_MAX_BYTES
      ? await blobFromRanges(client, sessionId, laneId, snapshot, mime, signal)
      : await blobFromChunks(client, sessionId, laneId, snapshot, mime, signal)
  signal?.throwIfAborted()
  if (blob.size !== snapshot.size) throw new Error('deliverable length mismatch')
  const url = URL.createObjectURL(blob)
  return { url, release: () => URL.revokeObjectURL(url) }
}

async function blobFromChunks(
  client: ArtifactClient,
  sessionId: string,
  laneId: string,
  artifact: DownloadRef,
  mime: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const parts: Uint8Array<ArrayBuffer>[] = []
  await consumeArtifactChunks(
    client,
    sessionId,
    laneId,
    artifact,
    (chunk) => {
      parts.push(chunk)
    },
    signal,
  )
  const chunk = parts.length === 1 ? parts[0] : undefined
  if (!chunk) throw new Error('deliverable length mismatch')
  await verifyDigest(chunk.buffer, artifact.sha256)
  return new Blob([chunk], { type: mime })
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

/** Each bounded range is hashed into one whole-file digest and pulled into the Blob, then dropped. */
async function blobFromRanges(
  client: ArtifactClient,
  sessionId: string,
  laneId: string,
  artifact: DownloadRef,
  mime: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const stream = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>(
    {},
    { highWaterMark: 0 },
    { highWaterMark: 0 },
  )
  const writer = stream.writable.getWriter()
  const transfer = new AbortController()
  let cause: unknown
  let stopping: Promise<void> | undefined
  // writer.abort waits for an outstanding write, and that write waits for a sink that is not
  // reading, so abort never settles. Cancel the readable while it is still unlocked instead.
  const stop = (error: unknown) => {
    if (cause === undefined) cause = error
    if (!transfer.signal.aborted) transfer.abort(cause)
    stopping ??= (async () => {
      if (!stream.readable.locked) await stream.readable.cancel(cause).catch(() => undefined)
      else if ((writer.desiredSize ?? 0) >= 0) await writer.abort(cause).catch(() => undefined)
    })()
    return stopping
  }
  const onCallerAbort = () => void stop(abortReason(signal))
  signal?.addEventListener('abort', onCallerAbort, { once: true })
  if (signal?.aborted) onCallerAbort()

  const ready = new Response(stream.readable, { headers: { 'content-type': mime } }).blob()
  const consumed = ready.then(
    (blob) => blob,
    (error: unknown) => {
      void stop(error)
      throw error
    },
  )
  void consumed.catch(() => undefined)
  const hash = new IncrementalSha256()
  const writeChunk = async (chunk: Uint8Array<ArrayBuffer>) => {
    if (transfer.signal.aborted) throw cause
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(cause)
      if (transfer.signal.aborted) onAbort()
      else transfer.signal.addEventListener('abort', onAbort, { once: true })
    })
    const written = writer.write(chunk)
    void written.catch(() => undefined)
    try {
      await Promise.race([written, aborted])
    } finally {
      if (onAbort) transfer.signal.removeEventListener('abort', onAbort)
    }
    if (transfer.signal.aborted) throw cause
  }
  const produced = (async () => {
    try {
      await consumeArtifactChunks(
        client,
        sessionId,
        laneId,
        artifact,
        async (chunk) => {
          hash.update(chunk)
          await writeChunk(chunk)
        },
        transfer.signal,
      )
      if (transfer.signal.aborted) throw cause
      if (hash.digest() !== artifact.sha256) throw new Error('deliverable digest mismatch')
      await writer.close()
    } catch (error) {
      await stop(error)
      throw cause
    }
  })()
  void produced.catch(() => undefined)

  try {
    const streamed = await new Promise<Blob>((resolve, reject) => {
      const onAbort = () => {
        transfer.signal.removeEventListener('abort', onAbort)
        reject(cause)
      }
      if (transfer.signal.aborted) onAbort()
      else transfer.signal.addEventListener('abort', onAbort)
      consumed.then(
        (blob) => {
          transfer.signal.removeEventListener('abort', onAbort)
          if (cause === undefined) resolve(blob)
          else reject(cause)
        },
        (error: unknown) => {
          transfer.signal.removeEventListener('abort', onAbort)
          reject(cause ?? error)
        },
      )
    })
    await produced
    if (cause !== undefined) throw cause
    return streamed.type === mime ? streamed : new Blob([streamed], { type: mime })
  } catch (error) {
    await stop(error)
    await produced.catch(() => undefined)
    throw cause ?? error
  } finally {
    signal?.removeEventListener('abort', onCallerAbort)
    try {
      writer.releaseLock()
    } catch {
      // Cancelling the readable releases the writer lock on its own.
    }
  }
}
