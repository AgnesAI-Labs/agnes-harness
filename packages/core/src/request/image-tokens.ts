/** Pixel size from the header of a PNG or JPEG. The bytes were decoded in full when they were admitted. */
function pixelSize(data: string): { width: number; height: number } | undefined {
  const head = Buffer.from(data.slice(0, 32), 'base64')
  if (head.length >= 24 && head.readUInt32BE(0) === 0x89504e47 && head.toString('latin1', 12, 16) === 'IHDR')
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) }
  if (head[0] !== 0xff || head[1] !== 0xd8) return undefined
  const bytes = Buffer.from(data, 'base64')
  for (let at = 2; at + 9 <= bytes.length && bytes[at] === 0xff; ) {
    const marker = bytes[at + 1] as number
    // A segment may be preceded by any number of fill bytes.
    if (marker === 0xff) at++
    // These markers stand alone, without a length.
    else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) at += 2
    else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) }
    else at += 2 + bytes.readUInt16BE(at + 2)
  }
  return undefined
}

/** The start of a PNG of this size, 32 characters, for an image whose bytes must not be read yet. */
export function pngStart({ width, height }: { width: number; height: number }): string {
  const head = Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000', 'hex')
  head.writeUInt32BE(width, 16)
  head.writeUInt32BE(height, 20)
  return head.toString('base64')
}

/**
 * Upper bound of the input tokens of one image. Providers charge for pixels, so the length of the
 * encoded file says nothing about it. The finest published grid is one token per 16×16 pixels and
 * one per row (Mistral). Together charges 1601 for each of up to 2×2 tiles.
 * Sizes above a provider's limit are shrunk there and cost less than this.
 */
export function imageTokenBound(model: string, data: string): number {
  const size = pixelSize(data)
  if (!size?.width || !size.height) return data.length
  const { width, height } = size
  const name = model.toLowerCase()
  const short = Math.min(width, height)
  // OpenAI bills this model far more tokens per tile, at a lower price, than any other.
  if (name.includes('gpt-4o-mini')) {
    const scale = Math.min(1, 2048 / Math.max(width, height), 768 / short)
    return 2833 + 5667 * Math.ceil((width * scale) / 512) * Math.ceil((height * scale) / 512)
  }
  const rows = Math.ceil(height / 16)
  const grid = (Math.ceil(width / 16) + 1) * rows
  const bound = Math.max(grid, 1601 * (width < 560 ? 1 : 2) * (height < 560 ? 1 : 2))
  if (!name.includes('gemini')) return bound
  // Up to version 2.5, 258 for each tile of two thirds of the short side. Later 1120, whatever the image shows.
  const tile = Math.max(1, Math.floor(short / 1.5))
  return Math.max(bound, 258 * Math.ceil(width / tile) * Math.ceil(height / tile))
}
