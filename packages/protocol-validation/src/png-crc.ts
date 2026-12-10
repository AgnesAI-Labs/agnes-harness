const CRC32_TABLE = new Uint32Array(256)
for (let index = 0; index < CRC32_TABLE.length; index += 1) {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  CRC32_TABLE[index] = value >>> 0
}

export function crc32(bytes: Uint8Array, start: number, end: number, previous = 0): number {
  let crc = previous ^ 0xffffffff
  for (let offset = start; offset < end; offset += 1)
    crc = (CRC32_TABLE[(crc ^ (bytes[offset] as number)) & 0xff] as number) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
