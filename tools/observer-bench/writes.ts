import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Diagnostic subset only. Successful wrapper counts can never pass the complete write gate. */
export function installWriteProbe(root: string) {
  const originals = {
    openSync: fs.openSync,
    closeSync: fs.closeSync,
    writeSync: fs.writeSync,
    writeFileSync: fs.writeFileSync,
    appendFileSync: fs.appendFileSync,
    copyFileSync: fs.copyFileSync,
    renameSync: fs.renameSync,
  }
  const descriptors = new Set<number>()
  let droppedDescriptors = 0,
    metadataGaps = 0
  let logicalBytes = 0,
    copies = 0,
    renames = 0,
    errors = 0
  const absoluteRoot = resolve(root)
  const matches = (path: unknown): boolean => {
    if (typeof path === 'number') return descriptors.has(path)
    if (!(typeof path === 'string' || Buffer.isBuffer(path) || path instanceof URL)) return false
    const file = path instanceof URL ? fileURLToPath(path) : String(path)
    const rel = relative(absoluteRoot, resolve(file))
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  }
  fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
    const fd = originals.openSync(...args)
    if (matches(args[0])) {
      if (descriptors.size < 64) descriptors.add(fd)
      else droppedDescriptors++
    }
    return fd
  }) as typeof fs.openSync
  fs.closeSync = ((fd: number) => {
    originals.closeSync(fd)
    descriptors.delete(fd)
  }) as typeof fs.closeSync
  fs.writeSync = ((...args: unknown[]) => {
    try {
      const written: number = Reflect.apply(originals.writeSync, fs, args)
      if (matches(args[0])) logicalBytes += written
      return written
    } catch (error) {
      if (matches(args[0])) errors++
      throw error
    }
  }) as typeof fs.writeSync
  function highWrite(name: 'writeFileSync' | 'appendFileSync') {
    return ((...args: unknown[]) => {
      const before = logicalBytes
      try {
        Reflect.apply(originals[name], fs, args)
        if (matches(args[0]) && logicalBytes === before) {
          const options = args[2] as BufferEncoding | { encoding?: BufferEncoding } | undefined
          const encoding = typeof options === 'string' ? options : (options?.encoding ?? 'utf8')
          logicalBytes +=
            typeof args[1] === 'string'
              ? Buffer.byteLength(args[1], encoding)
              : (args[1] as ArrayBufferView).byteLength
        }
      } catch (error) {
        if (matches(args[0]) && logicalBytes === before) errors++
        throw error
      }
    }) as typeof fs.writeFileSync
  }
  fs.writeFileSync = highWrite('writeFileSync')
  fs.appendFileSync = highWrite('appendFileSync')
  fs.copyFileSync = ((...args: Parameters<typeof fs.copyFileSync>) => {
    originals.copyFileSync(...args)
    if (matches(args[1])) {
      copies++
      try {
        logicalBytes += fs.statSync(args[1]).size
      } catch {
        metadataGaps++
      }
    }
  }) as typeof fs.copyFileSync
  fs.renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
    originals.renameSync(...args)
    if (matches(args[0]) || matches(args[1])) renames++
  }) as typeof fs.renameSync
  syncBuiltinESMExports()
  return {
    snapshot: () => ({
      logicalBytes,
      trackedDescriptors: descriptors.size,
      droppedDescriptors,
      metadataGaps,
      copies,
      renames,
      errors,
      status: 'unverified' as const,
      gaps: [
        'native SQLite/VFS, mmap and filesystem metadata writes not observed',
        'asynchronous filesystem writes and untracked descriptors not observed',
        'path scope is lexical; symlink targets are not proven',
      ],
    }),
    restore() {
      Object.assign(fs, originals)
      syncBuiltinESMExports()
    },
  }
}
