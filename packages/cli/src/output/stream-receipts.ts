import { type BigIntStats, closeSync, constants, fstatSync, openSync, statSync, WriteStream } from 'node:fs'
import { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { getPipeQueuedBytes, tryWritePipeNonBlocking, tryWriteSocketNonBlocking } from '@agnes/system-node'
import { decoratedOutputView } from './decorated-output.js'
import { canInstallOutputHook, outputHooks } from './stdio-hooks.js'
import {
  checkFileAdmission,
  type DiagnosticWriteMethods,
  outputEndpoint,
  stockPublicWrite,
  stockTransportMethod,
  trustsDiagnosticStream,
  unsafeSocketWrite,
} from './stream-endpoint.js'

type Claim = { prior?: Promise<void> | undefined; release(): void }
export type AliasRegistry = { opening(): () => void; active(fd: number, stat: BigIntStats): Claim }
type Callback = (error?: Error | null) => void
type FrameChunk = Buffer | string
type Frame = (
  chunk: FrameChunk,
  encoding: BufferEncoding,
  split: boolean,
  next: (part: FrameChunk) => Promise<void>,
) => Promise<void>
type Vector = Parameters<NonNullable<Writable['_writev']>>[0]
type Request = Vector[number] & { callback: Callback }
type Queue = { writecb?: Callback; buffered?: (Request | null)[]; bufferedIndex?: number }

function routeFrames(stream: Writable) {
  const queue = (stream as Writable & { _writableState: Queue })._writableState
  const frames = new WeakMap<Callback, Frame>()
  const scalar = canInstallOutputHook(stream, '_write')
  const write = stream._write.bind(stream)
  const writev = stream._writev?.bind(stream)
  // A fixed stock scalar method can still use Node's vector dispatch. A zero-byte
  // entry forces that path without splitting a host-visible public write.
  if (writev && !canInstallOutputHook(stream, '_writev')) return
  const split = stockTransportMethod(stream, '_write')
  const splitVector = stockTransportMethod(stream, '_writev')
  if (
    !scalar &&
    !(writev && split && splitVector && stream.write === Writable.prototype.write && stockPublicWrite(stream))
  )
    return
  let current: Frame | undefined
  let members = 0
  const one = (chunk: FrameChunk, enc: BufferEncoding, done: Callback) => {
    const frame = (queue.writecb && frames.get(queue.writecb)) ?? current
    if (!frame) return write(chunk, enc, done)
    void frame(
      chunk,
      enc,
      split,
      (part) =>
        new Promise((ok, fail) =>
          write(part, part === chunk ? enc : ('buffer' as BufferEncoding), (err) => (err ? fail(err) : ok())),
        ),
    ).then(() => done(), done)
  }
  const vector = async (entries: Vector) => {
    const chunks = entries as Request[]
    const forward = (batch: Vector) =>
      new Promise<void>((ok, fail) => writev!(batch, (err) => (err ? fail(err) : ok())))
    for (let i = 0; i < chunks.length; ) {
      const first = chunks[i++]!
      const frame = frames.get(first.callback)
      if (frame)
        await frame(first.chunk, first.encoding as BufferEncoding, splitVector, (part) =>
          forward([
            {
              ...first,
              chunk: part,
              encoding: part === first.chunk ? first.encoding : ('buffer' as BufferEncoding),
            },
          ]),
        )
      else {
        const start = i - 1
        while (i < chunks.length && !frames.has(chunks[i]!.callback)) i++
        await forward(chunks.slice(start, i))
      }
    }
  }
  const restore = outputHooks(stream).install({
    ...(scalar && { _write: one }),
    ...(writev && {
      _writev(chunks, done) {
        if (!chunks.some((c) => frames.has((c as Request).callback))) return writev(chunks, done)
        void vector(chunks).then(() => done(), done)
      },
    }),
  })
  return {
    register(done: Callback, frame: Frame) {
      members++
      frames.set(done, frame)
      return () => {
        frames.delete(done)
        if (--members) return
        restore()
        routes.delete(stream)
      }
    },
    submit(frame: Frame, writePublic: () => boolean) {
      const before = queue.buffered?.length ?? 0
      const previous = current
      current = frame
      if (!scalar) stream.cork()
      try {
        if (!scalar && !queue.buffered?.length)
          Reflect.apply(Writable.prototype.write, stream, [Buffer.alloc(0)])
        return writePublic()
      } finally {
        current = previous
        // A synchronous decorator may wrap our callback as well as copy the data.
        // Mark only the newly accepted Node requests, never a shared noop callback.
        const buffered = queue.buffered
        if (buffered)
          for (let i = Math.max(before, queue.bufferedIndex ?? 0); i < buffered.length; i++) {
            const request = buffered[i]
            if (!request || frames.has(request.callback)) continue
            const original = request.callback
            request.callback = (err) => original(err)
            frames.set(request.callback, frame)
          }
        if (!scalar) stream.uncork()
      }
    },
  }
}
const routes = new WeakMap<Writable, NonNullable<ReturnType<typeof routeFrames>>>()

function independentPipe(fd: number, stat: BigIntStats, file: Writable) {
  const path = file instanceof WriteStream && file.path
  // A named FIFO open owns its flags. /proc/self/fd supplies an independent
  // open file description on Linux even when another process reblocks its fd.
  for (const name of [`/proc/self/fd/${fd}`, path]) {
    if (!name) continue
    try {
      const owned = openSync(name, constants.O_WRONLY | constants.O_NONBLOCK)
      const after = fstatSync(owned, { bigint: true })
      if (after.isFIFO() && after.dev === stat.dev && after.ino === stat.ino) return owned
      closeSync(owned)
    } catch {
      /* Unavailable path: use the stream's acknowledged writes. */
    }
  }
}

// Node can emit the sink error after the write callback, including after a
// deadline. One observer covers all borrowed writes until their real settlement.
const observers = new WeakMap<Writable, { pending: number; remove(): void }>()
function observeWrite(stream: Writable) {
  let shared = observers.get(stream)
  if (!shared) {
    const observer = {
      pending: 0,
      remove() {
        if (observer.pending) return
        stream.off('error', observer.remove).off('close', observer.remove)
        observers.delete(stream)
      },
    }
    observers.set(stream, observer)
    stream.on('error', observer.remove).on('close', observer.remove)
    shared = observer
  }
  shared.pending++
  let settled = false
  return (error?: Error | null) => {
    if (settled) return
    settled = true
    shared.pending--
    if (!error) shared.remove()
    else
      setImmediate(() => {
        if (
          observers.get(stream) === shared &&
          (!stream.errored ||
            (stream as Writable & { _writableState?: { errorEmitted?: boolean } })._writableState
              ?.errorEmitted)
        )
          shared.remove()
      })
  }
}

export type ReceiptState = {
  pending: number
  progress: number
  error?: Error
  probe?: (() => void) | undefined
  allowClosedPipe?: boolean
}
const receipts = new WeakMap<Writable, ReceiptState>()
export const streamReceipt = (stream: Writable) => receipts.get(stream)

export function commandStream(stream: Writable, registry: AliasRegistry, methods?: DiagnosticWriteMethods) {
  const state: ReceiptState = {
    pending: 0,
    progress: 0,
    allowClosedPipe: stream === process.stdout || stream === process.stderr,
  }
  const controller = new AbortController()
  const { signal } = controller
  const active = new Set<() => void>()
  let pipe: { fd: number; owned: number | undefined } | undefined
  const write = ((chunk: Buffer | string, enc?: BufferEncoding | Callback, cb?: Callback) => {
    const callback = typeof enc === 'function' ? enc : cb
    const encoding = typeof enc === 'string' ? enc : undefined
    const endpoint = outputEndpoint(stream)
    let claim: Claim | undefined
    let unknown: (() => void) | undefined
    let detach: (() => void) | undefined
    let fd: number | undefined
    let probe: (() => void) | undefined
    let stat: BigIntStats | undefined
    const identify = () => {
      const dest = outputEndpoint(stream)
      if (dest && typeof dest === 'object' && dest.direct) {
        const info = fstatSync(dest.fd, { bigint: true })
        if (info.isFIFO() || info.isSocket()) {
          stat = info
          fd = dest.fd
          claim = registry.active(fd, info)
        }
      }
      unknown?.()
      unknown = undefined
    }
    const cleanup = () => {
      if (!active.delete(cleanup)) return
      unknown?.()
      claim?.release()
      state.pending--
      if (state.probe === probe) state.probe = undefined
    }
    state.pending++
    active.add(cleanup)
    const settled = observeWrite(stream)
    let acknowledged = false
    const done: Callback = (err) => {
      if (acknowledged) return
      acknowledged = true
      if (err) state.error ??= err
      settled(err)
      detach?.()
      cleanup()
      state.progress = performance.now()
      callback?.(err ?? (signal.aborted ? new Error('Output is incomplete.') : undefined))
    }
    const writePublic = () => (encoding ? stream.write(chunk, encoding, done) : stream.write(chunk, done))
    const refuse = () => {
      const err = new Error('Cannot safely dispatch to this redirected output.')
      state.error ??= err
      queueMicrotask(() => done(err))
      return false
    }
    try {
      if (endpoint === 'opening' && stream instanceof WriteStream) {
        const target = statSync(stream.path, { throwIfNoEntry: false })
        if (target && !target.isFile()) unknown = registry.opening()
      } else identify()
      if (!unknown && !stat) return writePublic()
      const trusted = methods && trustsDiagnosticStream(stream, methods)
      if (fd !== undefined && !trusted && unsafeSocketWrite(stream, fd)) return refuse()
      let route = routes.get(stream)
      if (!route) {
        try {
          route = routeFrames(stream)
        } catch {
          return refuse() // Hook installation rolls back synchronously on a locked descriptor.
        }
      }
      if (!route) return refuse()
      routes.set(stream, route)
      const deliver: Frame = async (data, encoding, split, forward) => {
        if (signal.aborted) return
        if (unknown) {
          if (stream instanceof WriteStream) checkFileAdmission(stream)
          identify()
        }
        if (claim?.prior) await claim.prior
        if (signal.aborted) return
        if (!stat || fd === undefined || !split) return forward(data)
        const frame = typeof data === 'string' ? Buffer.from(data, encoding) : data
        let owned: number | undefined
        const live = outputEndpoint(stream)
        let raw = !!(
          trusted &&
          methods &&
          live &&
          typeof live === 'object' &&
          live.direct &&
          live.fd === fd &&
          trustsDiagnosticStream(stream, methods)
        )
        if (raw && stat.isFIFO()) {
          if (!pipe) pipe = { fd, owned: independentPipe(fd, stat, stream) }
          owned = pipe.fd === fd ? pipe.owned : undefined
          raw = owned !== undefined
        }
        let queued = stat.isFIFO() ? getPipeQueuedBytes(fd) : null
        if (stat.isFIFO()) {
          probe = () => {
            const next = getPipeQueuedBytes(fd!)
            if (next !== null && queued !== null && next < queued) state.progress = performance.now()
            queued = next
          }
          state.probe = probe
        }
        for (let at = 0; at < frame.length && !signal.aborted; ) {
          const size = Math.min(frame.length - at, stat.isSocket() ? 2048 : 4096)
          let count = size
          if (raw) {
            try {
              count =
                owned !== undefined
                  ? tryWritePipeNonBlocking(owned, frame, at, size)
                  : tryWriteSocketNonBlocking(fd, frame, at, size)
              if (!count && size > 1 && owned === undefined)
                count = tryWriteSocketNonBlocking(fd, frame, at, 1)
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code !== 'E_SYSTEM_NATIVE_UNAVAILABLE') throw e
              raw = false
              continue
            }
            if (stream instanceof WriteStream) stream.bytesWritten += count
          } else {
            if (unsafeSocketWrite(stream, fd)) {
              state.error ??= new Error('Cannot write to a blocking borrowed socket.')
              return
            }
            await forward(frame.subarray(at, at + size))
          }
          if (count) {
            at += count
            state.progress = performance.now()
          } else await delay(10, undefined, { signal }).catch(() => {})
        }
      }
      detach = route.register(done, deliver)
      return route.submit(deliver, writePublic)
    } catch (e) {
      settled()
      detach?.()
      cleanup()
      throw e
    }
  }) as Writable['write']
  const view = decoratedOutputView(stream, write)
  receipts.set(view.stream, state)
  return {
    stream: view.stream,
    release() {
      controller.abort()
      for (const finish of active) finish()
      view.release()
      if (pipe?.owned !== undefined) closeSync(pipe.owned)
      receipts.delete(view.stream)
    },
  }
}
