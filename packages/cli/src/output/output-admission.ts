import { fstatSync, WriteStream } from 'node:fs'
import type { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { tryWriteSocketNonBlocking } from '@agnes/system-node'
import { CommandError } from '../errors.js'
import { nativePending, tryPhysicalDiagnostic } from './fd-output.js'
import { FdWriter } from './fd-writer.js'
import { type DiagnosticWriteMethods, outputEndpoint, trustsDiagnosticStream } from './stream-endpoint.js'

type Stream = NodeJS.WritableStream
type Done = (error?: Error | null) => void

class StreamTracker {
  private readonly writes = new Set<Done>()
  stalled = 0
  private awaitingError = 0
  constructor(private readonly stream: Stream) {
    stream.on('error', this.onEnd)
    stream.on('close', this.onEnd)
  }

  private onEnd = () => {
    this.awaitingError = 0
    for (const finish of this.writes) finish()
    this.cleanup()
  }

  private cleanup() {
    if (this.writes.size || this.awaitingError || trackers.get(this.stream) !== this) return
    this.stream.off('error', this.onEnd)
    this.stream.off('close', this.onEnd)
    this.stream.off('open', this.onEnd)
    trackers.delete(this.stream)
  }

  observe(signal: AbortSignal, write?: (done: Done) => void) {
    if (this.stalled) return
    if (!write && !this.writes.size) this.stream.once('open', this.onEnd)
    return new Promise<void>((resolve) => {
      let timedOut = signal.aborted
      if (timedOut) this.stalled++
      const onTimeout = () => {
        timedOut = true
        this.stalled++
      }
      const finish: Done = (error) => {
        if (!this.writes.delete(finish)) return
        signal.removeEventListener('abort', onTimeout)
        if (timedOut) this.stalled--
        resolve()
        if (error) {
          // Node can emit 'error' after an asynchronous _destroy, well after
          // the failed write callback and even after the command's deadline.
          this.awaitingError++
          setImmediate(() => {
            const w = this.stream as Writable & { _writableState?: { errorEmitted?: boolean } }
            if (this.awaitingError && (!w.errored || w.closed || w._writableState?.errorEmitted)) {
              this.awaitingError--
              this.cleanup()
            }
          })
        }
        this.cleanup()
      }
      this.writes.add(finish)
      if (!timedOut) signal.addEventListener('abort', onTimeout, { once: true })
      try {
        write?.(finish)
      } catch {
        finish()
      }
    })
  }
}
const trackers = new WeakMap<Stream, StreamTracker>()
function observe(stream: Stream, signal: AbortSignal, operation?: (done: Done) => void) {
  const tracker = trackers.get(stream) ?? new StreamTracker(stream)
  trackers.set(stream, tracker)
  return tracker.observe(signal, operation)
}

async function send(fd: number, line: Buffer, signal: AbortSignal, socket: boolean, file?: WriteStream) {
  if (signal.aborted) return
  let writer: FdWriter | undefined
  const cancel = () => writer?.close(true)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    for (let offset = 0; offset < line.length && !signal.aborted; ) {
      let count: number
      if (socket) {
        try {
          count = tryWriteSocketNonBlocking(fd, line, offset, line.length - offset)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'E_SYSTEM_NATIVE_UNAVAILABLE') throw error
          socket = false
          continue
        }
      } else {
        writer ??= new FdWriter(fd, 'diagnostic', () => {})
        count = await writer.write(line.subarray(offset))
      }
      offset += count
      if (file) file.bytesWritten += count
      if (!count) await delay(10, undefined, { signal })
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    writer?.close()
  }
}

async function deliver(stream: Stream, line: string, signal: AbortSignal, methods?: DiagnosticWriteMethods) {
  // A source write can finish before any downstream writes (or errors), and a
  // Transform may retain data across unpipe. Never inject into an explicit pipe.
  if ((stream as { _readableState?: { pipes?: Stream[] } })._readableState?.pipes?.length) return
  const writable = stream as Writable
  if (writable.destroyed || writable.writableEnded) return
  let dest = outputEndpoint(stream)
  if (dest === 'opening') {
    // The caller's deadline does not settle a kernel open or own its late error.
    const file = stream as WriteStream
    const written = file.bytesWritten
    const busy = file.writableLength > 0
    await observe(stream, signal)
    if (
      signal.aborted ||
      file.destroyed ||
      file.writableEnded ||
      file.writableFinished ||
      busy ||
      file.writableLength ||
      file.bytesWritten !== written
    )
      return
    dest = outputEndpoint(stream)
    methods = undefined // A previously unidentified device never receives raw bytes.
  }
  if (dest === 'skip' || dest === 'opening') return
  const stat = dest && fstatSync(dest.fd, { bigint: true })
  if (!dest || !stat || stat.isFile()) {
    // Regular files retain their own encoding, order, bytesWritten and finish.
    // Independent custom Writables own any subsequent manual forwarding.
    return observe(stream, signal, (done) => stream.write(line, done))
  }
  if (!dest.direct || !methods) return
  while (!signal.aborted && !writable.destroyed && !writable.writableEnded) {
    if (
      !trustsDiagnosticStream(writable, methods) ||
      writable.writableCorked ||
      writable.writableLength ||
      nativePending(stream)
    )
      return
    const fd = dest.fd
    const turn = tryPhysicalDiagnostic(fd, stat, () =>
      send(
        fd,
        Buffer.from(line),
        signal,
        stat.isSocket(),
        stream instanceof WriteStream ? stream : undefined,
      ),
    )
    if (turn) return turn
    await delay(5, undefined, { signal })
  }
}

export async function reportOutputAdmissionFailure(
  error: unknown,
  stream: Stream,
  methods?: DiagnosticWriteMethods,
) {
  if (!(error instanceof CommandError)) throw error
  const abort = new AbortController()
  const deadline = Promise.withResolvers<void>()
  const timer = setTimeout(() => {
    abort.abort()
    deadline.resolve()
  }, 250)
  try {
    await Promise.race([deliver(stream, `agh: ${error.message}\n`, abort.signal, methods), deadline.promise])
  } catch {
    // Reporting is best effort; the original admission status remains authoritative.
  } finally {
    clearTimeout(timer)
  }
  return error.code
}
