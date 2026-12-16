import { createRequire } from 'node:module'
import type { ToolContext } from '@agnes/extension-api'
import { describe, expect, it } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { convertibleImage } from '../src/tools/image-convert.js'
import { readLocalImage } from '../src/tools/local-image.js'

const sharp: typeof import('sharp') = createRequire(import.meta.url)('sharp')

// A 16x8 picture: the top half red, the bottom half blue.
const W = 16
const H = 8
const rgb = new Uint8Array(W * H * 3)
for (let i = 0; i < W * H; i++) rgb.set(i < (W * H) / 2 ? [255, 0, 0] : [0, 0, 255], i * 3)
const source = () => sharp(rgb, { raw: { width: W, height: H, channels: 3 } })

function bmp(bits: 24 | 32, topDown = false): Uint8Array {
  const step = bits / 8
  const stride = Math.ceil((W * bits) / 32) * 4
  const out = new Uint8Array(54 + stride * H)
  const view = new DataView(out.buffer)
  out.set([0x42, 0x4d])
  view.setUint32(2, out.length, true)
  view.setUint32(10, 54, true)
  view.setUint32(14, 40, true)
  view.setInt32(18, W, true)
  view.setInt32(22, topDown ? -H : H, true)
  view.setUint16(26, 1, true)
  view.setUint16(28, bits, true)
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const from = (y * W + x) * 3
      const to = 54 + (topDown ? y : H - 1 - y) * stride + x * step
      out.set([rgb[from + 2]!, rgb[from + 1]!, rgb[from]!], to)
    }
  return out
}

const ppm = () => new Uint8Array([...Buffer.from(`P6\n# a comment\n${W} ${H}\n255\n`), ...rgb])

async function shown(bytes: Uint8Array) {
  const base = fakeToolContext()
  let sent: { bytes: Uint8Array; mimeType: string } | undefined
  const ctx: ToolContext = {
    ...base,
    session: {
      ...base.session,
      imageInputPolicy: async () => ({
        supported: true,
        maxWidth: 1456,
        maxHeight: 1456,
        maxBytes: 1 << 20,
        maxPixels: 1456 * 1456,
      }),
      imageInput: async (image) => {
        sent = image
        return { content: [{ type: 'text', text: 'prepared' }] }
      },
    },
  }
  const result = await readLocalImage(bytes, 'picture', ctx)
  const pixels = sent && (await sharp(sent.bytes).removeAlpha().raw().toBuffer({ resolveWithObject: true }))
  return { result, mime: sent?.mimeType, pixels }
}

describe('image formats read converts itself', () => {
  it('recognises each format by its first bytes and leaves text alone', async () => {
    expect(convertibleImage(bmp(24))).toBe('BMP')
    expect(convertibleImage(ppm())).toBe('PNM')
    expect(convertibleImage(await source().gif().toBuffer())).toBe('GIF')
    expect(convertibleImage(await source().webp().toBuffer())).toBe('WebP')
    expect(convertibleImage(await source().tiff().toBuffer())).toBe('TIFF')
    const text = (value: string) => new TextEncoder().encode(value.padEnd(80, '.'))
    expect(convertibleImage(text('P6 is the sixth problem\n'))).toBeUndefined()
    expect(convertibleImage(text('BM is two letters of text here, not a bitmap'))).toBeUndefined()
  })

  const cases: [string, string, () => Uint8Array][] = [
    ['a 24-bit BMP', 'BMP', () => bmp(24)],
    ['a top-down 32-bit BMP', 'BMP', () => bmp(32, true)],
    ['a PPM with a comment in its header', 'PNM', ppm],
  ]
  for (const [name, kind, file] of cases)
    it(`unpacks ${name} with rows and colours in the right order`, async () => {
      const { result, mime, pixels } = await shown(file())
      expect(result.isError).toBeFalsy()
      expect(mime).toBe('image/png')
      expect(result.content.at(-1)).toEqual({
        type: 'text',
        text: `[shown as a PNG converted from ${kind}; the file is unchanged]`,
      })
      expect([pixels!.info.width, pixels!.info.height]).toEqual([W, H])
      expect([...pixels!.data.subarray(0, 3)]).toEqual([255, 0, 0])
      expect([...pixels!.data.subarray(pixels!.data.length - 3)]).toEqual([0, 0, 255])
    })

  for (const format of ['gif', 'webp', 'tiff'] as const)
    it(`shows a ${format} file as a PNG`, async () => {
      const { result, mime, pixels } = await shown(await source()[format]().toBuffer())
      expect(result.isError).toBeFalsy()
      expect(mime).toBe('image/png')
      expect([pixels!.info.width, pixels!.info.height]).toEqual([W, H])
    })

  it('leaves a compressed BMP to the shell', () => {
    const compressed = bmp(24)
    new DataView(compressed.buffer).setUint32(30, 1, true)
    expect(convertibleImage(compressed)).toBeUndefined()
  })
})
