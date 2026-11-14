import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { homedir } from 'node:os' // guards-allow-platform: benchmark runtime provenance is filtered before publication.
import type { RuntimeFacts } from './host-evidence-parse.js'

const original = {
  openSync: fs.openSync,
  readSync: fs.readSync,
  closeSync: fs.closeSync,
  fstatSync: fs.fstatSync,
  statSync: fs.statSync,
}
/** Bounded streaming hash. Unknown descriptor state blocks further identity operations in this run. */
export class RuntimeIdentity {
  private blocked = false
  read(): RuntimeFacts {
    if (this.blocked) throw new Error('runtime-identity-unavailable')
    let fd: number | undefined, identity: fs.Stats | undefined
    let value: RuntimeFacts | undefined
    try {
      const execPath = process.execPath,
        named = original.statSync(execPath)
      fd = original.openSync(execPath, 'r')
      const current = original.fstatSync(fd)
      identity = current
      if (
        !current.isFile() ||
        current.dev !== named.dev ||
        current.ino !== named.ino ||
        current.size < 1 ||
        current.size > 1073741824
      )
        throw new Error('runtime-bound')
      const hash = createHash('sha256'),
        buffer = Buffer.alloc(65536)
      let offset = 0
      while (offset < current.size) {
        const n = original.readSync(fd, buffer, 0, Math.min(buffer.length, current.size - offset), offset)
        if (n <= 0) throw new Error('runtime-read')
        hash.update(buffer.subarray(0, n))
        offset += n
      }
      const after = original.fstatSync(fd),
        namedAfter = original.statSync(execPath)
      if (
        after.dev !== current.dev ||
        after.ino !== current.ino ||
        after.size !== current.size ||
        after.mtimeMs !== current.mtimeMs ||
        namedAfter.dev !== current.dev ||
        namedAfter.ino !== current.ino ||
        namedAfter.size !== current.size ||
        namedAfter.mtimeMs !== current.mtimeMs
      )
        throw new Error('runtime-changed')
      value = { version: process.version, execPath, sha256: hash.digest('hex'), home: homedir() }
    } catch {
      this.blocked = true
    } finally {
      if (fd !== undefined) {
        const number = fd
        fd = undefined
        try {
          const current = original.fstatSync(number)
          if (!identity || current.dev !== identity.dev || current.ino !== identity.ino) this.blocked = true
          else original.closeSync(number)
        } catch {
          this.blocked = true
        }
      }
    }
    if (this.blocked || !value) throw new Error('runtime-identity-unavailable')
    return value
  }
}
