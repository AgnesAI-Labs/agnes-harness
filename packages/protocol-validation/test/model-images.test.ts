import { deflateSync } from 'node:zlib'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { modelImageInputError } from '../src/model-images.js'
import { crc32 } from '../src/png-crc.js'

const decodes = vi.hoisted(() => ({ count: 0 }))
vi.mock('../src/safe-image.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/safe-image.js')>()
  return {
    ...actual,
    decodeSafeImage: (...args: Parameters<typeof actual.decodeSafeImage>) => {
      decodes.count += 1
      return actual.decodeSafeImage(...args)
    },
  }
})
beforeEach(() => {
  decodes.count = 0
})

const u32 = (value: number) => [value >>> 24, value >>> 16, value >>> 8, value].map((byte) => byte & 0xff)
function chunk(type: string, data: readonly number[]): number[] {
  const typed = [...Buffer.from(type, 'ascii'), ...data]
  return [...u32(data.length), ...typed, ...u32(crc32(Uint8Array.from(typed), 0, typed.length))]
}
/** A grey PNG; `marker` makes its bytes differ from another of the same size. */
function png(width: number, height: number, marker: number): string {
  const raw = new Uint8Array(height * (width + 1))
  return Buffer.from([
    ...[137, 80, 78, 71, 13, 10, 26, 10],
    ...chunk('IHDR', [...u32(width), ...u32(height), 8, 0, 0, 0, 0]),
    ...chunk('tEXt', [...Buffer.from(`marker\0${marker}`, 'ascii')]),
    ...chunk('IDAT', [...deflateSync(raw)]),
    ...chunk('IEND', []),
  ]).toString('base64')
}
const tool = (...images: string[]) => [
  { role: 'tool_result', content: images.map((data) => ({ type: 'image', data, mimeType: 'image/png' })) },
]

describe('checking the images of a request', () => {
  const model = { input: ['image'] }

  it('decodes an image once, however many requests repeat it', () => {
    const first = png(16, 16, 1)
    expect(modelImageInputError(model, tool(first))).toBeUndefined()
    expect(decodes.count).toBe(1)
    // The next request carries the same image and a new one: only the new one is decoded.
    expect(modelImageInputError(model, tool(first, png(16, 16, 2)))).toBeUndefined()
    expect(decodes.count).toBe(2)
    // An equal text built again is the same image.
    expect(modelImageInputError(model, tool(`${first.slice(0, 8)}${first.slice(8)}`))).toBeUndefined()
    expect(decodes.count).toBe(2)
  })

  it('decodes again under other limits, and every time for an image that fails', () => {
    const image = png(16, 16, 3)
    expect(modelImageInputError(model, tool(image))).toBeUndefined()
    // The same bytes as a user image, and for a model with a smaller frame, are other checks.
    expect(modelImageInputError(model, [{ role: 'user', content: tool(image)[0]!.content }])).toBeUndefined()
    const narrow = { input: ['image'], inputLimits: { images: { resize: { maxWidth: 8 } } } }
    expect(modelImageInputError(narrow, tool(image))).toMatch(/dimensions/)
    expect(modelImageInputError(narrow, tool(image))).toMatch(/dimensions/)
    expect(decodes.count).toBe(4)
    // Passing under the wide limits never lets the image through the narrow ones, nor the reverse.
    expect(modelImageInputError(model, tool(image))).toBeUndefined()
    // A changed byte is another image: it is decoded, and refused, each time it is sent.
    const broken = `${image.slice(0, -8)}AAAAAAA=`
    expect(modelImageInputError(model, tool(broken))).toMatch(/could not be validated/)
    expect(modelImageInputError(model, tool(broken))).toMatch(/could not be validated/)
    expect(decodes.count).toBe(7)
  })
})
