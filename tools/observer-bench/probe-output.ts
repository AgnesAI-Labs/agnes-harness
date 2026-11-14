import fs from 'node:fs'
import { dirname } from 'node:path'

// Capture values before installWriteProbe mutates Node's filesystem exports.
const originals = {
  openSync: fs.openSync,
  writeSync: fs.writeSync,
  closeSync: fs.closeSync,
  fstatSync: fs.fstatSync,
  lstatSync: fs.lstatSync,
  renameSync: fs.renameSync,
}
type SyncFs = {
  openSync(path: string, flags: string, mode: number): number
  writeSync(fd: number, bytes: Uint8Array, offset: number, length: number): number
  closeSync(fd: number): void
  fstatSync(fd: number): fs.Stats
  lstatSync(path: string): fs.Stats
  renameSync(from: string, to: string): void
}
type Row = { pid: number; generation: string; kind: string; tick: number; lostRecords: number }
const limits = { maxRecordBytes: 65536, maxRecords: 65536, maxBytes: 64 * 1024 * 1024 }

/** One FD, no queued writes. Only a successful close publishes .jsonl; .pending is never evidence. */
export class ProbeOutput {
  private fd: number | undefined
  private identity: fs.Stats
  private records = 0
  private bytes = 0
  private failed = false
  private closed = false
  private published = false
  private final = false
  private readonly pending: string
  constructor(
    private readonly path: string,
    private readonly pid: number,
    private readonly generation: string,
    private readonly io: SyncFs = originals,
    private readonly bounds = limits,
  ) {
    this.pending = `${path}.pending`
    for (const value of Object.values(bounds))
      if (!Number.isSafeInteger(value) || value < 1) throw new Error('invalid probe bound')
    const parent = io.lstatSync(dirname(path))
    if (
      !parent.isDirectory() ||
      (process.getuid && (parent.uid !== process.getuid() || (parent.mode & 0o077) !== 0))
    )
      throw new Error('unsafe probe directory')
    this.assertAbsent()
    this.fd = io.openSync(this.pending, 'wx', 0o600)
    try {
      this.identity = io.fstatSync(this.fd)
      this.assertIdentity()
    } catch (error) {
      try {
        io.closeSync(this.fd)
      } catch {
        /* The owning process still closes its FD at exit. */
      }
      this.fd = undefined
      throw error
    }
  }
  private assertAbsent() {
    try {
      this.io.lstatSync(this.path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    throw new Error('probe output already exists')
  }
  private assertIdentity() {
    const stat = this.io.lstatSync(this.pending)
    const descriptor = this.fd === undefined ? stat : this.io.fstatSync(this.fd)
    if (
      descriptor.dev !== this.identity.dev ||
      descriptor.ino !== this.identity.ino ||
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.dev !== this.identity.dev ||
      stat.ino !== this.identity.ino ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
    )
      throw new Error('probe identity changed')
  }
  invalidate(): void {
    this.failed = true
  }
  private emit(row: unknown, footer = false) {
    const bytes = Buffer.from(`${JSON.stringify(row)}\n`)
    if (
      bytes.length > this.bounds.maxRecordBytes ||
      this.records >= this.bounds.maxRecords - (footer ? 0 : 1) ||
      this.bytes + bytes.length + (footer ? 0 : this.bounds.maxRecordBytes) > this.bounds.maxBytes
    )
      throw new Error('probe output bound exceeded')
    if (this.fd === undefined) throw new Error('probe closed')
    for (let offset = 0; offset < bytes.length; ) {
      const written = this.io.writeSync(this.fd, bytes, offset, bytes.length - offset)
      if (!Number.isSafeInteger(written) || written <= 0 || written > bytes.length - offset)
        throw new Error('probe write made invalid progress')
      offset += written
      this.bytes += written
    }
    this.records++
  }
  write(row: Row): boolean {
    if (this.closed || this.failed) return false
    try {
      if (
        row.pid !== this.pid ||
        row.generation !== this.generation ||
        row.tick !== this.records ||
        row.lostRecords !== 0 ||
        this.final ||
        (this.records === 0 ? row.kind !== 'start' : row.kind !== 'sample' && row.kind !== 'final')
      )
        throw new Error('invalid probe sequence')
      this.assertIdentity()
      this.emit(row)
      this.final = row.kind === 'final'
      return true
    } catch {
      this.failed = true
      return false
    }
  }
  finish(row: Row): boolean {
    if (this.closed) return this.published
    try {
      if (row.kind !== 'final' || !this.write(row)) throw new Error('probe final unavailable')
      this.emit(
        {
          pid: this.pid,
          generation: this.generation,
          kind: 'footer',
          tick: this.records,
          lostRecords: 0,
          records: this.records,
          coverage: 'measured',
          scope: 'last Node probe observation only',
        },
        true,
      )
      this.assertIdentity()
      const fd = this.fd as number
      this.fd = undefined // A failed close has unknown state; never retry a possibly reused descriptor.
      this.io.closeSync(fd)
      this.assertIdentity()
      this.assertAbsent()
      this.io.renameSync(this.pending, this.path)
      this.published = true
    } catch {
      this.failed = true
    } finally {
      this.closed = true
      if (this.fd !== undefined) {
        const fd = this.fd
        this.fd = undefined
        try {
          this.io.closeSync(fd)
        } catch {
          this.failed = true
        }
      }
    }
    return this.published
  }
  coverage() {
    return {
      status: this.published && !this.failed ? 'measured' : 'unverified',
      records: this.records,
      bytes: this.bytes,
    }
  }
}
