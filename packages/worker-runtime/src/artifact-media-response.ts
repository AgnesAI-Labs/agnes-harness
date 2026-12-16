import { createHash, randomUUID } from 'node:crypto'
import { types as utilTypes } from 'node:util'
import {
  type ProductionRequestMediaConfiguration,
  REQUEST_MEDIA_ARTIFACT_RECLAIMED,
  REQUEST_MEDIA_ARTIFACT_TOO_LARGE,
} from '@agnes/host'
import { TOOL_IMAGE_ORIGINAL_LIMITS } from '@agnes/protocol'
import type { SharedSessionChannel } from './shared-session-channel.js'

const MAX_ORIGINAL_BYTES = TOOL_IMAGE_ORIGINAL_LIMITS.maxBytesPerImage

/** @internal Exported for byte-level contract tests; callers should use the composed request-media port. */
export function decodeArtifactMediaResponse(
  value: unknown,
  expectedSha256: string,
  maxBytes: number,
  original = false,
):
  | Uint8Array
  | typeof REQUEST_MEDIA_ARTIFACT_RECLAIMED
  | typeof REQUEST_MEDIA_ARTIFACT_TOO_LARGE
  | undefined {
  try {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      utilTypes.isProxy(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      !/^[a-f0-9]{64}$/u.test(expectedSha256)
    )
      return undefined
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(descriptors)
    if (
      keys.some(
        (key) =>
          typeof key !== 'string' ||
          descriptors[key]?.enumerable !== true ||
          !Object.hasOwn(descriptors[key] ?? {}, 'value'),
      )
    )
      return undefined
    if (keys.length === 2 && descriptors.sha256?.value === expectedSha256) {
      if (descriptors.reclaimed?.value === true) return REQUEST_MEDIA_ARTIFACT_RECLAIMED
      if (original && descriptors.tooLarge?.value === true) return REQUEST_MEDIA_ARTIFACT_TOO_LARGE
    }
    if (
      keys.length !== 4 ||
      !['sha256', 'size', 'mime', 'data'].every((key) => Object.hasOwn(descriptors, key))
    )
      return undefined
    const response = Object.fromEntries(
      (keys as string[]).map((key) => [key, descriptors[key]?.value]),
    ) as Record<string, unknown>
    if (
      response.sha256 !== expectedSha256 ||
      !Number.isSafeInteger(response.size) ||
      (response.size as number) < 1 ||
      (response.size as number) > maxBytes ||
      (response.mime !== 'image/png' && response.mime !== 'image/jpeg') ||
      typeof response.data !== 'string' ||
      response.data.length > Math.ceil(maxBytes / 3) * 4
    )
      return undefined
    const bytes = Buffer.from(response.data, 'base64')
    if (
      bytes.byteLength !== response.size ||
      bytes.toString('base64') !== response.data ||
      createHash('sha256').update(bytes).digest('hex') !== expectedSha256
    )
      return undefined
    return bytes.length === bytes.buffer.byteLength ? new Uint8Array(bytes.buffer) : Uint8Array.from(bytes)
  } catch {
    return undefined
  }
}

/** A probe uses the existing method so an older daemon safely answers undefined. */
export function workerArtifactReader(
  channel: SharedSessionChannel,
  generation: number,
  legacyBytes: number,
): ProductionRequestMediaConfiguration['readArtifact'] {
  return async ({ sessionKey, lane, nodeSeq, sha256, signal, maxBytes = MAX_ORIGINAL_BYTES, onRelease }) => {
    if (signal.aborted || !Number.isSafeInteger(maxBytes) || maxBytes < 0) return undefined
    const request = (params: unknown, lifetime: AbortSignal) =>
      channel.run(sessionKey, () => channel.request('artifact-media-read', params, lifetime))
    const identity = { lane, nodeSeq, sha256 }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
    try {
      const agreed = onRelease ? await request({ original: 1, generation }, deadline) : undefined
      if (agreed === undefined || !onRelease) {
        const reply = await request(identity, deadline)
        return deadline.aborted
          ? undefined
          : decodeArtifactMediaResponse(reply, sha256, Math.min(legacyBytes, maxBytes))
      }
      if (agreed !== generation || deadline.aborted) return undefined
      const permit = randomUUID()
      const limit = Math.min(maxBytes, MAX_ORIGINAL_BYTES)
      let released = false
      const release = async () => {
        if (released) return
        released = true
        await request({ release: permit }, AbortSignal.timeout(5_000)).catch(() => undefined)
      }
      let handedOff = false
      try {
        const reply = await request({ ...identity, maxBytes: limit, permit }, deadline)
        if (deadline.aborted) return undefined
        const result = decodeArtifactMediaResponse(reply, sha256, limit, true)
        if (result instanceof Uint8Array) {
          onRelease(release)
          handedOff = true
        }
        return result
      } finally {
        if (!handedOff) await release()
      }
    } catch {
      return undefined
    }
  }
}
