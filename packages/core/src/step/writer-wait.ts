/** Cancellation of a writer wait never cancels the queue itself or leaves an abort listener behind. */
export function waitForWriter<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}

/** Validate cancellation before queueing and again when the owning writer admits the callback. */
export function guardWriter<T>(fn: () => Promise<T>, signal?: AbortSignal): () => Promise<T> {
  signal?.throwIfAborted()
  return () => {
    signal?.throwIfAborted()
    return fn()
  }
}
