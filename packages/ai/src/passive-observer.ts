/** Deadline for optional observability callbacks; the caller retains ownership of late resources. */
export async function observeBounded<T>(
  signal: AbortSignal | undefined,
  observe: () => Promise<T>,
  late?: (value: T) => void,
): Promise<T | undefined> {
  if (signal?.aborted) return
  let stop!: () => void
  let expired = false
  const cancelled = new Promise<undefined>((resolve) => {
    stop = () => {
      expired = true
      resolve(undefined)
    }
  })
  const timer = setTimeout(stop, 250)
  signal?.addEventListener('abort', stop, { once: true })
  try {
    return await Promise.race([
      cancelled,
      Promise.resolve(observe()).then((value) => {
        if (expired) {
          late?.(value)
          return
        }
        return value
      }),
    ])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}
