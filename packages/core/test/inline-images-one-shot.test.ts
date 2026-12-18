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

describe('inlineImageMediaSurface, one-shot tool images', () => {
  it('keeps a tool image for the request that follows its delivery', () => {
    const surface = [user(1), assistant(2), readImage(3)]
    expect(seqs(inlineImageMediaSurface(surface, undefined, true))).toEqual([1, 2, 3])
  })

  it('leaves a tool image out once the model has answered after it', () => {
    const surface = [user(1), assistant(2), readImage(3), assistant(4), readText(5)]
    expect(seqs(inlineImageMediaSurface(surface, undefined, true))).toEqual([1, 2, 4, 5])
    // Without the switch the latest read image stays until another one arrives.
    expect(seqs(inlineImageMediaSurface(surface))).toEqual([1, 2, 3, 4, 5])
  })

  it('keeps every image the same reply asked for', () => {
    const surface = [user(1), assistant(2), readImage(3), readImage(4)]
    expect(seqs(inlineImageMediaSurface(surface, undefined, true))).toEqual([1, 2, 3, 4])
    expect(seqs(inlineImageMediaSurface(surface))).toEqual([1, 2, 4])
  })

  it('does not bring an older image back when a newer one arrives', () => {
    const surface = [user(1), assistant(2), readImage(3), assistant(4), readImage(5)]
    expect(seqs(inlineImageMediaSurface(surface, undefined, true))).toEqual([1, 2, 4, 5])
    const later = [...surface, assistant(6), readText(7)]
    expect(seqs(inlineImageMediaSurface(later, undefined, true))).toEqual([1, 2, 4, 6, 7])
  })

  it('drops an image at the same point whatever comes later, so the earlier part of the request does not change again', () => {
    const base = [user(1), assistant(2), readImage(3), assistant(4), readText(5)]
    const first = seqs(inlineImageMediaSurface(base, undefined, true))
    const grown = [...base, assistant(6), readImage(7), assistant(8), readText(9)]
    expect(seqs(inlineImageMediaSurface(grown, undefined, true)).slice(0, first.length)).toEqual(first)
  })
})
