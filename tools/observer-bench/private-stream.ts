import fs from 'node:fs'
import { dirname } from 'node:path'

const original = {
  openSync: fs.openSync,
  closeSync: fs.closeSync,
  readSync: fs.readSync,
  lstatSync: fs.lstatSync,
  fstatSync: fs.fstatSync,
}
export type StreamIO = {
  openSync(path: string, flags: string): number
  closeSync(fd: number): void
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number): number
  lstatSync(path: string): fs.Stats
  fstatSync(fd: number): fs.Stats
}
type Options = {
  path: string
  maxBytes: number
  maxRecordBytes: number
  expected?: { dev: string; ino: string }
  maxRecords?: number
}
class Invalid extends Error {}
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Invalid(reason)
}
function same(a: fs.Stats, b: fs.Stats) {
  return a.dev === b.dev && a.ino === b.ino
}
/** One cursor, caller-owned <=64KiB buffer. Partial LF records are re-read, never retained. */
export class PrivateTail {
  private fd: number | undefined
  private identity: fs.Stats | undefined
  private offset = 0
  private tick = 0
  private generation: string | undefined
  private pid: number | undefined
  private prior = ''
  private footer = false
  private failure: string | null = null
  constructor(
    readonly options: Options,
    private readonly io: StreamIO = original,
  ) {
    if (
      !Number.isSafeInteger(options.maxBytes) ||
      options.maxBytes < 1 ||
      options.maxBytes > 67108864 ||
      !Number.isSafeInteger(options.maxRecordBytes) ||
      options.maxRecordBytes < 1 ||
      options.maxRecordBytes > 65536 ||
      !Number.isSafeInteger(options.maxRecords ?? 65536) ||
      (options.maxRecords ?? 65536) < 1 ||
      (options.maxRecords ?? 65536) > 65536 ||
      (options.expected && (!/^\d+$/.test(options.expected.dev) || !/^\d+$/.test(options.expected.ino)))
    )
      this.failure = 'reader-options-bound'
  }
  private safe(s: fs.Stats) {
    return (
      s.isFile() &&
      s.nlink === 1 &&
      (!process.getuid || (s.uid === process.getuid() && (s.mode & 0o077) === 0))
    )
  }
  private named() {
    let found: fs.Stats | undefined
    for (const path of [`${this.options.path}.pending`, this.options.path]) {
      try {
        const s = this.io.lstatSync(path)
        check(this.safe(s), 'unsafe-file')
        if (this.identity) check(same(s, this.identity), 'path-identity')
        found = s
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
    }
    check(found, 'missing-file')
    return found
  }
  private owned() {
    const fd = this.fd
    if (fd === undefined) return undefined
    try {
      if (this.identity && same(this.io.fstatSync(fd), this.identity)) return fd
    } catch {
      /* Unknown FD is never authority to close. */
    }
    this.fd = undefined
    this.failure ??= 'descriptor-identity'
    return undefined
  }
  private open() {
    check(!this.failure, 'invalidated-reader')
    const parent = this.io.lstatSync(dirname(this.options.path))
    check(
      parent.isDirectory() &&
        (!process.getuid || (parent.uid === process.getuid() && (parent.mode & 0o077) === 0)),
      'unsafe-directory',
    )
    if (this.fd === undefined) {
      const s = this.named()
      let path = `${this.options.path}.pending`
      try {
        this.io.lstatSync(path)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
        path = this.options.path
      }
      this.fd = this.io.openSync(path, 'r')
      const current = this.io.fstatSync(this.fd)
      this.identity = current
      check(same(s, current), 'admission-identity')
      if (this.options.expected)
        check(
          String(current.dev) === this.options.expected.dev &&
            String(current.ino) === this.options.expected.ino,
          'expected-identity',
        )
    }
    check(this.owned() !== undefined, 'descriptor-identity')
    const named = this.named()
    const s = this.io.fstatSync(this.fd as number)
    check(
      same(s, named) && this.safe(s) && s.size >= this.offset && s.size <= this.options.maxBytes,
      'file-bound-or-change',
    )
    return s
  }
  scan(
    buffer: Buffer,
    consume: (row: Record<string, unknown>, position: { offset: number; end: number }) => void,
    budget = 65536,
    cut = Infinity,
    maxRows = 65536,
  ) {
    let bytes = 0,
      rows = 0
    try {
      check(
        buffer.length > 0 &&
          buffer.length <= 65536 &&
          Number.isSafeInteger(budget) &&
          budget > 0 &&
          budget <= 262144 &&
          Number.isSafeInteger(maxRows) &&
          maxRows > 0 &&
          maxRows <= 65536 &&
          (cut === Infinity || (Number.isSafeInteger(cut) && cut >= 0)),
        'parser-buffer-bound',
      )
      const s = this.open(),
        length = Math.min(buffer.length, budget, s.size - this.offset, cut - this.offset)
      if (length <= 0) return { status: 'ok', bytes, rows, reason: null }
      check(!this.footer, 'trailing-data')
      bytes = this.io.readSync(this.fd as number, buffer, 0, length, this.offset)
      check(Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= length, 'invalid-read')
      let start = 0
      for (let i = 0; i < bytes; i++)
        if (buffer[i] === 10) {
          check(i - start + 1 <= this.options.maxRecordBytes && i > start, 'record-bound')
          const value: unknown = JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(start, i)),
          )
          check(value && typeof value === 'object' && !Array.isArray(value), 'invalid-record')
          const row = value as Record<string, unknown>
          check(
            this.tick < (this.options.maxRecords ?? 65536) &&
              row.tick === this.tick &&
              row.lostRecords === 0 &&
              !this.footer,
            'sequence-or-loss',
          )
          check(
            Number.isSafeInteger(row.pid) &&
              (row.pid as number) > 0 &&
              typeof row.generation === 'string' &&
              row.generation.length > 0 &&
              row.generation.length <= 256,
            'record-identity',
          )
          if (this.tick === 0) {
            check(row.kind === 'start', 'missing-start')
            this.pid = row.pid as number
            this.generation = row.generation
          } else
            check(
              row.pid === this.pid &&
                row.generation === this.generation &&
                ['sample', 'final', 'footer'].includes(String(row.kind)),
              'record-identity-or-kind',
            )
          if (this.prior === 'final') check(row.kind === 'footer', 'missing-footer')
          if (row.kind === 'footer') {
            check(
              this.prior === 'final' && row.coverage === 'measured' && row.records === this.tick,
              'invalid-footer',
            )
            this.footer = true
          }
          const position = { offset: this.offset, end: this.offset + i - start + 1 }
          this.offset = position.end
          this.tick++
          this.prior = String(row.kind)
          rows++
          consume(row, position)
          start = i + 1
          if (rows >= maxRows) break
        }
      if (rows < maxRows) check(bytes - start < this.options.maxRecordBytes, 'record-bound')
      return { status: 'ok', bytes, rows, reason: null }
    } catch (e) {
      this.failure ??= e instanceof Invalid ? e.message : 'stream-io-or-json'
      this.close()
      return { status: 'unverified', bytes, rows, reason: this.failure }
    }
  }
  size() {
    try {
      return this.open().size
    } catch {
      this.failure ??= 'stream-io'
      this.close()
      return undefined
    }
  }
  identityKey() {
    return this.identity ? { dev: String(this.identity.dev), ino: String(this.identity.ino) } : undefined
  }
  cursor() {
    return this.offset
  }
  sealed() {
    try {
      if (this.failure || !this.footer) return false
      const s = this.open()
      const p = this.io.lstatSync(this.options.path)
      return same(s, p) && this.safe(p) && this.offset === s.size
    } catch {
      return false
    }
  }
  close() {
    const fd = this.owned()
    this.fd = undefined
    if (fd !== undefined)
      try {
        this.io.closeSync(fd)
      } catch {
        this.failure ??= 'reader-close'
      }
  }
  status() {
    return { status: this.failure ? 'unverified' : 'ok', reason: this.failure }
  }
}
