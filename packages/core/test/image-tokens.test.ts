import { describe, expect, it } from 'vitest'
import { imageTokenBound } from '../src/request/image-tokens.js'
import { frameBudgetWire } from '../src/request/to-provider.js'

const u16 = (n: number) => [n >> 8, n & 255]
const u32 = (n: number) => [...u16(n >>> 16), ...u16(n & 65535)]
const base64 = (bytes: number[], padding = 0) =>
  Buffer.concat([Buffer.from(bytes), Buffer.alloc(padding, 7)]).toString('base64')
const png = (width: number, height: number, padding = 0) =>
  base64(
    [137, 80, 78, 71, 13, 10, 26, 10, ...u32(13), 73, 72, 68, 82, ...u32(width), ...u32(height)],
    padding,
  )
/** A thumbnail sits in the first segment, as cameras write it; its size must not be taken. */
const jpeg = (width: number, height: number, frame = 0xc0) =>
  base64([
    ...[0xff, 0xd8, 0xff, 0xe1, ...u16(12), 0xff, 0xc0, ...u16(8), 8, ...u16(9), ...u16(9), 1],
    ...[0xff, 0xff, 0xc4, ...u16(4), 0, 0],
    ...[0xff, frame, ...u16(8), 8, ...u16(height), ...u16(width), 1],
  ])

/** The published rules, per image, before any limit that makes the provider shrink it. */
const published: Record<string, (w: number, h: number) => number> = {
  'Claude: 28 px patches': (w, h) => Math.ceil(w / 28) * Math.ceil(h / 28),
  'OpenAI: 32 px patches, highest multiplier': (w, h) =>
    Math.ceil(Math.ceil(w / 32) * Math.ceil(h / 32) * 2.46),
  'OpenAI: 512 px tiles': (w, h) => {
    const fit = Math.min(1, 2048 / Math.max(w, h))
    const scale = fit * Math.min(1, 768 / (Math.min(w, h) * fit))
    return 85 + 170 * Math.ceil((w * scale) / 512) * Math.ceil((h * scale) / 512)
  },
  'Gemini 3 and later': () => 1120,
  'Gemini before 3: two thirds of the short side': (w, h) => {
    const tile = Math.max(1, Math.floor(Math.min(w, h) / 1.5))
    return w <= 384 && h <= 384 ? 258 : 258 * Math.ceil(w / tile) * Math.ceil(h / tile)
  },
  'Mistral: 16 px patches and a break per row': (w, h) =>
    Math.ceil(w / 16) * Math.ceil(h / 16) + Math.ceil(h / 16),
  'Together: 560 px tiles, up to 2×2': (w, h) => 1601 * (w < 560 ? 1 : 2) * (h < 560 ? 1 : 2),
  'Qwen: 32 px patches': (w, h) => Math.ceil(w / 32) * Math.ceil(h / 32) + 2,
}

describe('image token bound', () => {
  it.each(Object.entries(published))('covers %s', (name, rule) => {
    const model = name.startsWith('Gemini') ? 'google/gemini-2.5-pro' : 'any'
    const sides = [1, 8, 29, 100, 385, 513, 559, 560, 800, 1025, 1120, 1456, 2049, 8000]
    for (const w of sides)
      for (const h of sides)
        expect(imageTokenBound(model, png(w, h)), `${w}x${h}`).toBeGreaterThanOrEqual(rule(w, h))
  })

  it('depends on the pixels, not on how well they compress', () => {
    expect(imageTokenBound('any', png(1456, 1456))).toBe(92 * 91)
    expect(imageTokenBound('any', png(1456, 1456, 1_000_000))).toBe(92 * 91)
    expect(imageTokenBound('any', jpeg(1600, 400))).toBe(1601 * 2)
    expect(imageTokenBound('any', jpeg(1600, 400, 0xc2))).toBe(1601 * 2)
  })

  it('steps over JPEG markers that have no length', () => {
    const [soi, rest] = [[0xff, 0xd8], [...Buffer.from(jpeg(1456, 1456), 'base64')].slice(2)]
    for (const lone of [0x01, 0xd0, 0xd7, 0xd8])
      expect(imageTokenBound('any', base64([...soi, 0xff, lone, ...rest]))).toBe(92 * 91)
  })

  it('charges the thin tiles of long pictures only where that rule applies', () => {
    expect(imageTokenBound('gemini-2.5-flash', png(1000, 100))).toBe(258 * 16 * 2)
    expect(imageTokenBound('any', png(1000, 100))).toBe(1601 * 2)
  })

  it('uses the much higher tile price of gpt-4o-mini', () => {
    expect(imageTokenBound('openai/GPT-4o-mini', png(512, 512))).toBe(2833 + 5667)
    expect(imageTokenBound('gpt-4o-mini-2024-07-18', png(800, 800))).toBe(2833 + 5667 * 4)
    expect(imageTokenBound('gpt-4o-mini', png(4000, 1000))).toBe(2833 + 5667 * 4)
    expect(imageTokenBound('gpt-4o-mini', png(1456, 1456))).toBe(2833 + 5667 * 4)
  })

  it('counts the characters of data whose size it cannot read', () => {
    const broken = base64([0xff, 0xd8, 0, 0xc0, ...u16(8), 8, ...u16(9), ...u16(9), 1])
    for (const data of [
      broken,
      base64([1, 2, 3, 4]),
      png(0, 5),
      jpeg(5, 0),
      base64([0xff, 0xd8, 0xff, 0xe1, 0xff]),
    ])
      expect(imageTokenBound('any', data)).toBe(data.length)
  })

  it('counts a screenshot by its pixels while its bytes are kept back', () => {
    const frame = { toolUseId: 'shot', seq: 2, bytes: 600_000, pixels: 1456 * 900, selected: true }
    const wire = {
      messages: [{ role: 'tool_result', toolUseId: 'shot', isError: false, content: [] }],
    } as never
    const budget = frameBudgetWire(wire, [{ ...frame, width: 1456, height: 900 }])
    const image = budget.messages[0]?.content.at(-1)
    const data = image?.type === 'image' ? image.data : ''
    expect(data).toHaveLength(800_000)
    expect(imageTokenBound('any', data)).toBe(imageTokenBound('any', png(1456, 900)))
  })
})
