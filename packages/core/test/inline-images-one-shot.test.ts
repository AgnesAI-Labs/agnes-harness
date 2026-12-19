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

// `keepFirst` (bench build, `tools.eval_tweaks` keep-first-images, used with one-shot-images): the
// earliest image results of the session stay where they were delivered; later ones are sent once.
describe('inlineImageMediaSurface, the first tool images kept in place', () => {
  const kept = (surface: readonly SurfaceNode[], images = 5, bytes = Number.POSITIVE_INFINITY) =>
    seqs(inlineImageMediaSurface(surface, undefined, true, { images, bytes }))
  /** An image read as the read tool records it: a link to the stored image and its size. */
  const readImageOf = (seq: number, size: number) => {
    const sha256 = seq.toString(16).padStart(64, '0')
    const link = { type: 'resource_link', uri: `artifact://${sha256}`, name: 'image', mimeType: 'image/png' }
    return {
      kind: 'tool_result',
      seq,
      event: {
        origin: 'tool:read',
        data: { content: [text, link], artifactRefs: [{ sha256, size, mime: 'image/png' }] },
      },
    } as unknown as SurfaceNode
  }
  /** user(1), then one reply and one image read per step: replies at 2, 4, ..., reads at 3, 5, ... */
  const oneReadPerStep = (reads: number) => {
    const surface: SurfaceNode[] = [user(1)]
    for (let i = 0; i < reads; i++) surface.push(assistant(2 + 2 * i), readImage(3 + 2 * i))
    return surface
  }

  it('keeps the first five image results in every later request and sends the rest once', () => {
    const surface = [...oneReadPerStep(7), assistant(16), readText(17)]
    // reads at 3, 5, 7, 9, 11 stay; the sixth and seventh (13, 15) were sent once and are gone
    expect(kept(surface)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 17])
  })

  it('still sends an image after the first five in the request that follows its delivery', () => {
    const surface = oneReadPerStep(6)
    expect(kept(surface)).toContain(13)
    expect(kept([...surface, assistant(14), readText(15)])).not.toContain(13)
  })

  it('counts only results that carry an image', () => {
    const surface = [
      user(1),
      assistant(2),
      readText(3),
      assistant(4),
      readImage(5),
      assistant(6),
      readText(7),
    ]
    expect(kept(surface, 1)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  it('never changes the part of the request before the last reply, however the session grows', () => {
    const full = [...oneReadPerStep(9), assistant(20), readText(21), assistant(22), readImage(23)]
    for (let end = 2; end < full.length; end++) {
      const earlier = full.slice(0, end)
      const lastReply = earlier.findLastIndex((n) => n.kind === 'assistant')
      if (lastReply < 0) continue
      const settled = earlier.slice(0, lastReply + 1).map((n) => n.seq)
      const stable = kept(earlier).filter((seq) => settled.includes(seq))
      for (let later = end + 1; later <= full.length; later++)
        expect(kept(full.slice(0, later)).slice(0, stable.length)).toEqual(stable)
    }
  })

  it('sends at most the newest three of the images just read when no image could be kept', () => {
    // The first image is larger than the byte bound, so none is kept; five are then read at once.
    const surface = [
      user(1),
      assistant(2),
      readImageOf(3, 2_000_000),
      assistant(4),
      readImageOf(5, 10),
      readImageOf(6, 10),
      readImageOf(7, 10),
      readImageOf(8, 10),
      readImageOf(9, 10),
    ]
    expect(kept(surface, 5, 1_000_000)).toEqual([1, 2, 4, 7, 8, 9])
  })

  it('sends at most the newest three of the images just read and never drops a kept one for them', () => {
    const first = [
      user(1),
      assistant(2),
      readImage(3),
      readImage(4),
      readImage(5),
      readImage(6),
      readImage(7),
    ]
    // five read at once at the start: all five are the kept ones
    expect(kept(first)).toEqual([1, 2, 3, 4, 5, 6, 7])
    const burst = [...first, assistant(8), readImage(9), readImage(10), readImage(11), readImage(12)]
    expect(kept(burst)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12])
  })

  it('counts an image that is both kept and just read once', () => {
    const surface = [
      user(1),
      assistant(2),
      readImage(3),
      readImage(4),
      assistant(5),
      readImage(6),
      readImage(7),
      readImage(8),
      readImage(9),
    ]
    // kept: 3, 4, 6, 7, 8; just read and not kept: 9
    expect(kept(surface)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  it('changes nothing when no image is kept', () => {
    const surface = [...oneReadPerStep(3), assistant(8), readText(9)]
    expect(kept(surface, 0)).toEqual(seqs(inlineImageMediaSurface(surface, undefined, true)))
    // and it applies only together with one-shot delivery
    expect(
      seqs(
        inlineImageMediaSurface(surface, undefined, false, { images: 5, bytes: Number.POSITIVE_INFINITY }),
      ),
    ).toEqual(seqs(inlineImageMediaSurface(surface)))
  })

  // Kept images are sent again with every request, so their total size is bounded.
  it('keeps the earliest images only while their sizes fit the byte budget', () => {
    const k = 1024
    const surface = [
      user(1),
      assistant(2),
      readImageOf(3, 400 * k),
      assistant(4),
      readImageOf(5, 400 * k),
      assistant(6),
      readImageOf(7, 400 * k),
      assistant(8),
      readImageOf(9, 10 * k),
      assistant(10),
      readText(11),
    ]
    // 400 + 400 fit one MiB; the third does not, and nothing after it is kept either
    expect(kept(surface, 5, 1024 * k)).toEqual([1, 2, 3, 4, 5, 6, 8, 10, 11])
    expect(kept(surface, 5, 1300 * k)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    // an image larger than the whole budget: nothing is kept
    expect(kept(surface, 5, 300 * k)).toEqual([1, 2, 4, 6, 8, 10, 11])
  })

  it('counts the bytes of an image carried inside the result itself', () => {
    // 4000 base64 characters are 3000 bytes
    const inline = (seq: number) =>
      node(
        'tool_result',
        seq,
        [{ type: 'image', data: 'A'.repeat(4000), mimeType: 'image/png' }],
        'tool:read',
      )
    const surface = [user(1), assistant(2), inline(3), assistant(4), inline(5), assistant(6), readText(7)]
    expect(kept(surface, 5, 5000)).toEqual([1, 2, 3, 4, 6, 7])
    expect(kept(surface, 5, 6000)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  it('does not keep an image whose size is not recorded', () => {
    const unsized = node(
      'tool_result',
      3,
      [{ type: 'resource_link', uri: `artifact://${'a'.repeat(64)}`, name: 'image', mimeType: 'image/png' }],
      'tool:read',
    )
    const surface = [user(1), assistant(2), unsized, assistant(4), readText(5)]
    expect(kept(surface, 5, 1024 * 1024)).toEqual([1, 2, 4, 5])
  })
})
