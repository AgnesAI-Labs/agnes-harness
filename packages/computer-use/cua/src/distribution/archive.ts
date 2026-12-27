import { crc32, inflateRawSync } from 'node:zlib'
import type { Manifest } from '@agnes/cua-contract'

// Accept only single-volume, contiguous, stored/deflated ZIPs. Check both views
// of every entry so a streaming extractor cannot see a different namespace.
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unsafe helper archive')
}

function extras(bytes: Buffer) {
  for (let i = 0; i < bytes.length; ) {
    const tag = bytes.readUInt16LE(i)
    // Timestamps and Unix uid/gid only. In particular no alternate name or link fields.
    check([0x5455, 0x7875, 0x000a].includes(tag))
    i += 4 + bytes.readUInt16LE(i + 2)
    check(i <= bytes.length)
  }
}

export function checkArchive(zip: Buffer, manifest: Manifest) {
  const end = zip.length - 22
  check(end >= 0 && zip.readUInt32LE(end) === 0x06054b50 && zip.readUInt16LE(end + 20) === 0)
  const count = zip.readUInt16LE(end + 10)
  check(zip.readUInt32LE(end + 4) === 0 && count === zip.readUInt16LE(end + 8) && count <= 16384)
  let central = zip.readUInt32LE(end + 16)
  const limit = central
  check(central + zip.readUInt32LE(end + 12) === end)
  const names = new Map<string, 'file' | 'directory' | 'implicit'>()
  let offset = 0
  let total = 0
  let found = false
  for (let i = 0; i < count; i++) {
    check(zip.readUInt32LE(central) === 0x02014b50 && zip.readUInt32LE(offset) === 0x04034b50)
    check(zip.readUInt32LE(central + 42) === offset && zip.readUInt16LE(central + 34) === 0)
    const flags = zip.readUInt16LE(central + 8)
    const method = zip.readUInt16LE(central + 10)
    check((flags & ~0x080e) === 0 && (method === 0 || method === 8))
    check(zip.subarray(central + 6, central + 16).equals(zip.subarray(offset + 4, offset + 14)))
    const crc = zip.readUInt32LE(central + 16)
    const compressed = zip.readUInt32LE(central + 20)
    const size = zip.readUInt32LE(central + 24)
    total += size
    check(total <= manifest.expandedBytes && size <= 256 * 1024 * 1024)
    const length = zip.readUInt16LE(central + 28)
    const name = zip.subarray(central + 46, central + 46 + length)
    check(
      length <= 1024 &&
        length === zip.readUInt16LE(offset + 26) &&
        name.equals(zip.subarray(offset + 30, offset + 30 + length)),
    )
    const path = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(name)
    check(flags & 0x800 || Buffer.byteLength(path) === path.length)
    const directory = path.endsWith('/')
    const attributes = zip.readUInt32LE(central + 38)
    const mode = attributes >>> 16
    check(!(attributes & 0x408) && !(mode & 0o7000))
    check(!(mode & 0o170000) || (mode & 0o170000) === (directory ? 0o040000 : 0o100000))
    check(directory ? size === 0 : !(attributes & 0x10))
    const parts = (directory ? path.slice(0, -1) : path).normalize('NFKC').split('/')
    let key = ''
    for (const [n, part] of parts.entries()) {
      check(part && !/[. ]$|[<>:"\\|?*]/u.test(part) && !/\p{C}/u.test(part))
      check(!/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/iu.test(part))
      key += `/${part.toUpperCase()}`
      const existing = names.get(key)
      check(existing !== 'file')
      if (n === parts.length - 1) {
        check(!existing || (directory && existing === 'implicit'))
        names.set(key, directory ? 'directory' : 'file')
      } else if (!existing) names.set(key, 'implicit')
    }
    if (manifest.identity.kind === 'apple') {
      check(path.startsWith(`${manifest.entry}/`))
      if (path.startsWith(`${manifest.entry}/Contents/MacOS/`) && parts.length === 4 && size) found = true
    } else if (path === manifest.entry && size) found = true
    const localExtra = offset + 30 + length
    const data = localExtra + zip.readUInt16LE(offset + 28)
    const next = data + compressed
    check(next <= limit)
    extras(zip.subarray(localExtra, data))
    const extraStart = central + 46 + length
    check(zip.readUInt16LE(central + 32) === 0)
    central = extraStart + zip.readUInt16LE(central + 30)
    check(central <= end)
    extras(zip.subarray(extraStart, central))
    const raw = zip.subarray(data, next)
    const bytes = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(1, size) })
    check(bytes.length === size && crc32(bytes) === crc)
    const descriptor = Boolean(flags & 8)
    const sizes = descriptor ? next + 4 : offset + 14
    if (descriptor)
      check(
        zip.readUInt32LE(next) === 0x08074b50 && zip.subarray(offset + 14, offset + 26).every((x) => x === 0),
      )
    check(
      zip.readUInt32LE(sizes) === crc &&
        zip.readUInt32LE(sizes + 4) === compressed &&
        zip.readUInt32LE(sizes + 8) === size,
    )
    offset = descriptor ? next + 16 : next
  }
  check(found && total === manifest.expandedBytes && offset === limit && central === end)
}
