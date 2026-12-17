import { createHash } from 'node:crypto'
import { REQUEST_MEDIA_ARTIFACT_RECLAIMED, REQUEST_MEDIA_ARTIFACT_TOO_LARGE } from '@agnes/host'
import { describe, expect, it } from 'vitest'
import { workerArtifactReader } from '../src/artifact-media-response.js'
import { decodeArtifactMediaResponse } from '../src/main.js'
import { SharedSessionChannel } from '../src/shared-session-channel.js'

const bytes = Buffer.from('89504e470d0a1a0a00000000', 'hex')
const sha256 = createHash('sha256').update(bytes).digest('hex')

function response(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sha256,
    size: bytes.byteLength,
    mime: 'image/png',
    data: bytes.toString('base64'),
    ...overrides,
  }
}

describe('worker artifact media response boundary', () => {
  it('accepts one exact canonical response whose bytes match its declared digest', () => {
    expect(decodeArtifactMediaResponse(response(), sha256, bytes.byteLength)).toEqual(Uint8Array.from(bytes))
  })

  it.each([
    ['extra fields', { ...response(), extra: true }],
    ['wrong digest', response({ sha256: '0'.repeat(64) })],
    ['wrong size', response({ size: bytes.byteLength + 1 })],
    ['unsupported MIME', response({ mime: 'image/gif' })],
    ['non-canonical base64', response({ data: `${bytes.toString('base64')}\n` })],
  ])('rejects %s', (_label, value) => {
    expect(decodeArtifactMediaResponse(value, sha256, bytes.byteLength)).toBeUndefined()
  })

  it('rejects a response above the configured byte cap', () => {
    expect(decodeArtifactMediaResponse(response(), sha256, bytes.byteLength - 1)).toBeUndefined()
  })

  it('maps a reclaimed reply for the requested digest to the reclaimed sentinel', () => {
    expect(decodeArtifactMediaResponse({ sha256, reclaimed: true }, sha256, bytes.byteLength)).toBe(
      REQUEST_MEDIA_ARTIFACT_RECLAIMED,
    )
  })

  it.each([
    ['another digest', { sha256: '0'.repeat(64), reclaimed: true }],
    ['a non-true flag', { sha256, reclaimed: 'yes' }],
    ['an extra field', { sha256, reclaimed: true, size: 1 }],
    ['a missing digest', { reclaimed: true }],
  ])('rejects a reclaimed reply with %s', (_label, value) => {
    expect(decodeArtifactMediaResponse(value, sha256, bytes.byteLength)).toBeUndefined()
  })
})

describe('worker original image permits', () => {
  const input = { sessionKey: 's', lane: 'main', nodeSeq: 7, sha256, signal: new AbortController().signal }

  function reader(reply: unknown, negotiated: number | undefined) {
    const sent: Array<Record<string, unknown>> = []
    const channel = new SharedSessionChannel((raw) => {
      const frame = raw as { requestId: string; sessionKey: string; params: Record<string, unknown> }
      sent.push(frame.params)
      const result = frame.params.original === 1 ? negotiated : frame.params.release ? true : reply
      channel.settle({ kind: 'reply', sessionKey: frame.sessionKey, requestId: frame.requestId, result })
    })
    return { read: workerArtifactReader(channel, 4, bytes.length), sent }
  }

  it('only accepts an exact over-limit marker after generation agreement', async () => {
    const marker = { sha256, tooLarge: true }
    const request = {
      ...input,
      maxBytes: 1,
      onRelease: () => {
        throw new Error('unexpected permit')
      },
    }
    const agreed = reader(marker, 4)
    const result = await agreed.read(request)
    expect(typeof result).toBe('symbol')
    expect(result).toBe(REQUEST_MEDIA_ARTIFACT_TOO_LARGE)
    expect(agreed.sent[1]).toMatchObject({ lane: 'main', nodeSeq: 7, sha256, maxBytes: 1 })
    expect(agreed.sent[2]).toEqual({ release: agreed.sent[1]?.permit })
    for (const reply of [
      { ...marker, size: 1 },
      { ...marker, sha256: '0'.repeat(64) },
      { ...marker, tooLarge: 1 },
    ])
      await expect(reader(reply, 4).read(request)).resolves.toBeUndefined()
    await expect(reader(marker, 5).read(request)).resolves.toBeUndefined()
    const legacy = reader(marker, undefined)
    await expect(legacy.read(request)).resolves.toBeUndefined()
    expect(legacy.sent[1]).toEqual({ lane: 'main', nodeSeq: 7, sha256 })
    await expect(reader(response(), undefined).read({ ...request, maxBytes: bytes.length })).resolves.toEqual(
      Uint8Array.from(bytes),
    )
  })

  it('holds a successful read until processing settles even after cancellation, and releases malformed replies', async () => {
    const controller = new AbortController()
    let release!: () => void | Promise<void>
    const request = {
      ...input,
      signal: controller.signal,
      onRelease: (done: typeof release) => {
        release = done
      },
    }
    const malformed = reader(response({ size: 2 }), 4)
    await expect(malformed.read(request)).resolves.toBeUndefined()
    expect(malformed.sent[2]).toEqual({ release: malformed.sent[1]?.permit })
    const { read, sent } = reader(response(), 4)
    await expect(read(request)).resolves.toEqual(Uint8Array.from(bytes))
    controller.abort()
    expect(sent).toHaveLength(2)
    expect(sent[1]?.maxBytes).toBe(20 * 1024 * 1024)
    await release()
    await release()
    expect(sent.slice(2)).toEqual([{ release: sent[1]?.permit }])
  })
})
