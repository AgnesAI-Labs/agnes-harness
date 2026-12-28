import { describe, expect, it } from 'vitest'
import { createProductionImageInputTokenFallback } from '../src/request-media-runtime.js'

const u16 = (n: number) => [n >> 8, n & 255]
const u32 = (n: number) => [...u16(n >>> 16), ...u16(n & 65535)]
const base64 = (bytes: number[], padding = 0) =>
  Buffer.concat([Buffer.from(bytes), Buffer.alloc(padding, 7)]).toString('base64')
const png = (width: number, height: number, padding = 0) =>
  base64(
    [137, 80, 78, 71, 13, 10, 26, 10, ...u32(13), 73, 72, 68, 82, ...u32(width), ...u32(height)],
    padding,
  )
describe('image input tokens of a request', () => {
  const measure = (model: string, count: number, data: string) => {
    const image = { type: 'image', data, mimeType: 'image/png' }
    const wire = { model, messages: [{ role: 'user', content: Array(count).fill(image) }], tools: [] }
    const text = JSON.stringify(wire).length - count * data.length
    const input = { wire: wire as never, imageCount: count, signal: new AbortController().signal }
    return { text, bound: createProductionImageInputTokenFallback()(input) }
  }

  it('keeps eight large files within an ordinary window', async () => {
    const { text, bound } = measure('vision', 8, png(1456, 1456, 1_500_000))
    expect(await bound).toEqual({ tokens: text + 8 * 92 * 91, imageCount: 8 })
    expect((await bound)?.tokens).toBeLessThan(80_000)
  })

  it('sizes the images of a request by its model', async () => {
    const { text, bound } = measure('gpt-4o-mini', 1, png(512, 512))
    expect(await bound).toEqual({ tokens: text + 2833 + 5667, imageCount: 1 })
  })
})
