/// <reference lib="es2024.promise" />
import { fstatSync, WriteStream } from 'node:fs'
import { Socket } from 'node:net'
import { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
  getFdBlocking,
  getPipeQueuedBytes,
  linuxPipeOutputSupport,
  setFdBlocking,
  tryWriteSocketNonBlocking,
} from '@agnes/system-node'
import { CommandError } from '../errors.js'
import { decoratedOutputView } from './decorated-output.js'
import { FdWriter, SinkWriteError } from './fd-writer.js'
import {
  checkFileAdmission,
  type DiagnosticWriteMethods,
  outputEndpoint,
  stdioFd,
  stockPublicWrite,
  stockStdioTransport,
  trustsDiagnosticStream,
  unsupportedPipe,
} from './stream-endpoint.js'
import { type AliasRegistry, commandStream } from './stream-receipts.js'

export type { DiagnosticWriteMethods } from './stream-endpoint.js'

import { checkOutputHooks, outputHooks } from './stdio-hooks.js'

export const STALL_MS = 10_000
export class OutputStall extends CommandError {}
export function nativePending(stream: NodeJS.WritableStream): number {
  return (stream as { _handle?: { writeQueueSize?: number } })._handle?.writeQueueSize ?? 0
}

type Owner = 'cli' | 'host'
class Destination {
  members = 0
  lastProgress = 0
  private terminal?: Error
  private lastPipeQueued: number | null = null
  failure?: Error
  get incomplete() {
    const code = (this.failure as NodeJS.ErrnoException | undefined)?.code
    return this.failure && code !== 'EPIPE' && code !== 'EOF'
  }
  readonly progress = new Set<() => void>()
  readonly onFailure = new Set<(error: Error) => void>()
  private prior = new Map<Socket, { native: number; queued: number }>()
  private writer?: FdWriter | undefined
  readonly admitUncorked = new Set<() => void>()
  private awaiting = new Map<(chunk?: Buffer) => void, Owner>()
  private pending = 0
  private tail = Promise.resolve()
  private ownWrites = this.tail
  private timer?: NodeJS.Timeout | undefined
  private originalBlocking?: boolean
  private limit = 16 * 1024
  constructor(
    readonly fd: number,
    private socket: boolean,
    private readonly linuxFifo: boolean,
  ) {
    if (socket || linuxFifo) return
    try {
      const blocking = getFdBlocking(fd)
      setFdBlocking(fd, false)
      this.originalBlocking = blocking
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'E_SYSTEM_NATIVE_UNAVAILABLE') throw error
    }
  }

  release() {
    this.close()
    if (this.originalBlocking !== undefined) setFdBlocking(this.fd, this.originalBlocking)
  }

  attach(stream: Socket) {
    const native = nativePending(stream)
    if (native) this.prior.set(stream, { native, queued: stream.writableLength })
  }

  detach(stream: Socket) {
    this.prior.delete(stream)
  }

  advance() {
    this.lastProgress = performance.now()
    for (const refresh of this.progress) refresh()
  }

  private checkPipe() {
    if (this.socket) return
    const queued = getPipeQueuedBytes(this.fd)
    if (queued !== null && this.lastPipeQueued !== null && queued < this.lastPipeQueued) this.advance()
    this.lastPipeQueued = queued
  }

  private checkPrior() {
    for (const [stream, before] of this.prior) {
      const remaining = nativePending(stream)
      const queued = stream.writableLength
      const delivered = Math.max(before.native - remaining, before.queued - queued)
      if (delivered > 0) this.advance()
      if (remaining) this.prior.set(stream, { native: remaining, queued })
      else this.prior.delete(stream)
    }
    return this.prior.size
  }

  stop() {
    this.fail(
      new OutputStall(`${this.fd === 1 ? 'stdout' : 'stderr'} stopped draining. Output is incomplete.`),
    )
  }

  fail(error: Error) {
    if (error instanceof SinkWriteError || error instanceof OutputStall) this.terminal ??= error
    this.close(true)
    for (const [provide, owner] of this.awaiting) if (this.terminal || owner === 'cli') provide()
    if (!this.failure) {
      this.failure = error
      for (const notify of this.onFailure) notify(error)
    }
  }

  private close(force = false) {
    this.writer?.close(force)
    this.writer = undefined
  }

  // Put an externally delivered frame in the same order as ordinary command
  // writes. Diagnostics alone must wait without a ticket when the queue is busy.
  beforeExternal(completed: Promise<void>, onlyIfIdle: boolean) {
    for (const admit of this.admitUncorked) admit()
    if (onlyIfIdle && (this.pending || this.checkPrior())) return
    const prior = this.tail
    this.tail = prior.then(() => completed)
    return prior
  }

  async idle() {
    while (this.pending) await this.ownWrites
  }

  private async write(bytes: Buffer, offset: number, length: number) {
    if (this.socket) {
      try {
        return tryWriteSocketNonBlocking(this.fd, bytes, offset, length)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'E_SYSTEM_NATIVE_UNAVAILABLE') throw code ? new SinkWriteError(code, error) : error
        this.socket = false
        return 0 // Retry the same offset in the disposable writer.
      }
    }
    this.writer ??= new FdWriter(this.fd, this.linuxFifo ? 'linux-fifo' : 'portable', (error) =>
      this.fail(error),
    )
    return this.writer.write(bytes.subarray(offset, offset + length))
  }

  // A broken helper ends the command lease. Unsent host entries can use a new
  // helper on the same open descriptor; a sink error or stall ends delivery.
  private stopped(owner: Owner) {
    return owner === 'cli' ? this.failure : this.terminal
  }

  private async deliver(bytes: Buffer, owner: Owner) {
    while (!this.stopped(owner) && this.checkPrior()) await delay(25)
    for (let offset = 0; offset < bytes.length && !this.stopped(owner); ) {
      const max = 16 * 1024
      const size = Math.min(bytes.length - offset, this.limit, max)
      const started = performance.now()
      let written = await this.write(bytes, offset, size)
      if (!this.linuxFifo && !written && size > 1 && !this.stopped(owner))
        written = await this.write(bytes, offset, 1)
      this.checkPipe()
      if (written) {
        this.advance()
        offset += written
        if (!this.linuxFifo) this.limit = performance.now() - started > 100 ? 256 : Math.min(max, written * 2)
      } else if (!this.stopped(owner)) await delay(15)
    }
  }

  // Reserve the position at public write time. Only the stream delivery hook supplies the bytes,
  // so even a coalesced _writev retains normal Writable validation, completion and buffering.
  reserve(owner: Owner) {
    const ready = Promise.withResolvers<Buffer | undefined>()
    const provide = (chunk?: Buffer) => {
      this.awaiting.delete(provide)
      ready.resolve(chunk)
    }
    this.awaiting.set(provide, owner)
    if (this.pending++ === 0) {
      this.lastProgress = performance.now()
      this.checkPipe()
      this.timer = setInterval(() => {
        this.checkPipe()
        this.checkPrior()
        if (performance.now() - this.lastProgress >= STALL_MS) this.stop()
      }, 25)
    }
    const delivered = this.tail.then(async () => {
      try {
        const bytes = this.stopped(owner) ? undefined : await ready.promise
        if (bytes) await this.deliver(bytes, owner)
      } catch (error) {
        this.fail(error as Error)
        if (owner === 'host' && !this.terminal)
          return new Error('output writer failed during host write; delivery is uncertain', { cause: error })
      } finally {
        this.awaiting.delete(provide)
        if (--this.pending === 0) clearInterval(this.timer)
      }
      return owner === 'host' ? this.terminal : undefined
    })
    this.tail = delivered.then(() => {})
    this.ownWrites = this.tail
    return { provide, delivered }
  }
}

type WriteCallback = (error?: Error | null) => void
type Receipt = { owner: Owner; deliveryError?: Error }
type Entry = { receipt: Receipt; ticket?: ReturnType<Destination['reserve']> }

function installOrderedWrites(stream: Writable, out: Destination, owner: () => Owner, decorated = false) {
  const entries: Entry[] = []
  const corked = new Set<Entry>()
  const admit = (entry: Entry) => {
    corked.delete(entry)
    entry.ticket ??= out.reserve(entry.receipt.owner)
    return entry.ticket
  }
  let active: Receipt | undefined
  const flushUncorked = () => {
    if (stream.writableCorked) return
    for (const entry of corked) admit(entry)
    if (decorated && active) recordForwarded(active)
  }
  const flushSiblings = () => {
    for (const flush of out.admitUncorked) if (flush !== flushUncorked) flush()
  }
  function append(receipt: Receipt) {
    const entry: Entry = { receipt }
    if (stream.writableCorked) corked.add(entry)
    else admit(entry)
    entries.push(entry)
    return entry
  }
  // Native writes already in flight are watched by Destination. All other accepted chunks are
  // still in Node's Writable buffer and precede subsequent uncorked writes to either stream.
  function callbackFor(receipt: Receipt, callback?: WriteCallback): WriteCallback {
    return (error) => {
      if (typeof callback === 'function') callback(receipt.deliveryError ?? error)
      else if (receipt.deliveryError) stream.emit('error', receipt.deliveryError)
    }
  }
  const buffered = stream as Writable & {
    writableBuffer: { callback: WriteCallback }[]
    _writableState?: { buffered?: unknown[]; bufferedIndex?: number }
  }
  // A decorator can filter a write, forward it several times, or cork it. Only
  // chunks actually accepted into Node's JS queue need a place behind _write.
  function recordForwarded(receipt: Receipt) {
    // Node 24's public getter slices the pending array. Use its cursor when available.
    const state = buffered._writableState
    const count =
      Array.isArray(state?.buffered) && typeof state.bufferedIndex === 'number'
        ? state.buffered.length - state.bufferedIndex
        : buffered.writableBuffer.length
    while (entries.length < count) append(receipt)
  }
  const hooks = outputHooks(stream)
  const originalCork = hooks.previous('cork')
  const cork = () => {
    originalCork.call(stream)
    // These chunks still belong to Node's JS queue. A sibling must be able to finish
    // a write while the caller waits to uncork this stream.
    for (const entry of entries) {
      entry.ticket?.provide()
      delete entry.ticket
      corked.add(entry)
    }
  }
  const original = hooks.previous('write')
  const write = ((...args: Parameters<Writable['write']>) => {
    if (stream.destroyed || stream.writableEnded) return original.apply(stream, args)
    const previous = active
    if (!stream.writableCorked) {
      flushSiblings()
      flushUncorked()
    } else if (decorated && previous) recordForwarded(previous)
    const receipt = { owner: owner() }
    const entry = decorated ? undefined : append(receipt)
    active = receipt
    try {
      if (receipt.owner === 'host') {
        const forwarded: unknown[] = [...args]
        const position = forwarded.length === 1 || typeof forwarded[1] === 'function' ? 1 : 2
        forwarded[position] = callbackFor(receipt, forwarded[position] as WriteCallback | undefined)
        return Reflect.apply(original, stream, forwarded)
      }
      return original.apply(stream, args)
    } catch (error) {
      if (entry) {
        entries.pop()
        corked.delete(entry)
        entry.ticket?.provide()
      }
      throw error
    } finally {
      if (decorated) recordForwarded(receipt)
      active = previous
    }
  }) as Writable['write']
  const take = ({ chunk, encoding }: { chunk: Buffer | string; encoding: BufferEncoding }) => {
    const entry = entries.shift() ?? { receipt: active ?? { owner: owner() } }
    if (!entry.ticket) flushSiblings()
    const ticket = admit(entry)
    ticket.provide(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk)
    return ticket.delivered.then((error) => {
      // A kernel failure applies to the stream. A lost helper receipt applies only
      // to this write: failing Node's _writev would discard its healthy siblings.
      if (error instanceof SinkWriteError) return error
      if (error) entry.receipt.deliveryError = error
    })
  }
  const _write: Writable['_write'] = (chunk, encoding, done) => {
    void take({ chunk, encoding }).then(done)
  }
  const _writev: NonNullable<Writable['_writev']> = (chunks, done) => {
    void Promise.all(chunks.map(take)).then((errors) => done(errors.find(Boolean)))
  }
  const restore = hooks.install({ write, cork, _write, _writev })
  const originalCallbacks = new Map<{ callback: WriteCallback }, WriteCallback>()
  const detach = (rollback = false) => {
    if (rollback) {
      for (const [request, callback] of originalCallbacks) request.callback = callback
      for (const entry of entries) entry.ticket?.provide()
    }
    out.admitUncorked.delete(flushUncorked)
    restore()
  }
  try {
    for (const request of buffered.writableBuffer) {
      const { receipt } = append({ owner: 'host' })
      const callback = request.callback
      request.callback = callbackFor(receipt, callback)
      originalCallbacks.set(request, callback)
    }
    out.admitUncorked.add(flushUncorked)
  } catch (error) {
    detach(true)
    throw error
  }
  return detach
}

type Binding = {
  stream: Socket
  out?: Destination
  references: number
  commandWrite?: Writable['write']
  restore(rollback?: boolean): void
}
const streams = new WeakMap<NodeJS.WritableStream, Binding>()
const privateOutputs = new WeakMap<NodeJS.WritableStream, Destination>()
// Both command streams and temporary diagnostics address the same physical queue,
// including fs.WriteStream aliases whose writes remain the responsibility of Node.
type PhysicalOutput = { command?: Destination; diagnostic?: Promise<void>; active: number }
const destinations = new Map<string, PhysicalOutput>()
let unidentifiedFileWrites = 0
export const fdOutput = (stream: NodeJS.WritableStream) =>
  streams.get(stream)?.out ?? privateOutputs.get(stream)

function physicalOutput(fd: number, stat: { ino: bigint; dev: bigint }) {
  const key = stat.ino ? `${stat.dev}:${stat.ino}` : `fd:${fd}`
  const owner: PhysicalOutput = destinations.get(key) ?? { active: 0 }
  destinations.set(key, owner)
  const release = () => {
    if (!owner.command && !owner.diagnostic && !owner.active) destinations.delete(key)
  }
  return { owner, release }
}

// Observing a host-managed transport never reserves a position in its own queue.
const aliases: AliasRegistry = {
  opening() {
    unidentifiedFileWrites++
    return () => {
      unidentifiedFileWrites--
    }
  },
  active(fd, stat) {
    const { owner, release } = physicalOutput(fd, stat)
    owner.active++
    return {
      prior: owner.diagnostic,
      release() {
        owner.active--
        release()
      },
    }
  },
}

export function tryPhysicalDiagnostic(
  fd: number,
  stat: { ino: bigint; dev: bigint },
  send: () => Promise<void>,
) {
  if (unidentifiedFileWrites) return
  const { owner, release } = physicalOutput(fd, stat)
  if (owner.active || owner.diagnostic || owner.command?.failure) return
  const done = Promise.withResolvers<void>()
  if (owner.command && !owner.command.beforeExternal(done.promise, true)) return
  owner.diagnostic = done.promise
  return send().finally(() => {
    done.resolve()
    delete owner.diagnostic
    release()
  })
}
/** Inspect every output before installing the first hook or changing any fd flags. */
function inspectOutput(stream: NodeJS.WritableStream) {
  if (streams.has(stream)) return
  if (stream instanceof WriteStream) {
    checkFileAdmission(stream)
    return
  }
  if (!(stream instanceof Socket) || Object.getPrototypeOf(stream) !== Socket.prototype) return
  const stdio = stdioFd(stream)
  if (!stdio) return // Independent transports keep their own Writable queue.
  const handle = (
    stream as Socket & { _handle?: { fd?: number; setBlocking?: (blocking: boolean) => number } }
  )._handle
  const fd = stdio ?? handle?.fd
  if (!handle || fd === undefined || fd < 0 || (!stdio && !Number.isInteger(fd))) return
  const stat = handle.fd === fd ? fstatSync(fd, { bigint: true }) : undefined
  if (stat?.isCharacterDevice() || (!stat && 'isTTY' in stream && stream.isTTY)) return
  const endpoint = outputEndpoint(stream)
  if (stat && (!endpoint || typeof endpoint !== 'object' || !endpoint.direct)) return
  const linuxFifo = stat?.isFIFO() ? linuxPipeOutputSupport() : undefined
  if (linuxFifo === false) throw unsupportedPipe()
  if (stat) checkOutputHooks(stream, ['write', 'cork', '_write', '_writev'])
  else if (Object.hasOwn(stream, '_write')) checkOutputHooks(stream, ['_write'])
  if (stat && !stockStdioTransport(stream)) return
  return { stream, fd, handle, stat, linuxFifo }
}

function attach(
  output: NodeJS.WritableStream,
  inspected: ReturnType<typeof inspectOutput>,
): Binding | undefined {
  const existing = streams.get(output)
  if (existing) {
    existing.references++
    return existing
  }
  if (!inspected) return
  const { stream, fd, handle, stat, linuxFifo } = inspected
  const decorated = !stockPublicWrite(stream) || Object.hasOwn(stream, 'write')
  if (!stat) {
    // On Windows a stdio pipe may have Node's synchronous own _write and no POSIX fd.
    if (!Object.hasOwn(stream, '_write') || handle.setBlocking?.(false) !== 0) return
    let restoreHooks: () => void
    try {
      restoreHooks = outputHooks(stream).install({ _write: Socket.prototype._write })
    } catch (error) {
      handle.setBlocking?.(true)
      throw error
    }
    const binding = {
      stream,
      references: 1,
      restore() {
        restoreHooks()
        streams.delete(stream)
        handle.setBlocking?.(true)
      },
    }
    streams.set(stream, binding)
    return binding
  }
  const { owner, release } = physicalOutput(fd, stat)
  const out = owner.command ?? new Destination(fd, stat.isSocket(), linuxFifo === true)
  if (!owner.command && owner.diagnostic) {
    out.beforeExternal(owner.diagnostic, false)
  }
  owner.command = out
  out.members++
  const removeMember = () => {
    if (--out.members === 0) {
      out.release()
      delete owner.command
      release()
    }
  }
  let commandDepth = 0
  let detach: (rollback?: boolean) => void
  try {
    out.attach(stream)
    detach = installOrderedWrites(stream, out, () => (commandDepth ? 'cli' : 'host'), decorated)
  } catch (error) {
    out.detach(stream)
    removeMember()
    throw error
  }
  const binding: Binding = {
    stream,
    out,
    commandWrite: ((...args: Parameters<Writable['write']>) => {
      commandDepth++
      try {
        return stream.write(...args)
      } finally {
        commandDepth--
      }
    }) as Writable['write'],
    references: 1,
    restore(rollback) {
      detach(rollback)
      if (rollback) out.detach(stream)
      streams.delete(stream)
      removeMember()
    },
  }
  streams.set(stream, binding)
  return binding
}

/** Keep each Writable's buffering and cork depth while serializing ready bytes for a shared fd. */
export function acquireOutputPipes(outputs: NodeJS.WritableStream[]) {
  const bindings: Binding[] = []
  const release = async (force = false) => {
    const last = bindings.splice(0).filter((binding) => --binding.references === 0)
    await Promise.all(
      last.map(async (binding) => {
        if (force && !binding.out?.failure) binding.out?.stop()
        await binding.out?.idle()
        if (!binding.references && streams.get(binding.stream) === binding) binding.restore()
      }),
    )
  }
  const inspected = Array.from(new Set(outputs), (stream) => [stream, inspectOutput(stream)] as const)
  try {
    for (const [stream, info] of inspected) {
      const binding = attach(stream, info)
      if (binding) bindings.push(binding)
    }
  } catch (error) {
    for (const binding of bindings.reverse()) {
      if (--binding.references === 0 && inspected.some(([s, info]) => s === binding.stream && info))
        binding.restore(true)
    }
    throw error
  }
  return release
}

/** Private streams share arrival order with host writes. Only host writes report sink
 * errno to Node; CLI callers observe the same failure on the destination lease. */
export function acquireCommandOutputs<
  T extends {
    stdout: NodeJS.WritableStream
    stderr: NodeJS.WritableStream
    nativeDiagnosticWrites?: DiagnosticWriteMethods
  },
>(io: T) {
  const release = acquireOutputPipes([io.stdout, io.stderr])
  const outputs: Writable[] = []
  const cleanups: (() => void)[] = []
  const original = new Map<Writable, Writable>()
  function owned(stream: NodeJS.WritableStream) {
    const out = fdOutput(stream)
    if (!out) {
      if (!(stream instanceof WriteStream || stream instanceof Socket)) return stream
      const previous = original.get(stream)
      if (previous) return previous
      const view = commandStream(stream, aliases, io.nativeDiagnosticWrites)
      original.set(stream, view.stream)
      outputs.push(view.stream)
      cleanups.push(view.release)
      return view.stream
    }
    // Decorators observe the caller's original arguments and return normal backpressure.
    // The borrowed stream records ownership synchronously when it accepts each entry.
    const binding = streams.get(stream)
    let writable: Writable
    if (
      binding?.commandWrite &&
      !(io.nativeDiagnosticWrites && trustsDiagnosticStream(binding.stream, io.nativeDiagnosticWrites))
    ) {
      const commandWrite = binding.commandWrite
      const view = decoratedOutputView(binding.stream, ((...args: Parameters<Writable['write']>) => {
        if (!outputs.includes(binding.stream)) outputs.push(binding.stream)
        return commandWrite(...args)
      }) as Writable['write'])
      writable = view.stream
      cleanups.push(view.release)
    } else {
      writable = new Writable()
      cleanups.push(installOrderedWrites(writable, out, () => 'cli'))
      outputs.push(writable)
    }
    privateOutputs.set(writable, out)
    cleanups.push(() => privateOutputs.delete(writable))
    return writable
  }
  const stdout = owned(io.stdout)
  const stderr = owned(io.stderr)
  return {
    io:
      stdout === io.stdout && stderr === io.stderr
        ? io
        : new Proxy(Object.create(Object.getPrototypeOf(io)) as T, {
            get(_target, key) {
              if (key === 'stdout') return stdout
              if (key === 'stderr') return stderr
              const value = Reflect.get(io, key, io)
              return typeof value === 'function' ? value.bind(io) : value
            },
            has: (_target, key) => Reflect.has(io, key),
            ownKeys: () => Reflect.ownKeys(io),
            getOwnPropertyDescriptor(_target, key) {
              const original = Reflect.getOwnPropertyDescriptor(io, key)
              if (!original) return
              if (key === 'stdout' || key === 'stderr')
                return {
                  configurable: true,
                  enumerable: original.enumerable ?? false,
                  value: key === 'stdout' ? stdout : stderr,
                }
              return { ...original, configurable: true }
            },
          }),
    outputs,
    async release(force: boolean) {
      try {
        await release(force)
      } finally {
        for (const cleanup of cleanups) cleanup()
      }
    },
  }
}
