import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import { describe, expect, it } from 'vitest'
import { inlineImageMediaSurface } from '../src/request/inline-images.js'

const image = { type: 'image', data: 'AAAA', mimeType: 'image/png' }
const text = { type: 'text', text: 'ok' }
const node = (kind: string, seq: number, content: unknown[], origin = 'system') =>
  ({ kind, seq, event: { origin, data: { content } } }) as unknown as SurfaceNode
const user = (seq: number) => node('user', seq, [text], 'user')
const assistant = (seq: number) => node('assistant', seq, [text], 'model')
const readImage = (seq: number) => node('tool_result', seq, [image], 'tool:read')
const readText = (seq: number) => node('tool_result', seq, [text], 'tool:read')
const seqs = (surface: readonly SurfaceNode[]) => surface.map((n) => n.seq)

// A step that reads several images at once records one result each, all with the same text. The
// images of the latest step that read any are sent together and stay until a later step reads one.
describe('inlineImageMediaSurface, every image of one reading step', () => {
  const sent = (surface: readonly SurfaceNode[]) => seqs(inlineImageMediaSurface(surface))
  const atOnce = (reads: number, from: number) =>
    Array.from({ length: reads }, (_, index) => readImage(from + index))
  const shot = (seq: number) => node('tool_result', seq, [image], 'tool:screenshot')

  it('sends every image of the step, up to eight, and the newest eight when it read more', () => {
    for (const reads of [1, 3, 5, 8]) {
      const surface = [user(1), assistant(2), ...atOnce(reads, 3)]
      expect(sent(surface)).toEqual(seqs(surface))
    }
    expect(sent([user(1), assistant(2), ...atOnce(9, 3)])).toEqual([1, 2, 4, 5, 6, 7, 8, 9, 10, 11])
  })

  it('keeps them through later steps that read no image', () => {
    const surface = [
      user(1),
      assistant(2),
      ...atOnce(5, 3),
      assistant(8),
      readText(9),
      assistant(10),
      readText(11),
    ]
    expect(sent(surface)).toEqual(seqs(surface))
  })

  it('replaces them with the images of the next step that reads any, and never brings them back', () => {
    const surface = [user(1), assistant(2), ...atOnce(5, 3), assistant(8), ...atOnce(2, 9)]
    expect(sent(surface)).toEqual([1, 2, 8, 9, 10])
    expect(sent([...surface, assistant(11), readText(12)])).toEqual([1, 2, 8, 9, 10, 11, 12])
  })

  it('takes the step from the reply before its latest image, text results in between included', () => {
    expect(sent([user(1), assistant(2), readImage(3), readText(4), readImage(5)])).toEqual([1, 2, 3, 4, 5])
    // an image read before that reply is not part of the step
    expect(sent([user(1), assistant(2), readImage(3), assistant(4), readImage(5), readImage(6)])).toEqual([
      1, 2, 4, 5, 6,
    ])
  })

  it('counts only read results with an image toward the eight', () => {
    // a text result inside the step takes no place: all eight images stay
    const mixed = [user(1), assistant(2), readImage(3), readText(4), ...atOnce(7, 5)]
    expect(sent(mixed)).toEqual(seqs(mixed))
    // an image of another tool in the step is left out while the latest image is a read result
    expect(sent([user(1), assistant(2), shot(3), readImage(4), readImage(5)])).toEqual([1, 2, 4, 5])
  })

  it('leaves the images of other tools to their window of the newest three', () => {
    // the latest image is a screenshot: earlier read images go, the screenshot stays
    expect(sent([user(1), assistant(2), ...atOnce(2, 3), assistant(5), shot(6)])).toEqual([1, 2, 5, 6])
    const shots = [user(1), assistant(2), shot(3), shot(4), shot(5), shot(6), shot(7)]
    expect(sent(shots)).toEqual([1, 2, 5, 6, 7])
  })

  it('leaves out tool images older than the newest upload', () => {
    const upload = node('user', 6, [text, image], 'user')
    expect(sent([user(1), assistant(2), ...atOnce(3, 3), upload])).toEqual([1, 2, 6])
  })
})
