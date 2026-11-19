import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  opendirSync,
  openSync,
  readSync,
  unlinkSync,
  write,
  writeSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import {
  createPrivateDirectorySync,
  createPrivateFileSync,
  hasPrivateDaclSync,
  renameWriteThrough,
  syncDirectory,
  windowsAppendPrivateFileSync,
  windowsOpenPrivateFileSync,
  windowsWritePrivateFile,
} from '@agnes/system-node'
import {
  pidExists,
  readLockOwner,
  releaseOwnerFileLock,
  takeOverOwnerFileLock,
} from '@agnes/system-node/owner-lock'

import type { UsageStorageAccount } from './usage-budget.js'
import { usageChainBytes, usageChainRow } from './usage-chain.js'

const windows = process.platform === 'win32' // guards-allow-platform: private usage journal primitives.
export const USAGE_SEGMENT_BYTES = 1024 * 1024
export const usageDigest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
export const usageFailure = (code: string): Error => Object.assign(new Error(code), { code })
export const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

/** Directory enumeration must not materialize the growing collection of derived page names. */
export async function* usageNames(directory: string, signal?: AbortSignal): AsyncGenerator<string> {
  const entries = opendirSync(directory)
  let yieldedAt = performance.now()
  try {
    for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
      signal?.throwIfAborted()
      yield entry.name
      if (performance.now() - yieldedAt >= 5) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        signal?.throwIfAborted()
        yieldedAt = performance.now()
      }
    }
  } finally {
    entries.closeSync()
  }
}

/** Trusted assembly supplies a physical absolute directory beneath its admitted private home. */
export async function usageDirectory(path: string): Promise<void> {
  if (!isAbsolute(path) || resolve(path) !== path) throw usageFailure('usageDirectoryUnsafe')
  const parent = dirname(path)
  try {
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw usageFailure('usageDirectoryUnsafe')
  } catch (error) {
    if (!isMissing(error)) throw error
    await usageDirectory(parent)
    createPrivateDirectorySync(path)
    await syncDirectory(parent)
  }
  // All ancestors must be real directories. Shared system ancestors need not be private.
  for (let cursor = path; ; cursor = dirname(cursor)) {
    const stat = lstatSync(cursor)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw usageFailure('usageDirectoryUnsafe')
    if (dirname(cursor) === cursor) break
  }
  if (!hasPrivateDaclSync(path)) throw usageFailure('usageDirectoryUnsafe')
}

function privateDescriptor(path: string, write = false): number {
  if (windows) {
    if (write) throw usageFailure('usagePrivateWriteUnsupported')
    try {
      return windowsOpenPrivateFileSync(path)
    } catch (error) {
      // The native reader refuses a file that is not private (DACL, links, reparse) as EACCES.
      if ((error as NodeJS.ErrnoException).code === 'EACCES') throw usageFailure('usageFileUnsafe')
      throw error
    }
  }
  const fd = openSync(path, (write ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw usageFailure('usageFileUnsafe')
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function readUsageFile(path: string, maximum = USAGE_SEGMENT_BYTES, durable = false): Buffer {
  let identity: { dev: bigint; ino: bigint; size: bigint } | undefined
  if (durable && windows) {
    // The admitted Windows reader is read-only and denies writable sharing. Close it before the
    // checked zero-byte append flush, then require the same file identity on the reopened reader.
    const reader = privateDescriptor(path)
    try {
      identity = fstatSync(reader, { bigint: true })
      if (identity.ino === 0n) throw usageFailure('usageFileChanged')
    } finally {
      closeSync(reader)
    }
    windowsAppendPrivateFileSync(path, Buffer.alloc(0), true)
  }
  const fd = privateDescriptor(path)
  try {
    if (identity) {
      const reopened = fstatSync(fd, { bigint: true })
      if (identity.dev !== reopened.dev || identity.ino !== reopened.ino || identity.size !== reopened.size)
        throw usageFailure('usageFileChanged')
    }
    const size = fstatSync(fd).size
    if (size > maximum) throw usageFailure('usageSegmentTooLarge')
    const bytes = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const n = readSync(fd, bytes, offset, size - offset, offset)
      if (!n) throw usageFailure('usageFileChanged')
      offset += n
    }
    // A complete line can outlive its writer before that writer's fsync. Reading is not a barrier.
    if (durable && !windows) fsyncSync(fd)
    return bytes
  } finally {
    closeSync(fd)
  }
}

async function truncateTail(path: string, bytes: Buffer): Promise<void> {
  if (windows) await windowsWritePrivateFile(path, bytes)
  else {
    const fd = privateDescriptor(path, true)
    try {
      ftruncateSync(fd, bytes.length)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
}

/** Borrow only the transferred slice until the admitted synchronous write has drained. */
export function usageByteView(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}
/**
 * `writing` runs once any of the bytes may have reached the file: after a successful append, or
 * when a failed append left the file length changed. An append refused before it wrote leaves
 * the length unchanged and does not run it.
 */
export async function appendUsageFile(path: string, bytes: Uint8Array, writing?: () => void): Promise<void> {
  if (windows) {
    const before = writing ? lstatSync(path).size : 0
    try {
      windowsAppendPrivateFileSync(path, usageByteView(bytes), true)
    } catch (error) {
      let after = -1
      try {
        after = lstatSync(path).size
      } catch {
        // An unknown length may already hold the bytes.
      }
      if (after !== before) writing?.()
      throw error
    }
    writing?.()
    return
  }
  const fd = privateDescriptor(path, true)
  try {
    const start = fstatSync(fd).size
    try {
      let offset = 0
      while (offset < bytes.length)
        offset += writeSync(fd, bytes, offset, bytes.length - offset, start + offset)
      fsyncSync(fd)
    } catch (error) {
      let after = -1
      try {
        after = fstatSync(fd).size
      } catch {
        // An unknown length may already hold the bytes.
      }
      if (after !== start) writing?.()
      throw error
    }
    writing?.()
  } finally {
    closeSync(fd)
  }
}

/** A POSIX journal tail admitted by `privateDescriptor`, held open by its single locked writer. */
type UsageWriter = { path: string; fd: number; dev: bigint; ino: bigint; mode: bigint; uid: bigint }

/**
 * Keeps the held descriptor only while the name still resolves, without following a final link,
 * to the same inode with one link and unchanged owner and mode. Any other answer closes it and
 * repeats the full open, so a replaced, linked or re-permissioned file fails exactly as a fresh
 * admission would. Returns the admitted writer and the current file length.
 */
function admitWriter(held: UsageWriter | undefined, path: string): { writer: UsageWriter; size: number } {
  if (held) {
    let kept = false
    try {
      const named = held.path === path ? lstatSync(path, { bigint: true }) : undefined
      kept =
        !!named?.isFile() &&
        named.nlink === 1n &&
        named.dev === held.dev &&
        named.ino === held.ino &&
        named.mode === held.mode &&
        named.uid === held.uid
      if (kept && named) return { writer: held, size: Number(named.size) }
    } finally {
      if (!kept) closeSync(held.fd)
    }
  }
  const fd = privateDescriptor(path, true)
  try {
    const stat = fstatSync(fd, { bigint: true })
    return {
      writer: { path, fd, dev: stat.dev, ino: stat.ino, mode: stat.mode, uid: stat.uid },
      size: Number(stat.size),
    }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

const writeAt = (fd: number, bytes: Uint8Array, offset: number, length: number, position: number) =>
  new Promise<number>((resolve, reject) =>
    write(fd, bytes, offset, length, position, (error, written) =>
      error ? reject(error) : resolve(written),
    ),
  )
const syncDescriptor = (fd: number) =>
  new Promise<void>((resolve, reject) => fsync(fd, (error) => (error ? reject(error) : resolve())))

/**
 * The same append and barrier as `appendUsageFile`, through an already admitted descriptor. The
 * write and fsync run off the event loop; the caller still resumes only after the barrier.
 */
async function appendAdmitted(fd: number, start: number, bytes: Uint8Array, writing?: () => void) {
  try {
    let offset = 0
    while (offset < bytes.length)
      offset += await writeAt(fd, bytes, offset, bytes.length - offset, start + offset)
    await syncDescriptor(fd)
  } catch (error) {
    let after = -1
    try {
      after = fstatSync(fd).size
    } catch {
      // An unknown length may already hold the bytes.
    }
    if (after !== start) writing?.()
    throw error
  }
  writing?.()
}

export type UsageFileIdentity = Readonly<{ dev: bigint; ino: bigint }>
export async function createUsageFile(
  path: string,
  created?: (identity: UsageFileIdentity) => void,
): Promise<void> {
  const fd = createPrivateFileSync(path)
  try {
    fsyncSync(fd)
    if (created) {
      const stat = fstatSync(fd, { bigint: true })
      created(Object.freeze({ dev: stat.dev, ino: stat.ino }))
    }
  } finally {
    closeSync(fd)
  }
  await syncDirectory(dirname(path))
}

/** Remove only this operation's completed creation, never an unknown or nonempty file. */
export async function removeEmptyUsageFile(path: string, identity: UsageFileIdentity): Promise<void> {
  const fd = privateDescriptor(path)
  try {
    const stat = fstatSync(fd, { bigint: true })
    const named = lstatSync(path, { bigint: true })
    if (
      identity.ino === 0n ||
      stat.dev !== identity.dev ||
      stat.ino !== identity.ino ||
      stat.size !== 0n ||
      named.dev !== identity.dev ||
      named.ino !== identity.ino ||
      named.size !== 0n
    )
      throw usageFailure('usageFileChanged')
  } finally {
    closeSync(fd)
  }
  unlinkSync(path)
  await syncDirectory(dirname(path))
}

/** One writer across processes. Dead-owner recovery never removes an observed live owner. */
export async function lockUsageDirectory(
  directory: string,
  account?: UsageStorageAccount,
): Promise<() => void> {
  const path = join(directory, 'writer.lock'),
    token = randomUUID(),
    bytes = Buffer.from(JSON.stringify({ pid: process.pid, token }))
  for (let attempt = 0; attempt < 2; attempt++) {
    account?.reserve(bytes.length, true)
    let created = false
    try {
      const fd = createPrivateFileSync(path)
      created = true
      try {
        let offset = 0
        while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      await syncDirectory(directory)
      return () => releaseOwnerFileLock(path, token)
    } catch (error) {
      if (created) account?.quarantine()
      else account?.release(bytes.length)
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      readUsageFile(path, 4096)
      const owner = readLockOwner(path)
      if (!owner || pidExists(owner.pid)) throw usageFailure('usageWriterBusy')
      takeOverOwnerFileLock(path, owner.token)
    }
  }
  throw usageFailure('usageWriterBusy')
}

export type UsageLocation = { file: string; offset: number; length: number }
/** Bounded segment I/O; consumers retain only their rebuildable identity/offset indexes. */
export class UsageSegments {
  private files: string[] = []
  private size = 0
  private poisoned = false
  private writer: UsageWriter | undefined
  constructor(
    private directory: string,
    readonly prefix: string,
    private maximumLine: number,
    private reserve: (bytes: number, control: boolean) => void,
    private control = false,
    private signal?: AbortSignal,
  ) {}

  async recover(consume: (bytes: Buffer, location: UsageLocation) => Promise<void>): Promise<void> {
    this.signal?.throwIfAborted()
    const expression = new RegExp(`^${this.prefix}-v1-[0-9]{10}\\.jsonl$`)
    const names: string[] = []
    for await (const name of usageNames(this.directory, this.signal)) {
      if (name.startsWith(`${this.prefix}-`) && name.endsWith('.jsonl') && !expression.test(name))
        throw usageFailure('usageFormatUnsupported')
      if (expression.test(name)) names.push(name)
    }
    this.files = names.sort()
    for (const [i, name] of this.files.entries()) {
      this.signal?.throwIfAborted()
      const file = join(this.directory, name)
      const bytes = readUsageFile(file, USAGE_SEGMENT_BYTES, true)
      const end = bytes.lastIndexOf(10) + 1
      if (end !== bytes.length) {
        if (i !== this.files.length - 1) throw usageFailure('usageJournalCorrupt')
        // Windows snapshot replacement briefly retains both the old segment and its private copy.
        if (windows) this.reserve(end, true)
        await truncateTail(file, bytes.subarray(0, end))
      }
      let offset = 0,
        yieldedAt = performance.now()
      while (offset < end) {
        this.signal?.throwIfAborted()
        const next = bytes.indexOf(10, offset) + 1
        if (next - offset > this.maximumLine) throw usageFailure('usageRecordTooLarge')
        await consume(bytes.subarray(offset, next), { file, offset, length: next - offset })
        offset = next
        if (performance.now() - yieldedAt >= 5) {
          await new Promise<void>((resolve) => setImmediate(resolve))
          yieldedAt = performance.now()
        }
      }
      this.size = end
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  /** Releases the held tail descriptor; the owner calls it after its serial work drained. */
  close(): void {
    const writer = this.writer
    this.writer = undefined
    if (writer) closeSync(writer.fd)
  }

  private release(file: string): void {
    if (this.writer?.path === file) this.close()
  }

  async remove(file: string): Promise<void> {
    this.release(file)
    await removeUsageFile(file)
    this.files = this.files.filter((name) => join(this.directory, name) !== file)
    const last = this.files.at(-1)
    this.size = last ? readUsageFile(join(this.directory, last)).length : 0
  }

  /** Canonical derived bytes only; preparation and acceptance journals never call this. */
  async rewrite(file: string, bytes: Uint8Array, writing?: () => void): Promise<void> {
    this.signal?.throwIfAborted()
    if (
      this.prefix !== 'records' ||
      !this.files.some((name) => join(this.directory, name) === file) ||
      bytes.length > USAGE_SEGMENT_BYTES
    )
      throw usageFailure('usageRewriteInvalid')
    this.reserve(bytes.length, this.control)
    const temporary = join(this.directory, `.rewrite-${randomUUID()}`)
    let failure: unknown
    try {
      await createUsageFile(temporary)
      await appendUsageFile(temporary, bytes)
      this.signal?.throwIfAborted()
      writing?.()
      this.release(file)
      await renameWriteThrough(temporary, file)
      if (this.files.at(-1) === file.slice(this.directory.length + 1)) this.size = bytes.length
    } catch (error) {
      failure = error
    }
    try {
      await removeUsageFile(temporary)
    } catch (error) {
      if (!isMissing(error))
        failure = failure ? new AggregateError([failure, error], 'usageRewriteCleanupFailed') : error
    }
    if (failure) {
      this.poisoned = true
      throw failure
    }
  }

  async append(bytes: Uint8Array, writing?: () => void): Promise<UsageLocation> {
    this.signal?.throwIfAborted()
    if (!bytes.length || bytes.length > this.maximumLine || bytes[bytes.length - 1] !== 10)
      throw usageFailure('usageRecordTooLarge')
    if (this.poisoned) throw usageFailure('storageBlocked')
    this.reserve(bytes.length, this.control)
    if (!this.files.length || this.size + bytes.length > USAGE_SEGMENT_BYTES) {
      const last = this.files.at(-1)
      const number = last ? Number(last.slice(-16, -6)) + 1 : 1
      const name = `${this.prefix}-v1-${String(number).padStart(10, '0')}.jsonl`
      await createUsageFile(join(this.directory, name))
      this.files.push(name)
      this.size = 0
    }
    this.signal?.throwIfAborted()
    const last = this.files.at(-1)
    if (!last) throw usageFailure('usageJournalCorrupt')
    const location = {
      file: join(this.directory, last),
      offset: this.size,
      length: bytes.length,
    }
    try {
      if (windows) await appendUsageFile(location.file, bytes, writing)
      else {
        const held = this.writer
        this.writer = undefined
        const { writer, size } = admitWriter(held, location.file)
        this.writer = writer
        await appendAdmitted(writer.fd, size, bytes, writing)
      }
    } catch (error) {
      this.poisoned = true
      this.close()
      throw error
    }
    this.size += bytes.length
    this.signal?.throwIfAborted()
    return location
  }

  /** Predict the next immutable append location while the owning store holds its serial queue. */
  nextLocation(bytes: Uint8Array): UsageLocation {
    const last = this.files.at(-1)
    if (last && this.size + bytes.length <= USAGE_SEGMENT_BYTES)
      return { file: join(this.directory, last), offset: this.size, length: bytes.length }
    const number = last ? Number(last.slice(-16, -6)) + 1 : 1
    return {
      file: join(this.directory, `${this.prefix}-v1-${String(number).padStart(10, '0')}.jsonl`),
      offset: 0,
      length: bytes.length,
    }
  }
}

export function readUsageLocation(location: UsageLocation): Uint8Array {
  const fd = privateDescriptor(location.file)
  try {
    const bytes = new Uint8Array(location.length)
    let offset = 0
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, location.offset + offset)
      if (!n) throw usageFailure('usageFileChanged')
      offset += n
    }
    return bytes
  } finally {
    closeSync(fd)
  }
}

export async function removeUsageFile(path: string): Promise<void> {
  await removeUsageFiles([path])
}

/** One directory barrier for a bounded group of already-private disposable files. */
export async function removeUsageFiles(paths: readonly string[], durable = true): Promise<void> {
  for (const path of paths) {
    const fd = privateDescriptor(path)
    closeSync(fd)
    unlinkSync(path)
  }
  if (durable && paths[0]) await syncDirectory(dirname(paths[0]))
}

export type UsagePreparationCheckpoint = Readonly<{
  namespace: string
  journalId: string
  sequence: number
  digest: string
}>
export interface UsagePreparationWitness {
  /** Durable owner/home namespace; the witness is outside the disposable projection directory. */
  namespace: string
  /** null attests first-ever enrollment, not simply an absent witness file. Missing prior proof must throw. */
  read(signal: AbortSignal): Promise<UsagePreparationCheckpoint | null>
  commit(checkpoint: UsagePreparationCheckpoint, signal: AbortSignal): Promise<void>
}

/** A separate hash-chained preparation log; its enrolled prefix must survive every rebuild. */
export class UsagePreparationJournal {
  private sequence = 0
  private digest = '0'.repeat(64)
  private journalId = ''
  constructor(
    private segments: UsageSegments,
    private witness: UsagePreparationWitness,
    private signal: AbortSignal,
  ) {}

  async recover(consume: (value: unknown, sequence: number) => Promise<void>): Promise<void> {
    const expected = await this.witness.read(this.signal)
    this.signal.throwIfAborted()
    if (expected === undefined || !this.witness.namespace || this.witness.namespace.length > 256)
      throw usageFailure('replayWindowUnknown')
    let matched = false
    await this.segments.recover(async (bytes) => {
      let row: { version: number; sequence: number; previous: string; payload: unknown }
      try {
        row = usageChainRow(JSON.parse(bytes.toString('utf8')), this.sequence + 1, this.digest)
      } catch {
        throw usageFailure('replayWindowUnknown')
      }
      this.sequence = row.sequence
      this.digest = usageDigest(bytes)
      if (this.sequence === 1) {
        const header = row.payload as { namespace: string; journalId: string; kind: string }
        if (
          !header ||
          Object.keys(header).sort().join() !== 'journalId,kind,namespace' ||
          header.kind !== 'enrollment' ||
          header.namespace !== this.witness.namespace ||
          !/^[0-9a-f-]{36}$/.test(header.journalId)
        )
          throw usageFailure('replayWindowUnknown')
        this.journalId = header.journalId
      } else await consume(row.payload, this.sequence)
      if (expected?.sequence === this.sequence)
        matched =
          expected.namespace === this.witness.namespace &&
          expected.journalId === this.journalId &&
          expected.digest === this.digest
    })
    if ((expected && !matched) || (!expected && this.sequence > 1)) throw usageFailure('replayWindowUnknown')
    if (!this.sequence) {
      if (expected) throw usageFailure('replayWindowUnknown')
      this.journalId = randomUUID()
      await this.append({ kind: 'enrollment', namespace: this.witness.namespace, journalId: this.journalId })
    }
    await this.enroll()
  }

  async append(payload: unknown, writing?: () => void): Promise<void> {
    const bytes = usageChainBytes(payload, this.sequence + 1, this.digest)
    await this.segments.append(bytes, writing)
    this.sequence++
    this.digest = usageDigest(bytes)
  }

  close(): void {
    this.segments.close()
  }

  checkpoint(): UsagePreparationCheckpoint {
    return {
      namespace: this.witness.namespace,
      journalId: this.journalId,
      sequence: this.sequence,
      digest: this.digest,
    }
  }

  async enroll(): Promise<void> {
    this.signal.throwIfAborted()
    await this.witness.commit(
      {
        namespace: this.witness.namespace,
        journalId: this.journalId,
        sequence: this.sequence,
        digest: this.digest,
      },
      this.signal,
    )
    this.signal.throwIfAborted()
  }
}
