import {
  ARTIFACT_READ_RPC_MAX_BYTES,
  type ArtifactReadResult,
  type ArtifactRef,
  IncrementalSha256,
} from '@agnes/protocol'
import type { HostAgnesClient } from './services.js'

type ArtifactClient = Pick<HostAgnesClient, 'call'>
type DownloadRef = Pick<ArtifactRef, 'sha256' | 'size' | 'mime'>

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

function decodeChunk(base64: string, length: number): Uint8Array<ArrayBuffer> {
  if (typeof base64 !== 'string' || base64.length > Math.ceil(length / 3) * 4)
    throw new Error('deliverable length mismatch')
  const decoded = globalThis.atob(base64)
  if (decoded.length !== length) throw new Error('deliverable length mismatch')
  const bytes = new Uint8Array(new ArrayBuffer(decoded.length))
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
  return bytes
}

/** Hash each authorized range as it arrives. The hasher keeps one 64-byte block, not the file. */
async function consumeArtifactChunks(
  client: ArtifactClient,
  sessionId: string,
  laneId: string,
  artifact: DownloadRef,
  consume: (chunk: Uint8Array<ArrayBuffer>) => void | Promise<void>,
  signal?: AbortSignal,
) {
  const digest = new IncrementalSha256()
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
    digest.update(bytes)
    await consume(bytes)
    received += bytes.byteLength
    if (!artifact.size) break
  }
  signal?.throwIfAborted()
  if (received !== artifact.size || digest.digest() !== artifact.sha256)
    throw new Error(
      received !== artifact.size ? 'deliverable length mismatch' : 'deliverable digest mismatch',
    )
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
      ? await streamArtifactBlob(client, sessionId, laneId, snapshot, mime, signal)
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
  return new Blob(parts, { type: mime })
}

/** A multi-range file is hashed per range. The next range waits until this range is accepted. */
async function streamArtifactBlob(
  client: ArtifactClient,
  sessionId: string,
  laneId: string,
  artifact: DownloadRef,
  mime: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const lifetime = new AbortController()
  const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  const { readable, writable } = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>(
    undefined,
    undefined,
    { highWaterMark: 0 },
  )
  const writer = writable.getWriter()
  const blob = new Response(readable, { headers: { 'Content-Type': mime } })
    .blob()
    .catch((error: unknown) => {
      lifetime.abort(error)
      throw error
    })
  const abort = () => {
    void writer.abort(active.reason).catch(() => undefined)
  }
  active.addEventListener('abort', abort, { once: true })
  const transfer = consumeArtifactChunks(
    client,
    sessionId,
    laneId,
    artifact,
    (chunk) => writer.write(chunk),
    active,
  )
    .then(() => writer.close())
    .catch(async (error: unknown) => {
      await writer.abort(error).catch(() => undefined)
      throw error
    })
  try {
    const [written, result] = await Promise.allSettled([transfer, blob])
    if (written.status === 'rejected') throw written.reason
    if (result.status === 'rejected') throw result.reason
    return result.value
  } finally {
    active.removeEventListener('abort', abort)
    writer.releaseLock()
  }
}
