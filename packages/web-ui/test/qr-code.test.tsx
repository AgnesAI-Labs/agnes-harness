/** @vitest-environment happy-dom */

import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it } from 'vitest'
import { QrCodeSvg } from '../src/qr-code.js'
import { encodeQrMatrix } from '../src/qr-encode.js'

const FINDER_7X7 = [
  [1, 1, 1, 1, 1, 1, 1],
  [1, 0, 0, 0, 0, 0, 1],
  [1, 0, 1, 1, 1, 0, 1],
  [1, 0, 1, 1, 1, 0, 1],
  [1, 0, 1, 1, 1, 0, 1],
  [1, 0, 0, 0, 0, 0, 1],
  [1, 1, 1, 1, 1, 1, 1],
]

function expectFinderAt(matrix: { size: number; modules: Uint8Array }, top: number, left: number) {
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      expect(matrix.modules[(top + r) * matrix.size + (left + c)]).toBe(FINDER_7X7[r]![c])
    }
  }
}

describe('encodeQrMatrix', () => {
  it('encodes short, medium, and 2048-byte payloads with valid finder, timing, and dark modules', () => {
    const short = encodeQrMatrix('https://example.com')
    expect(short.version).toBe(2)
    expect(short.size).toBe(25)
    expectFinderAt(short, 0, 0)
    expectFinderAt(short, 0, short.size - 7)
    expectFinderAt(short, short.size - 7, 0)
    // Dark module fixed at (4 * version + 9, 8)
    expect(short.modules[(4 * short.version + 9) * short.size + 8]).toBe(1)
    // Timing patterns on row 6 and column 6 between separators
    for (let i = 8; i < short.size - 8; i++) {
      expect(short.modules[6 * short.size + i]).toBe(i % 2 === 0 ? 1 : 0)
      expect(short.modules[i * short.size + 6]).toBe(i % 2 === 0 ? 1 : 0)
    }

    const tiny = encodeQrMatrix('HELLO')
    expect(tiny.version).toBe(1)
    expect(tiny.size).toBe(21)

    const medium = encodeQrMatrix(`https://auth.example.com/qr?token=${'x'.repeat(200)}`)
    expect(medium.version).toBeGreaterThanOrEqual(7)
    expect(medium.version).toBeLessThanOrEqual(15)
    expectFinderAt(medium, 0, 0)
    expectFinderAt(medium, 0, medium.size - 7)
    expectFinderAt(medium, medium.size - 7, 0)

    // Verify both format info copies match bit-for-bit and pass BCH(15,5) syndrome check
    const readFormatCopy1 = (m: { size: number; modules: Uint8Array }) => {
      const coords: Array<[number, number]> = [
        [8, 0],
        [8, 1],
        [8, 2],
        [8, 3],
        [8, 4],
        [8, 5],
        [8, 7],
        [8, 8],
        [7, 8],
        [5, 8],
        [4, 8],
        [3, 8],
        [2, 8],
        [1, 8],
        [0, 8],
      ]
      return coords.reduce((acc, [r, c]) => (acc << 1) | m.modules[r * m.size + c]!, 0)
    }
    const readFormatCopy2 = (m: { size: number; modules: Uint8Array }) => {
      let bits = 0
      for (let i = 0; i < 7; i++) bits = (bits << 1) | m.modules[(m.size - 1 - i) * m.size + 8]!
      for (let i = 7; i >= 0; i--) bits = (bits << 1) | m.modules[8 * m.size + (m.size - 1 - i)]!
      return bits
    }
    const fmt1 = readFormatCopy1(medium)
    const fmt2 = readFormatCopy2(medium)
    expect(fmt1).toBe(fmt2)
    // Unmask and verify ECC level M (top 2 bits = 0b00) and zero BCH remainder mod 0x537
    let unmasked = fmt1 ^ 0x5412
    expect((unmasked >>> 13) & 0b11).toBe(0b00)
    for (let bit = 14; bit >= 10; bit--) {
      if ((unmasked >>> bit) & 1) unmasked ^= 0x537 << (bit - 10)
    }
    expect(unmasked).toBe(0)

    // Verify version >= 7 BCH(18,6) version info blocks match and carry exact version
    let ver1 = 0
    let ver2 = 0
    for (let i = 17; i >= 0; i--) {
      const a = medium.size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      ver1 = (ver1 << 1) | medium.modules[a * medium.size + b]!
      ver2 = (ver2 << 1) | medium.modules[b * medium.size + a]!
    }
    expect(ver1).toBe(ver2)
    expect(ver1 >>> 12).toBe(medium.version)
    let vRem = ver1
    for (let bit = 17; bit >= 12; bit--) {
      if ((vRem >>> bit) & 1) vRem ^= 0x1f25 << (bit - 12)
    }
    expect(vRem).toBe(0)

    const maxPayload = 'A'.repeat(2048)
    const maxQr = encodeQrMatrix(maxPayload)
    expect(maxQr.version).toBeGreaterThanOrEqual(34)
    expect(maxQr.version).toBeLessThanOrEqual(40)
    expect(maxQr.size).toBe(17 + 4 * maxQr.version)
    expectFinderAt(maxQr, 0, 0)
    expectFinderAt(maxQr, 0, maxQr.size - 7)
    expectFinderAt(maxQr, maxQr.size - 7, 0)
  })

  it('rejects empty, oversized (> 2048 bytes), and control-character payloads', () => {
    expect(() => encodeQrMatrix('')).toThrow()
    expect(() => encodeQrMatrix('a'.repeat(2049))).toThrow()
    expect(() => encodeQrMatrix('中'.repeat(700))).toThrow()
    expect(() => encodeQrMatrix('https://example.com\nnewline')).toThrow()
    expect(() => encodeQrMatrix('bad\x00char')).toThrow()
  })
})

describe('QrCodeSvg', () => {
  it('renders an accessible local SVG with quiet zone and title, and falls back gracefully on invalid input', async () => {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () =>
        root.render(
          createElement(QrCodeSvg, {
            payload: 'https://auth.example.com/qr?id=123',
            size: 200,
            label: 'Login QR code',
          }),
        ),
      )
      const svg = host.querySelector('svg')
      expect(svg).not.toBeNull()
      expect(svg?.getAttribute('width')).toBe('200')
      expect(svg?.getAttribute('height')).toBe('200')
      // Quiet zone is 4 modules on each side => viewBox is 0 0 (size + 8) (size + 8)
      const viewBox = svg?.getAttribute('viewBox') ?? ''
      const [, , vbW, vbH] = viewBox.split(' ').map(Number)
      expect(vbW).toBeGreaterThanOrEqual(29)
      expect(vbW).toBe(vbH)
      expect(svg?.querySelector('title')?.textContent).toBe('Login QR code')
      expect(svg?.querySelector('path')?.getAttribute('d')).toContain('M')
      expect(host.querySelector('img')).toBeNull()

      // Invalid / oversized payload degrades gracefully without throwing or rendering broken SVG.
      await act(async () => root.render(createElement(QrCodeSvg, { payload: 'x'.repeat(2050) })))
      expect(host.querySelector('svg')).toBeNull()
      expect(host.querySelector('[role="alert"]')).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })
})
