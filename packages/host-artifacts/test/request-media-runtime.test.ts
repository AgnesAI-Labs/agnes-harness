import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  composeProductionRequestMedia,
  createProductionImageInputTokenFallback,
  type ProductionRequestMediaConfiguration,
} from '../src/request-media-runtime.js'

const configuration = (): ProductionRequestMediaConfiguration => ({
  readArtifact: vi.fn(async () => undefined),
  surfaceLimits: {
    maxLedgerEvents: 64,
    maxSurfaceNodes: 32,
    maxContentBlocks: 32,
    maxManifestEntries: 8,
    maxCandidateBytes: 4_096,
    maxCandidatePixels: 65_536,
  },
  mediaLimits: {
    maxManifestEntries: 8,
    maxSelectedImages: 3,
    maxSelectedBlocks: 8,
    maxBytesPerImage: 4_096,
    maxDimensionPerImage: 1456,
    maxPixelsPerImage: 65_536,
    maxSelectedBytes: 12_288,
    maxSelectedPixels: 196_608,
  },
})

describe('production request-media composition', () => {
  it('snapshots explicit reviewed limits without minting auxiliary admission', () => {
    const input = configuration()
    const runtime = composeProductionRequestMedia(input)

    const withMinimum = (minDimensionPerImage: number) => ({
      ...input,
      mediaLimits: { ...input.mediaLimits, minDimensionPerImage },
    })
    expect(composeProductionRequestMedia(withMinimum(17)).mediaLimits.minDimensionPerImage).toBe(17)
    expect(() => composeProductionRequestMedia(withMinimum(0))).toThrow()
    expect(runtime.readArtifact).toBe(input.readArtifact)
    expect(runtime.surfaceLimits).toEqual(input.surfaceLimits)
    expect(runtime.mediaLimits).toEqual(input.mediaLimits)
    expect(Object.isFrozen(runtime)).toBe(true)
    expect(Object.isFrozen(runtime.surfaceLimits)).toBe(true)
    expect(Object.isFrozen(runtime.mediaLimits)).toBe(true)
    expect(Object.hasOwn(runtime, 'auxiliaryVision')).toBe(false)

    ;(input.surfaceLimits as { maxLedgerEvents: number }).maxLedgerEvents = 1
    expect(runtime.surfaceLimits.maxLedgerEvents).toBe(64)
  })

  it('fails closed for missing, extra, zero, accessor, and proxy configuration', () => {
    const fixed = 'production request-media configuration is invalid'
    const extra = { ...configuration(), auxiliaryVision: { productionAdmission: {} } }
    const zero = configuration()
    ;(zero.mediaLimits as { maxSelectedImages: number }).maxSelectedImages = 0
    let touched = false
    const accessor = Object.defineProperty(configuration(), 'surfaceLimits', {
      enumerable: true,
      get() {
        touched = true
        return configuration().surfaceLimits
      },
    })
    const proxy = new Proxy(configuration(), {
      get() {
        throw new Error('credential-shaped secret')
      },
    })

    for (const input of [
      undefined,
      { ...configuration(), mediaLimits: undefined },
      extra,
      zero,
      accessor,
      proxy,
    ])
      expect(() => composeProductionRequestMedia(input as never)).toThrow(fixed)
    expect(touched).toBe(false)
  })

  it('rejects a proxied authority instead of admitting an uninspectable reader', () => {
    const input = configuration()
    ;(input as { readArtifact: ProductionRequestMediaConfiguration['readArtifact'] }).readArtifact =
      new Proxy(input.readArtifact, {
        apply() {
          throw new Error('must never dispatch')
        },
      })

    expect(() => composeProductionRequestMedia(input)).toThrow(
      'production request-media configuration is invalid',
    )
  })
})

describe('production image token fallback', () => {
  type FallbackInput = Parameters<ReturnType<typeof createProductionImageInputTokenFallback>>[0]
  const image = Buffer.from('trusted screenshot bytes')
  const data = image.toString('base64')
  const sha256 = createHash('sha256').update(image).digest('hex')
  const wire = {
    kind: 'inference',
    sessionKey: 's',
    slot: 'primary',
    route: 'gw',
    model: 'vision',
    contractId: null,
    derivedHash: '0'.repeat(64),
    system: 'system',
    messages: [
      {
        role: 'tool_result',
        toolUseId: 'tool-1',
        isError: false,
        content: [
          { type: 'text', text: 'untrusted screenshot' },
          { type: 'image', data, mimeType: 'image/png' },
        ],
      },
    ],
    tools: [],
  } as const
  const media: NonNullable<FallbackInput['media']> = {
    version: 1,
    route: 'native-image',
    selectionOrder: [0],
    manifest: [
      {
        nodeSeq: 7,
        artifactUri: `artifact://${sha256}`,
        sha256,
        mime: 'image/png',
        width: 32,
        height: 24,
        selected: true,
      },
    ],
  }

  it('bounds the complete wire after matching persisted image bytes to the manifest', async () => {
    const fallback = createProductionImageInputTokenFallback()
    const result = await fallback({
      wire: wire as never,
      media,
      imageCount: 1,
      signal: new AbortController().signal,
    })

    expect(result).toEqual({ tokens: JSON.stringify(wire).length, imageCount: 1 })
  })

  it('bounds a wire whose persisted image is several megabytes', async () => {
    const fallback = createProductionImageInputTokenFallback()
    const big = Buffer.alloc(4 * 1024 * 1024, 7)
    const bigSha = createHash('sha256').update(big).digest('hex')
    const bigWire = structuredClone(wire) as { messages: Array<{ content: Array<Record<string, unknown>> }> }
    bigWire.messages[0]!.content[1] = { type: 'image', data: big.toString('base64'), mimeType: 'image/png' }
    const entry = media.manifest[0] as (typeof media.manifest)[number]
    const bigMedia: typeof media = {
      ...media,
      manifest: [{ ...entry, sha256: bigSha, artifactUri: `artifact://${bigSha}` }],
    }

    await expect(
      fallback({
        wire: bigWire as never,
        media: bigMedia,
        imageCount: 1,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ tokens: JSON.stringify(bigWire).length, imageCount: 1 })
  })

  it('fails closed when a persisted image is not canonical base64', async () => {
    const fallback = createProductionImageInputTokenFallback()
    for (const bad of [`${data.slice(0, -4)}\n${data.slice(-4)}`, data.replace(/.$/, '-'), `${data}A`, '']) {
      const badWire = structuredClone(wire) as {
        messages: Array<{ content: Array<Record<string, unknown>> }>
      }
      badWire.messages[0]!.content[1] = { type: 'image', data: bad, mimeType: 'image/png' }
      await expect(
        fallback({ wire: badWire as never, media, imageCount: 1, signal: new AbortController().signal }),
      ).resolves.toBeNull()
    }
  })

  it('fails closed when persisted bytes, image count, or cancellation do not match', async () => {
    const fallback = createProductionImageInputTokenFallback()
    const signal = new AbortController()
    const mismatched = structuredClone(media)
    mismatched.manifest[0]!.sha256 = '1'.repeat(64)
    mismatched.manifest[0]!.artifactUri = `artifact://${'1'.repeat(64)}`

    await expect(
      fallback({ wire: wire as never, media: mismatched as never, imageCount: 1, signal: signal.signal }),
    ).resolves.toBeNull()
    await expect(
      fallback({ wire: wire as never, media, imageCount: 2, signal: signal.signal }),
    ).resolves.toBeNull()
    signal.abort()
    await expect(
      fallback({ wire: wire as never, media, imageCount: 1, signal: signal.signal }),
    ).resolves.toBeNull()
  })

  it('matches an image re-encoded for delivery by its delivery digest, not the stored artifact digest', async () => {
    const fallback = createProductionImageInputTokenFallback()
    const stored = createHash('sha256').update('stored jpeg bytes').digest('hex')
    const entry = media.manifest[0] as (typeof media.manifest)[number]
    const reencoded: typeof media = {
      ...media,
      manifest: [{ ...entry, sha256: stored, artifactUri: `artifact://${stored}`, deliverySha256: sha256 }],
    }

    await expect(
      fallback({
        wire: wire as never,
        media: reencoded,
        imageCount: 1,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ tokens: JSON.stringify(wire).length, imageCount: 1 })

    const otherDelivery: typeof media = {
      ...reencoded,
      manifest: reencoded.manifest.map((e) => ({ ...e, deliverySha256: '2'.repeat(64) })),
    }
    await expect(
      fallback({
        wire: wire as never,
        media: otherDelivery,
        imageCount: 1,
        signal: new AbortController().signal,
      }),
    ).resolves.toBeNull()
  })

  it('includes user-inline images without requiring a persisted media manifest', async () => {
    const fallback = createProductionImageInputTokenFallback()
    const userWire = {
      ...wire,
      messages: [{ role: 'user', content: [{ type: 'image', data, mimeType: 'image/png' }] }],
    }

    await expect(
      fallback({
        wire: userWire as never,
        imageCount: 1,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ tokens: JSON.stringify(userWire).length, imageCount: 1 })
  })
})
