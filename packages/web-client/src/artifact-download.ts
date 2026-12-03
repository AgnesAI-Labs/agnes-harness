import { ARTIFACT_READ_RPC_MAX_BYTES, type ArtifactReadResult, type ArtifactRef } from '@agnes/protocol'
import { DownloadSha256 } from './artifact-sha256.js'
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

/** Each bounded range is hashed and pulled into the Blob, then dropped. */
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
  const ready = new Response(stream.readable, { headers: { 'content-type': mime } }).blob()
  void ready.catch(() => undefined)
  const hash = new DownloadSha256()
  try {
    await consumeArtifactChunks(
      client,
      sessionId,
      laneId,
      artifact,
      async (chunk) => {
        hash.update(chunk)
        await writer.write(chunk)
      },
      signal,
    )
    if (hash.digest() !== artifact.sha256) throw new Error('deliverable digest mismatch')
    await writer.close()
    const streamed = await ready
    return streamed.type === mime ? streamed : new Blob([streamed], { type: mime })
  } catch (error) {
    await writer.abort(error).catch(() => undefined)
    throw error
  }
}
