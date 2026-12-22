import type { CallOptions } from './client-types.js'

/** Cancel waiting, without allowing a late completion to continue the handshake. */
export function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const pending = Promise.resolve().then(() => {
      if (signal.aborted) throw signal.reason
      return start()
    })
    const cleanup = () => signal.removeEventListener('abort', abort)
    const abort = () => {
      cleanup()
      reject(signal.reason)
    }
    pending.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        cleanup()
        reject(error)
      },
    )
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}

/** Leave an omitted deadline to the transport. An explicit null disables it. */
export function transportOptions(options: CallOptions) {
  return {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
  }
}
