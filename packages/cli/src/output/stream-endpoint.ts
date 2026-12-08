import { fstatSync, statSync, WriteStream } from 'node:fs'
import { Socket } from 'node:net'
import type { Writable } from 'node:stream'
import { isatty, WriteStream as Terminal } from 'node:tty'
import { getFdBlocking, linuxPipeOutputSupport } from '@agnes/system-node'
import { CommandError } from '../errors.js'
import { hasCustomOutputMethod } from './stdio-hooks.js'

export type DiagnosticWriteMethods = Pick<Writable, 'write' | '_write'> & { _writev?: Writable['_writev'] }
export function trustsDiagnosticStream(stream: Writable, methods: DiagnosticWriteMethods) {
  return (['write', '_write', '_writev'] as const).every(
    (key) => !hasCustomOutputMethod(stream, key, methods[key]),
  )
}

export function stdioFd(stream: NodeJS.WritableStream): 1 | 2 | undefined {
  const { fd, _isStdio } = stream as { fd?: number; _isStdio?: boolean }
  if (!_isStdio) return
  if (fd === 1 && stream === process.stdout) return 1
  if (fd === 2 && stream === process.stderr) return 2
}

type File = WriteStream & { fd?: number; start?: number; pos?: number }
export function nativeFileStream(stream: File) {
  const symbols = Object.getOwnPropertySymbols(stream)
  const fs = symbols.find((key) => key.description === 'kFs')
  const handle = symbols.find((key) => key.description === 'kHandle')
  return (
    !!fs &&
    (Reflect.get(stream, fs) === process.getBuiltinModule('node:fs') ||
      (handle !== undefined &&
        typeof stream.fd === 'number' &&
        Reflect.get(stream, handle)?.fd === stream.fd))
  )
}

export function outputEndpoint(stream: NodeJS.WritableStream) {
  if (stream instanceof WriteStream) {
    const file = stream as File
    if (!nativeFileStream(file)) return
    if (typeof file.fd !== 'number') return file.pending ? ('opening' as const) : ('skip' as const)
    return {
      fd: file.fd,
      direct:
        Object.getPrototypeOf(file) === WriteStream.prototype &&
        file.pos === undefined &&
        file.start === undefined,
    }
  }
  const s = stream as { fd?: number; _handle?: { fd?: number; constructor: { name: string } } }
  const fd = s._handle?.fd ?? s.fd
  if (fd === undefined || !Number.isInteger(fd) || fd < 0) return
  const proto = Object.getPrototypeOf(stream)
  const handle = s._handle?.constructor.name
  return {
    fd,
    direct:
      (proto === Socket.prototype &&
        (handle === 'Pipe' || handle === 'TCP') &&
        nodeMethod(stream, '_writeGeneric', 'net', 'Socket')) ||
      (proto === Terminal.prototype && handle === 'TTY' && isatty(fd) && fstatSync(fd).isCharacterDevice()),
  }
}

export function checkFileAdmission(stream: WriteStream) {
  if (linuxPipeOutputSupport() !== false || !nativeFileStream(stream)) return
  const e = outputEndpoint(stream)
  const stat =
    e === 'opening'
      ? statSync(stream.path, { throwIfNoEntry: false })
      : e && e !== 'skip'
        ? fstatSync(e.fd)
        : undefined
  if (stat?.isFIFO()) throw unsupportedPipe()
}

export function unsupportedPipe() {
  return new CommandError(
    'Redirected Linux FIFO output requires the current @agnes/system-node native addon. Rebuild @agnes/system-node or update the runtime.',
  )
}

// For Node's own stdio, check the implementation shipped by this runtime.
// An independent alias requires the embedder's explicit method snapshots.
const stockMethods = new Map<string, unknown>()
function nodeMethod(stream: object, key: string, module: string, prototype: string) {
  const method: unknown = Reflect.get(stream, key)
  if (typeof method !== 'function') return false
  const property = `${prototype}.prototype.${key}`
  if (stockMethods.get(property) === method) return true
  const source = (process as unknown as { binding(name: 'natives'): Record<string, string> }).binding(
    'natives',
  )[module]
  if (!source?.includes(`${property} = ${Function.prototype.toString.call(method)};`)) return false
  stockMethods.set(property, method)
  return true
}
export function stockStdioTransport(stream: Socket) {
  return nodeMethod(stream, '_write', 'net', 'Socket') && nodeMethod(stream, '_writev', 'net', 'Socket')
}
export function stockPublicWrite(stream: Writable) {
  return nodeMethod(stream, 'write', 'internal/streams/writable', 'Writable')
}
export function stockTransportMethod(stream: Writable, key: '_write' | '_writev') {
  return stream instanceof WriteStream
    ? nodeMethod(stream, key, 'internal/fs/streams', 'WriteStream')
    : nodeMethod(stream, key, 'net', 'Socket')
}

export function unsafeSocketWrite(stream: Writable, fd: number) {
  if (Object.getPrototypeOf(stream) !== Socket.prototype) return false
  try {
    return getFdBlocking(fd)
  } catch {
    return true // An unverified borrowed descriptor cannot safely call libuv on this thread.
  }
}
