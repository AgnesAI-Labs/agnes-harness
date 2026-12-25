import type { Duplex } from 'node:stream'
import { DEFAULT_LIMITS } from '@agnes/daemon-foundation/local/attached'
import type { RpcEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { JsonRpcMessage } from '@agnes/daemon-foundation/rpc'
import { type AgnesErrorName, rpcError } from '@agnes/protocol'
import { encodeFrame, FrameTooLarge, JsonlDecoder } from './framing.js'

function message(value: unknown): value is JsonRpcMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  const has = (key: string) => Object.hasOwn(v, key)
  const id = typeof v.id === 'string' || (typeof v.id === 'number' && Number.isFinite(v.id))
  if (v.jsonrpc !== '2.0') return false
  if (has('method'))
    return typeof v.method === 'string' && (!has('id') || id) && !has('result') && !has('error')
  if (!id || has('result') === has('error')) return false
  if (!has('error')) return true
  const error = v.error as Record<string, unknown> | null
  return (
    !!error && typeof error === 'object' && Number.isInteger(error.code) && typeof error.message === 'string'
  )
}

/** One endpoint per socket; concurrent dispatch permits replies during a pending permission ask. */
export function bindConnection(
  socket: Duplex,
  ep: RpcEndpoint,
  options: { onClose(): void },
): { closed: Promise<void> } {
  const { handleForSend, finishSend } = ep
  const lifecycle =
    typeof handleForSend === 'function' && typeof finishSend === 'function'
      ? { handle: handleForSend.bind(ep), finish: finishSend.bind(ep) }
      : undefined
  const decoder = new JsonlDecoder()
  let terminal = false
  let cleaned = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = 0
  let pendingBytes = 0
  let writes = 0
  let finish!: () => void
  const closed = new Promise<void>((resolve) => {
    finish = resolve
  })
  let endpointClose: Promise<void> | undefined
  const closeEndpoint = () =>
    (endpointClose ??= Promise.resolve()
      .then(() => ep.close())
      .catch(() => {}))
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    terminal = true
    if (timer !== undefined) clearTimeout(timer)
    void closeEndpoint()
      .finally(() => {
        try {
          options.onClose()
        } finally {
          finish()
        }
      })
      .catch(() => {})
  }
  const stop = (name?: AgnesErrorName) => {
    if (terminal) return
    terminal = true
    socket.pause()
    void closeEndpoint()
    if (!name) {
      socket.destroy()
      return
    }
    // Give the small final error a bounded chance to flush; never expose the original error.
    timer = setTimeout(() => socket.destroy(), 1000)
    socket.end(encodeFrame({ jsonrpc: '2.0', id: null, error: rpcError(name) }), () => socket.destroy())
  }
  /** False when the socket wants the writer to wait for 'drain' before sending more. */
  const send = (value: JsonRpcMessage, response = false): boolean => {
    let sent = false
    try {
      if (terminal) return true
      let bytes: Buffer
      try {
        bytes = encodeFrame(value)
      } catch (error) {
        // A reply too large for one frame fails that request alone, with a code the caller can act
        // on; closing the connection would turn it into a bare disconnect for every call in flight.
        const id = (value as { id?: unknown }).id
        if (
          error instanceof FrameTooLarge &&
          !('method' in value) &&
          (typeof id === 'string' || typeof id === 'number')
        )
          return send({
            jsonrpc: '2.0',
            id,
            error: rpcError('INTERNAL_ERROR', { code: 'RESPONSE_TOO_LARGE' }),
          })
        stop('INTERNAL_ERROR')
        return true
      }
      if (
        writes >= DEFAULT_LIMITS.subscribeBufferEvents ||
        socket.writableLength + bytes.length > DEFAULT_LIMITS.subscribeBufferBytes
      ) {
        stop('OVERLOADED')
        return true
      }
      const checked = ep.beforeSend?.(value) ?? value
      if (checked !== value) return send(checked)
      if (terminal || !socket.writable) return true
      writes++
      const ready = socket.write(bytes, (error) => {
        writes--
        if (error) stop()
      })
      sent = !terminal && socket.errored === null
      return ready
    } finally {
      if (response) lifecycle?.finish(value, sent)
    }
  }
  const drained = () =>
    new Promise<void>((resolve) => {
      if (socket.destroyed) return resolve()
      const done = () => {
        socket.off('drain', done)
        socket.off('close', done)
        resolve()
      }
      socket.on('drain', done)
      socket.on('close', done)
    })
  socket.on('data', (chunk: Buffer) => {
    if (terminal) return
    let frames: unknown[]
    try {
      frames = decoder.feed(chunk)
    } catch (error) {
      stop(error instanceof FrameTooLarge ? 'INVALID_REQUEST' : 'PARSE_ERROR')
      return
    }
    for (const frame of frames) {
      if (terminal) break
      if (!message(frame)) {
        stop('INVALID_REQUEST')
        break
      }
      const bytes = Buffer.byteLength(JSON.stringify(frame))
      if (
        pending >= DEFAULT_LIMITS.subscribeBufferEvents ||
        pendingBytes + bytes > DEFAULT_LIMITS.subscribeBufferBytes
      ) {
        stop('OVERLOADED')
        break
      }
      pending++
      pendingBytes += bytes
      void Promise.resolve()
        .then(() => (terminal ? undefined : (lifecycle?.handle(frame) ?? ep.handle(frame))))
        .then((response) => {
          if (response) send(response, true)
        })
        .catch(() => stop('INTERNAL_ERROR'))
        .finally(() => {
          pending--
          pendingBytes -= bytes
        })
    }
  })
  socket.on('end', () => {
    if (terminal) return
    try {
      decoder.end()
    } catch {
      stop('PARSE_ERROR')
      return
    }
    stop()
  })
  socket.on('error', () => stop())
  socket.once('close', cleanup)
  void (async () => {
    try {
      // Notifications wait for the socket to drain instead of piling up behind it. The backlog then
      // stays in the endpoint's queue, where each feed measures it: a replay waits for its reader
      // and a live subscription that cannot keep up is cut with a typed notice, while the
      // connection itself (and every other session on it) survives a slow reader.
      for await (const notification of ep.notifications) {
        if (terminal) break
        if (!send(notification) && !terminal) await drained()
      }
    } catch {
      stop('INTERNAL_ERROR')
    }
  })()
  return { closed }
}
