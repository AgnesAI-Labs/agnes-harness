import { createHash } from 'node:crypto'
import {
  effectiveMaxAttachmentBytes,
  type ReadChannelArtifact,
  sanitizeAttachmentName,
} from '@agnes/channels'
import {
  ARTIFACT_READ_RPC_MAX_BYTES,
  type ArtifactReadResult,
  type ArtifactRef,
  type SessionViewResult,
  type UINode,
} from '@agnes/protocol'

const SHA256_RE = /^[0-9a-f]{64}$/u
const MAX_SESSION_ID_LENGTH = 512

export type ChannelArtifactRpcClient = {
  call<T>(method: string, params: unknown, options?: { signal?: AbortSignal }): Promise<T>
}

function validSessionId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SESSION_ID_LENGTH) return false
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return false
  }
  return true
}

function findSessionArtifact(
  nodes: readonly UINode[],
  sha256: string,
): { name: string; artifact: ArtifactRef } | null {
  for (const node of nodes) {
    if (node.kind === 'artifact' && node.ref.sha256 === sha256) {
      return { name: node.name, artifact: node.ref }
    }
    if (node.kind === 'user') {
      for (const block of node.content) {
        if (block.type === 'resource_link' && block.attachment?.artifact.sha256 === sha256) {
          return {
            name: block.name ?? 'attachment',
            artifact: block.attachment.artifact,
          }
        }
      }
    }
  }
  return null
}

async function readBoundedArtifactChunks(
  client: ChannelArtifactRpcClient,
  sessionId: string,
  artifact: ArtifactRef,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array | null> {
  if (
    !SHA256_RE.test(artifact.sha256) ||
    !Number.isSafeInteger(artifact.size) ||
    artifact.size < 0 ||
    artifact.size > maxBytes ||
    typeof artifact.mime !== 'string' ||
    artifact.mime.length === 0
  ) {
    return null
  }
  const bytes = new Uint8Array(artifact.size)
  for (let start = 0; start < artifact.size || start === 0; start += ARTIFACT_READ_RPC_MAX_BYTES) {
    if (signal.aborted) return null
    const end = Math.min(start + ARTIFACT_READ_RPC_MAX_BYTES, artifact.size)
    const expectedLength = end - start
    const range = artifact.size > ARTIFACT_READ_RPC_MAX_BYTES ? `bytes=${start}-${end - 1}` : undefined
    const result = await client.call<ArtifactReadResult>(
      '_agnes/v1/artifact.read',
      {
        sessionId,
        laneId: 'main',
        artifact: { sha256: artifact.sha256, size: artifact.size, mime: artifact.mime },
        ...(range === undefined ? {} : { range }),
      },
      { signal },
    )
    if (signal.aborted || !result || !result.ok) return null
    if (
      result.artifact.sha256 !== artifact.sha256 ||
      result.artifact.size !== artifact.size ||
      result.artifact.mime !== artifact.mime ||
      result.contentLength !== expectedLength ||
      (range === undefined
        ? result.status !== 200
        : result.status !== 206 || result.contentRange !== `bytes ${start}-${end - 1}/${artifact.size}`)
    ) {
      return null
    }
    const decoded = Buffer.from(result.base64, 'base64')
    if (decoded.byteLength !== expectedLength || start + decoded.byteLength > maxBytes) return null
    bytes.set(decoded, start)
    if (artifact.size === 0) break
  }
  if (createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) return null
  return bytes
}

/**
 * Session-scoped outbound artifact reader backed by the daemon's authenticated `session.view` and
 * `_agnes/v1/artifact.read` RPC boundaries. Enforces strict session ownership, the channel byte cap,
 * basename-only filename sanitization, and fail-closed null returns with zero path leakage.
 */
export function createRpcChannelArtifactReader(
  withClient: <T>(signal: AbortSignal, work: (client: ChannelArtifactRpcClient) => Promise<T>) => Promise<T>,
  manifestMaxBytes?: number,
): ReadChannelArtifact {
  const limit = effectiveMaxAttachmentBytes(manifestMaxBytes)
  return async (sessionId, sha256, opts) => {
    if (
      !validSessionId(sessionId) ||
      typeof sha256 !== 'string' ||
      !SHA256_RE.test(sha256) ||
      !opts ||
      typeof opts.maxBytes !== 'number' ||
      !Number.isFinite(opts.maxBytes) ||
      opts.maxBytes < 1 ||
      opts.signal.aborted
    ) {
      return null
    }
    const maxBytes = Math.min(Math.floor(opts.maxBytes), limit)
    try {
      return await withClient(opts.signal, async (client) => {
        if (opts.signal.aborted) return null
        // The registered ref is only a locator. artifact.read still requires an exact
        // session/lane authorization binding for each requested chunk.
        let found = opts.deliverable ?? null
        if (!found) {
          const view = await client.call<SessionViewResult>(
            '_agnes/v1/session.view',
            { sessionId, maxNodes: 5000 },
            { signal: opts.signal },
          )
          if (opts.signal.aborted || view?.sessionId !== sessionId || !Array.isArray(view.timeline?.nodes)) {
            return null
          }
          found = findSessionArtifact(view.timeline.nodes, sha256)
        }
        if (!found || found.artifact.sha256 !== sha256 || found.artifact.size > maxBytes) return null
        const bytes = await readBoundedArtifactChunks(
          client,
          sessionId,
          found.artifact,
          maxBytes,
          opts.signal,
        )
        if (!bytes) return null
        return {
          name: sanitizeAttachmentName(found.name),
          mime: found.artifact.mime,
          bytes,
        }
      })
    } catch {
      return null
    }
  }
}
