import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { crc32 } from 'node:zlib'

/** A portable ZIP of explicitly presented files. No dependency discovery or additional filesystem reads. */
export function bundleFiles(
  files: Array<{ path: string; bytes: Uint8Array }>,
  cwd: string,
): {
  name: string
  bytes: Uint8Array
} {
  const first = files[0]
  if (!first || files.length > 64) throw new Error('A bundle requires 1–64 explicit workspace files')
  const root = dirname(resolve(cwd, first.path)),
    names = new Set<string>(),
    parts: Buffer[] = [],
    central: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = relative(root, resolve(cwd, file.path)).replaceAll('\\', '/')
    if (
      !name ||
      isAbsolute(name) ||
      name
        .split('/')
        .some(
          (part) =>
            part === '..' ||
            !part ||
            /[\p{Cc}<>:"|?*]/u.test(part) ||
            /[. ]$/.test(part) ||
            /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
        ) ||
      Buffer.byteLength(name) > 1024 ||
      names.has(name.toLowerCase())
    )
      throw new Error('Bundle members must have unique portable names inside the first file’s directory')
    names.add(name.toLowerCase())
    const encoded = Buffer.from(name),
      data = Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength)
    const local = Buffer.alloc(30),
      entry = Buffer.alloc(46),
      checksum = crc32(data)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6)
    local.writeUInt16LE(33, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(encoded.length, 26)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(0x800, 8)
    entry.writeUInt16LE(33, 14)
    entry.writeUInt32LE(checksum, 16)
    entry.writeUInt32LE(data.length, 20)
    entry.writeUInt32LE(data.length, 24)
    entry.writeUInt16LE(encoded.length, 28)
    entry.writeUInt32LE(offset, 42)
    parts.push(local, encoded, data)
    central.push(entry, encoded)
    offset += local.length + encoded.length + data.length
    if (offset + central.reduce((n, part) => n + part.length, 0) + 22 > 100 * 1024 * 1024)
      throw new Error('Bundle exceeds the 100 MiB artifact limit')
  }
  const size = central.reduce((n, part) => n + part.length, 0),
    end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(size, 12)
  end.writeUInt32LE(offset, 16)
  return {
    name: `${basename(first.path).replace(/\.[^.]+$/, '') || 'deliverables'}.zip`,
    bytes: Buffer.concat([...parts, ...central, end]),
  }
}
