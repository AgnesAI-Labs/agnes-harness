import { readFile } from 'node:fs/promises'
import { expect, test } from 'vitest'
import { pngToIco } from '../scripts/windows-icon.mjs'

test('packages the web favicon as a single PNG-backed Windows icon', async () => {
  const png = await readFile(new URL('../../web/public/favicon.png', import.meta.url))
  const ico = pngToIco(png)
  expect(ico.readUInt16LE(2)).toBe(1)
  expect(ico.readUInt16LE(4)).toBe(1)
  expect(ico[6] || 256).toBe(png.readUInt32BE(16))
  expect(ico[7] || 256).toBe(png.readUInt32BE(20))
  expect(ico.readUInt16LE(12)).toBe(32)
  const size = ico.readUInt32LE(14)
  const offset = ico.readUInt32LE(18)
  expect(ico.subarray(offset, offset + size)).toEqual(png)

  const oversized = Buffer.from(png)
  oversized.writeUInt32BE(512, 16)
  oversized.writeUInt32BE(512, 20)
  expect(() => pngToIco(oversized)).toThrow(/256/)
  expect(() => pngToIco(Buffer.from('invalid'))).toThrow(/PNG/)
})
