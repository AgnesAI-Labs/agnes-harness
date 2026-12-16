import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import { describe, expect, it } from 'vitest'
import { KEPT_TOOL_IMAGES, prepareRequestMedia } from '../src/orchestrator/request-media.js'
import {
  KEPT_IMAGE_MAX_BYTES,
  KEPT_IMAGES_TARGET_BYTES,
  KEPT_IMAGES_TRIGGER_BYTES,
  keptImageDelivery,
  keptImageLimits,
  withinKeptImageBudget,
} from '../src/request/attachment-image-policy.js'
import { inlineImageMediaSurface, toolImageBudget } from '../src/request/inline-images.js'

const link = {
  type: 'resource_link',
  uri: `artifact://${'a'.repeat(64)}`,
  mimeType: 'image/png',
  name: 'image',
}
const node = (seq: number, kind: SurfaceNode['kind'], origin: string, content: unknown[] = []) =>
  ({ seq, kind, event: { seq, origin, data: { content } } }) as unknown as SurfaceNode

describe('images read in one step', () => {
  it('keeps every read of the newest step and drops the reads of earlier steps', () => {
    const surface = [
      node(1, 'user', 'principal'),
      node(2, 'assistant', 'model'),
      node(3, 'tool_result', 'tool:read', [link]),
      node(4, 'assistant', 'model'),
      node(5, 'tool_result', 'tool:read', [link]),
      node(6, 'tool_result', 'tool:shell', [{ type: 'text', text: 'ok' }]),
      node(7, 'tool_result', 'tool:read', [link]),
    ]
    expect(inlineImageMediaSurface(surface).map((n) => n.seq)).toEqual([1, 2, 4, 5, 6, 7])
  })

  it('keeps every image where it was read when the session keeps its image history', () => {
    const surface = [
      node(1, 'user', 'principal'),
      node(2, 'assistant', 'model'),
      node(3, 'tool_result', 'tool:read', [link]),
      node(4, 'assistant', 'model'),
      node(5, 'tool_result', 'tool:read', [link]),
      node(6, 'assistant', 'model'),
    ]
    expect(inlineImageMediaSurface(surface, undefined, true).map((n) => n.seq)).toEqual([1, 2, 3, 4, 5, 6])
    expect(toolImageBudget(surface, undefined, undefined, true).userImageBudget.remaining).toBe(
      KEPT_TOOL_IMAGES,
    )
    expect(toolImageBudget(surface, undefined, undefined).userImageBudget.remaining).toBe(8)
  })

  it('keeps the newest read once the model has answered it', () => {
    const surface = [
      node(1, 'user', 'principal'),
      node(2, 'assistant', 'model'),
      node(3, 'tool_result', 'tool:read', [link]),
      node(4, 'tool_result', 'tool:read', [link]),
      node(5, 'assistant', 'model'),
      node(6, 'tool_result', 'tool:shell', [{ type: 'text', text: 'ok' }]),
    ]
    expect(inlineImageMediaSurface(surface).map((n) => n.seq)).toEqual([1, 2, 4, 5, 6])
  })
})

describe('the limits of a session that keeps its image history', () => {
  const media = {
    maxManifestEntries: 20,
    maxSelectedImages: 4,
    maxSelectedBlocks: 8,
    maxBytesPerImage: 1000,
    maxDimensionPerImage: 1456,
    maxPixelsPerImage: 10_000,
    maxSelectedBytes: 4000,
    maxSelectedPixels: 40_000,
  }
  const surface = { maxManifestEntries: 20, maxCandidateBytes: 20_000, maxCandidatePixels: 200_000 }
  const candidate = (nodeSeq: number) => ({
    nodeSeq,
    blockIndex: 0,
    artifactUri: `artifact://${nodeSeq.toString(16).padStart(64, '0')}` as const,
    sha256: nodeSeq.toString(16).padStart(64, '0'),
    mime: 'image/png' as const,
    width: 10,
    height: 10,
    sourceTool: 'read',
  })
  const selected = (limits: typeof media) =>
    prepareRequestMedia({
      candidates: [1, 2, 3, 4, 5].map(candidate),
      mainModelInput: ['text'],
      auxiliaryVisionAvailable: false,
      limits,
    }).header.manifest.map((entry) => entry.reason)

  it('widens the counts and leaves the per-image limits alone', () => {
    const kept = keptImageLimits(media, surface)
    expect(kept.media).toMatchObject({
      nodeWindow: KEPT_TOOL_IMAGES,
      maxSelectedImages: KEPT_TOOL_IMAGES,
      maxBytesPerImage: 1000,
      maxPixelsPerImage: 10_000,
      maxSelectedBytes: KEPT_TOOL_IMAGES * 1000,
    })
    expect(kept.surface.maxManifestEntries).toBe(KEPT_TOOL_IMAGES)
  })

  it('counts every image as recent, where the default counts the newest three', () => {
    expect(selected(media)).toEqual([
      'latest-three',
      'latest-three',
      'unsupported',
      'unsupported',
      'unsupported',
    ])
    expect(selected(keptImageLimits(media, surface).media)).toEqual(Array(5).fill('unsupported'))
  })
})

describe('the delivery of a kept image', () => {
  it('adds the compact scheme beside the limits every preset has, within what the model takes', () => {
    const standard = {
      minDimension: 8,
      maxWidth: 1456,
      maxHeight: 1456,
      maxBytes: 4 * 1024 * 1024,
      jpegQuality: 85,
    }
    expect(keptImageDelivery(standard)).toEqual({
      ...standard,
      compact: { pngBytes: 288 * 1024, maxBytes: 512 * 1024, jpegQualities: [80, 70, 55, 40] },
    })
    expect(keptImageDelivery({ ...standard, maxBytes: 100_000 }).compact).toMatchObject({
      pngBytes: 100_000,
      maxBytes: 100_000,
    })
  })
})

describe('the budget of kept images', () => {
  const sha = (seq: number) => seq.toString(16).padStart(64, '0')
  const image = (seq: number, size: number, images = 1) =>
    ({
      seq,
      kind: 'tool_result',
      event: {
        seq,
        origin: 'tool:read',
        data: {
          content: Array.from({ length: images }, (_, index) => ({
            type: 'resource_link',
            uri: `artifact://${sha(seq * 100 + index)}`,
            mimeType: 'image/png',
            name: 'image',
          })),
          artifactRefs: Array.from({ length: images }, (_, index) => ({
            sha256: sha(seq * 100 + index),
            size,
          })),
        },
      },
    }) as unknown as SurfaceNode
  const history = (count: number, size: number) =>
    Array.from({ length: count }, (_, index) => [
      node(index * 2 + 1, 'assistant', 'model'),
      image(index * 2 + 2, size),
    ]).flat()
  const kept = (surface: readonly SurfaceNode[]) =>
    withinKeptImageBudget(surface, undefined).flatMap((n) => (n.kind === 'tool_result' ? [n.seq] : []))

  it('leaves the history as it is while the images fit', () => {
    const surface = history(KEPT_TOOL_IMAGES, 100_000)
    expect(withinKeptImageBudget(surface, undefined)).toBe(surface)
  })

  it('cuts the oldest once the count is passed, and holds that cut while more are read', () => {
    const over = kept(history(KEPT_TOOL_IMAGES + 1, 100_000))
    // 65 images pass the 64 a request holds; the oldest go, down to 40.
    expect(over).toEqual(Array.from({ length: 40 }, (_, index) => (index + 25) * 2 + 2))
    // The next 24 reads leave the cut where it is: the request only grows at its end.
    for (let more = 2; more <= 25; more++)
      expect(kept(history(KEPT_TOOL_IMAGES + more, 100_000))[0]).toBe(over[0])
    expect(kept(history(KEPT_TOOL_IMAGES + 26, 100_000))).toHaveLength(40)
    // Only image results are left out; everything else in the history stays.
    const surface = history(KEPT_TOOL_IMAGES + 1, 100_000)
    expect(withinKeptImageBudget(surface, undefined).filter((n) => n.kind !== 'tool_result')).toEqual(
      surface.filter((n) => n.kind !== 'tool_result'),
    )
  })

  it('cuts by bytes before the count, counting a large image at the delivery ceiling', () => {
    // 4 MiB stored PNGs are delivered as JPEG of at most 512 KiB: 48 fill 24 MiB, the 49th cuts to 30.
    const fits = Math.floor(KEPT_IMAGES_TRIGGER_BYTES / KEPT_IMAGE_MAX_BYTES)
    expect(kept(history(fits, 4 * 1024 * 1024))).toHaveLength(fits)
    const over = kept(history(fits + 1, 4 * 1024 * 1024))
    expect(over).toHaveLength(Math.floor(KEPT_IMAGES_TARGET_BYTES / KEPT_IMAGE_MAX_BYTES))
    expect(over.at(-1)).toBe((fits + 1) * 2)
    expect(kept(history(fits + 2, 4 * 1024 * 1024))[0]).toBe(over[0])
  })

  it('holds to the count a model takes, and always keeps the newest result', () => {
    const model = { inputLimits: { images: { maxPerRequest: 8 } } } as never
    const seqs = (surface: readonly SurfaceNode[]) =>
      withinKeptImageBudget(surface, model).flatMap((n) => (n.kind === 'tool_result' ? [n.seq] : []))
    expect(seqs(history(8, 1000))).toHaveLength(8)
    expect(seqs(history(9, 1000))).toHaveLength(5)
    expect(seqs([image(2, 1000), image(4, 1000, 12)])).toEqual([4])
  })
})
