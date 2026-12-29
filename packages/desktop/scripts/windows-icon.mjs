import { createHash } from 'node:crypto'

// Explorer caches shortcut icons by path, even across same-version reinstalls.
export function shortcutIconName(ico) {
  return `Agnes-${createHash('sha256').update(ico).digest('hex').slice(0, 16)}.ico`
}

// ICO can store the original PNG after a 6-byte header and one 16-byte directory entry.
export function pngToIco(png) {
  if (png.length < 33 || png.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452') {
    throw new Error('Expected a PNG favicon with an IHDR chunk')
  }
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  if (width !== height || width < 1 || width > 256) {
    throw new Error('Windows favicon must be square and at most 256 pixels wide')
  }

  const header = Buffer.alloc(22)
  header.writeUInt16LE(1, 2) // Icon resource
  header.writeUInt16LE(1, 4) // One image
  header[6] = width % 256 // ICO represents 256 pixels as zero.
  header[7] = height % 256
  header.writeUInt16LE(1, 10) // Color planes
  header.writeUInt16LE(32, 12) // Bits per pixel
  header.writeUInt32LE(png.length, 14)
  header.writeUInt32LE(header.length, 18)
  return Buffer.concat([header, png])
}
