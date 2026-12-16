import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import { describe, expect, it } from 'vitest'
import { KEPT_TOOL_IMAGES, prepareRequestMedia } from '../src/orchestrator/request-media.js'
import { keptImageLimits } from '../src/request/attachment-image-policy.js'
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
