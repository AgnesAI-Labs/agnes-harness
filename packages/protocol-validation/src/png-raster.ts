import { AttachmentError } from './attachment-errors.js'
import { crc32 } from './png-crc.js'
import type { decodeSafeImageBytes } from './safe-image.js'

export class NativeRenditionRequired extends AttachmentError {
  constructor() {
    super('ATTACHMENT_UNAVAILABLE')
  }
}

function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length)
  const fields = new DataView(out.buffer)
  fields.setUint32(0, data.length)
  out.set(new TextEncoder().encode(type), 4)
  out.set(data, 8)
  fields.setUint32(out.length - 4, crc32(out, 4, out.length - 4))
  return out
}

function paeth(left: number, up: number, corner: number) {
  const p = left + up - corner
  const a = Math.abs(p - left),
    b = Math.abs(p - up),
    c = Math.abs(p - corner)
  return a <= b && a <= c ? left : b <= c ? up : corner
}

function concatenate(parts: readonly Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    bytes.set(part, offset)
    offset += part.length
  }
  return bytes
}

async function inflateRaster(parts: Uint8Array[], expected: number, signal: AbortSignal) {
  const source = new Response(concatenate(parts)).body!
  const reader = source.pipeThrough(new DecompressionStream('deflate'), { signal }).getReader()
  const bytes = new Uint8Array(expected)
  let offset = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value.length > expected - offset) throw new AttachmentError('ATTACHMENT_DATA')
      bytes.set(value, offset)
      offset += value.length
    }
    if (offset !== expected) throw new AttachmentError('ATTACHMENT_DATA')
    return bytes
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/** Decode the supported static eight-bit raster and emit a fresh filtered/zlib stream.
 * Other encodings require the native rendition capability. The caller has verified the container. */
export async function pixelOnlyPng(image: ReturnType<typeof decodeSafeImageBytes>, signal: AbortSignal) {
  signal.throwIfAborted()
  const { bytes } = image
  const fields = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[bytes[25]!]
  const depth = bytes[24]!,
    type = bytes[25]!
  if (
    image.mime !== 'image/png' ||
    !(depth === 8 || ([0, 3].includes(type) && [1, 2, 4].includes(depth))) ||
    bytes[28] !== 0 ||
    !channels ||
    image.pixels > 8_000_000
  )
    throw new NativeRenditionRequired()
  let palette: Uint8Array | undefined, transparency: Uint8Array | undefined
  const compressed: Uint8Array[] = []
  for (let pos = 8; pos < bytes.length; ) {
    const len = fields.getUint32(pos)
    const kind = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8))
    if (kind === 'eXIf' || kind === 'iCCP' || kind === 'cHRM' || kind === 'gAMA')
      throw new NativeRenditionRequired()
    if (kind === 'PLTE') palette = bytes.subarray(pos + 8, pos + 8 + len)
    if (kind === 'tRNS') transparency = bytes.subarray(pos + 8, pos + 8 + len)
    if (kind === 'IDAT') compressed.push(bytes.subarray(pos + 8, pos + 8 + len))
    pos += 12 + len
  }
  const stride = 1 + Math.ceil((channels * image.width * depth) / 8)
  const raster = await inflateRaster(compressed, stride * image.height, signal)
  for (let row = 0; row < raster.length; row += stride) {
    const filter = raster[row]!
    raster[row] = 0
    for (let i = row + 1; i < row + stride; i++) {
      const left = i - row > channels ? raster[i - channels]! : 0
      const up = row ? raster[i - stride]! : 0
      const corner = row && i - row > channels ? raster[i - stride - channels]! : 0
      raster[i] =
        raster[i]! +
        (filter === 0
          ? 0
          : filter === 1
            ? left
            : filter === 2
              ? up
              : filter === 3
                ? Math.floor((left + up) / 2)
                : paeth(left, up, corner))
    }
  }
  const header = new Uint8Array(bytes.subarray(16, 29))
  let pixels = raster
  if (type === 3 || depth < 8 || transparency) {
    const mask = (1 << depth) - 1
    const greyKey =
      transparency && type === 0 && transparency.length === 2
        ? (transparency[0]! << 8) | transparency[1]!
        : undefined
    if (transparency && type !== 3 && greyKey === undefined) throw new NativeRenditionRequired()
    const rowSize = 1 + 4 * image.width
    pixels = new Uint8Array(rowSize * image.height)
    header[8] = 8
    header[9] = 6
    for (let y = 0; y < image.height; y++)
      for (let x = 0; x < image.width; x++) {
        const value =
          (raster[y * stride + 1 + Math.floor((x * depth) / 8)]! >>> (8 - depth - ((x * depth) % 8))) & mask
        const out = y * rowSize + 1 + 4 * x
        if (type === 3 && (!palette || 3 * value + 2 >= palette.length))
          throw new AttachmentError('ATTACHMENT_DATA')
        const alpha = type === 3 ? (transparency?.[value] ?? 255) : value === greyKey ? 0 : 255
        pixels[out + 3] = alpha
        if (alpha)
          for (let c = 0; c < 3; c++)
            pixels[out + c] = type === 3 ? palette![3 * value + c]! : Math.round((value * 255) / mask)
      }
  } else if (type === 4 || type === 6) {
    for (let row = 0; row < raster.length; row += stride)
      for (let i = row + 1; i < row + stride; i += channels)
        if (!raster[i + channels - 1]) raster.fill(0, i, i + channels - 1)
  }
  const encoded = new Response(pixels).body!.pipeThrough(new CompressionStream('deflate'), { signal })
  const idat = new Uint8Array(await new Response(encoded).arrayBuffer())
  return concatenate([
    bytes.subarray(0, 8),
    chunk('IHDR', header),
    chunk('IDAT', idat),
    chunk('IEND', new Uint8Array(0)),
  ])
}
