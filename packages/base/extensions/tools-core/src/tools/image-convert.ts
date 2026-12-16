/**
 * Image files that are neither PNG nor JPEG but can be shown as one. The codec decodes GIF, WebP,
 * TIFF and AVIF itself. It has no decoder for BMP or for the binary PNM formats, so those are
 * unpacked here into plain pixels: both are simple, and a screen capture is often one of them.
 */
export type ConvertibleImage = 'GIF' | 'WebP' | 'TIFF' | 'AVIF' | 'BMP' | 'PNM'
export type RawImage = { data: Uint8Array; width: number; height: number; channels: 1 | 3 }

const ascii = (bytes: Uint8Array, from: number, to: number) =>
  String.fromCharCode(...bytes.subarray(from, to))

export function convertibleImage(bytes: Uint8Array): ConvertibleImage | undefined {
  const head = ascii(bytes, 0, 12)
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'GIF'
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'WebP'
  if (head.startsWith('II*\x00') || head.startsWith('MM\x00*')) return 'TIFF'
  if (head.slice(4, 8) === 'ftyp' && (head.slice(8) === 'avif' || head.slice(8) === 'avis')) return 'AVIF'
  if (head.startsWith('BM') && bmpHeader(bytes)) return 'BMP'
  if (pnmHeader(bytes)) return 'PNM'
  return undefined
}

/** The codec's own name for each format it decodes; BMP and PNM reach it as raw pixels. */
export const CODEC_FORMAT: Record<ConvertibleImage, string> = {
  GIF: 'gif',
  WebP: 'webp',
  TIFF: 'tiff',
  AVIF: 'heif',
  BMP: 'raw',
  PNM: 'raw',
}

type BmpHeader = {
  offset: number
  width: number
  height: number
  topDown: boolean
  bits: number
  dib: number
}

function bmpHeader(bytes: Uint8Array): BmpHeader | undefined {
  if (bytes.length < 54) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const dib = view.getUint32(14, true)
  const width = view.getInt32(18, true)
  const signedHeight = view.getInt32(22, true)
  const bits = view.getUint16(28, true)
  const compression = view.getUint32(30, true)
  // Uncompressed rows, or the 32-bit layout that only names its channel masks.
  if (dib < 40 || width < 1 || signedHeight === 0) return undefined
  if (![8, 24, 32].includes(bits) || !(compression === 0 || (compression === 3 && bits === 32)))
    return undefined
  return {
    offset: view.getUint32(10, true),
    width,
    height: Math.abs(signedHeight),
    topDown: signedHeight < 0,
    bits,
    dib,
  }
}

function decodeBmp(bytes: Uint8Array, maxPixels: number): RawImage | undefined {
  const header = bmpHeader(bytes)
  if (!header) return undefined
  const { offset, width, height, topDown, bits, dib } = header
  if (width * height > maxPixels) return undefined
  const stride = Math.ceil((width * bits) / 32) * 4
  if (offset + stride * height > bytes.length) return undefined
  const palette = 14 + dib
  if (bits === 8 && palette + 256 * 4 > bytes.length) return undefined
  const data = new Uint8Array(width * height * 3)
  const step = bits / 8
  for (let y = 0; y < height; y++) {
    const row = offset + (topDown ? y : height - 1 - y) * stride
    for (let x = 0; x < width; x++) {
      // An 8-bit pixel indexes a table of blue, green, red; the others hold those three directly.
      const at = bits === 8 ? palette + bytes[row + x]! * 4 : row + x * step
      const out = (y * width + x) * 3
      data[out] = bytes[at + 2]!
      data[out + 1] = bytes[at + 1]!
      data[out + 2] = bytes[at]!
    }
  }
  return { data, width, height, channels: 3 }
}

type PnmHeader = { channels: 1 | 3; width: number; height: number; start: number }

/** "P5" or "P6", then width, height and the largest sample value, with comments allowed between. */
function pnmHeader(bytes: Uint8Array): PnmHeader | undefined {
  if (bytes[0] !== 0x50 || (bytes[1] !== 0x35 && bytes[1] !== 0x36)) return undefined
  const values: number[] = []
  let i = 2
  while (values.length < 3) {
    const start = i
    while (i < bytes.length && i < 512 && /\s/.test(String.fromCharCode(bytes[i]!))) i++
    if (i === start) return undefined
    if (bytes[i] === 0x23) {
      while (i < bytes.length && i < 512 && bytes[i] !== 0x0a) i++
      continue
    }
    const digits = i
    while (i < bytes.length && i < 512 && bytes[i]! >= 0x30 && bytes[i]! <= 0x39) i++
    if (i === digits || i - digits > 9) return undefined
    values.push(Number(ascii(bytes, digits, i)))
  }
  const [width, height, max] = values as [number, number, number]
  // One whitespace byte ends the header. Samples wider than a byte are rare and left to the shell.
  if (width < 1 || height < 1 || max < 1 || max > 255 || !/\s/.test(String.fromCharCode(bytes[i] ?? 0)))
    return undefined
  return { channels: bytes[1] === 0x36 ? 3 : 1, width, height, start: i + 1 }
}

function decodePnm(bytes: Uint8Array, maxPixels: number): RawImage | undefined {
  const header = pnmHeader(bytes)
  if (!header || header.width * header.height > maxPixels) return undefined
  const { channels, width, height, start } = header
  const length = width * height * channels
  if (start + length > bytes.length) return undefined
  return { data: bytes.subarray(start, start + length), width, height, channels }
}

export function decodeRawImage(
  kind: ConvertibleImage,
  bytes: Uint8Array,
  maxPixels: number,
): RawImage | undefined {
  return kind === 'BMP'
    ? decodeBmp(bytes, maxPixels)
    : kind === 'PNM'
      ? decodePnm(bytes, maxPixels)
      : undefined
}
