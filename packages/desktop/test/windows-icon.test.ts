import { readFile } from 'node:fs/promises'
import { expect, test } from 'vitest'
import { pngToIco, shortcutIconName } from '../scripts/windows-icon.mjs'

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

test('uses a content-addressed ICO for both installed Windows shortcuts', async () => {
  const png = await readFile(new URL('../../web/public/favicon.png', import.meta.url))
  const ico = pngToIco(png)
  const name = shortcutIconName(ico)
  expect(name).toMatch(/^Agnes-[a-f0-9]{16}\.ico$/)
  expect(shortcutIconName(Buffer.from(ico))).toBe(name)
  const changed = Buffer.from(ico)
  changed[changed.length - 1] ^= 1
  expect(shortcutIconName(changed)).not.toBe(name)

  const script = await readFile(new URL('../scripts/installer-windows.iss', import.meta.url), 'utf8')
  const shortcuts = script.split(/\r?\n/).filter((line) => /^Name: "\{auto(programs|desktop)\}/.test(line))
  expect(shortcuts).toHaveLength(2)
  for (const line of shortcuts) {
    expect(line).toContain('Filename: "{app}\\Agnes Harness.exe"')
    expect(line).toContain('IconFilename: "{app}\\{#ShortcutIconName}"')
  }
  expect(shortcuts.find((line) => line.includes('{autodesktop}'))).toContain('Tasks: desktopicon')
})
