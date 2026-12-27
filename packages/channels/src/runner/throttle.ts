/// <reference lib="es2024.promise" />

export type TokenBucketOptions = {
  tokensPerSecond: number
  capacity: number
  now?: () => number
  sleep?: (delayMs: number) => Promise<void>
}

/** A FIFO token bucket. Concurrent callers cannot consume the same token. */
export class TokenBucket {
  private readonly tokensPerSecond: number
  private readonly capacity: number
  private readonly now: () => number
  private readonly sleep: TokenBucketOptions['sleep']
  private tokens: number
  private refilledAt: number
  private readonly queue = new Set<() => void>()

  constructor(options: TokenBucketOptions) {
    if (!Number.isFinite(options.tokensPerSecond) || options.tokensPerSecond <= 0) {
      throw new RangeError('tokensPerSecond must be greater than zero')
    }
    if (!Number.isFinite(options.capacity) || options.capacity < 1) {
      throw new RangeError('capacity must be at least one')
    }
    this.tokensPerSecond = options.tokensPerSecond
    this.capacity = options.capacity
    this.now = options.now ?? Date.now
    this.sleep = options.sleep
    this.tokens = options.capacity
    this.refilledAt = this.now()
  }

  async take(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const turn = Promise.withResolvers<void>()
    let rejectWait = turn.reject
    const unsubscribe = signal && onAbort(signal, () => rejectWait(signal.reason))
    this.queue.add(turn.resolve)
    if (this.queue.size === 1) turn.resolve()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await turn.promise
      while (true) {
        signal?.throwIfAborted()
        const waitMs = this.takeOrDelay()
        if (waitMs === 0) return
        await new Promise<void>((resolve, reject) => {
          rejectWait = reject
          if (this.sleep) void this.sleep(waitMs).then(resolve, reject)
          else timer = setTimeout(resolve, waitMs)
        })
      }
    } finally {
      clearTimeout(timer)
      unsubscribe?.()
      const head = this.queue.values().next().value
      this.queue.delete(turn.resolve)
      if (head === turn.resolve) this.queue.values().next().value?.()
    }
  }

  private takeOrDelay(): number {
    const now = this.now()
    const elapsedSeconds = Math.max(0, now - this.refilledAt) / 1_000
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSeconds * this.tokensPerSecond)
    this.refilledAt = now
    if (this.tokens >= 1) {
      this.tokens -= 1
      return 0
    }
    return Math.max(1, Math.ceil(((1 - this.tokens) / this.tokensPerSecond) * 1_000))
  }
}

// Direct sends across chat and account buckets share one stop signal.
const cancellations = new WeakMap<AbortSignal, Set<() => void>>()

function abortWaiters(this: AbortSignal): void {
  for (const cancel of cancellations.get(this) ?? []) cancel()
}

function onAbort(signal: AbortSignal, cancel: () => void): () => void {
  let waiters = cancellations.get(signal)
  if (!waiters) {
    waiters = new Set()
    cancellations.set(signal, waiters)
    signal.addEventListener('abort', abortWaiters, { once: true })
  }
  waiters.add(cancel)
  return () => {
    waiters.delete(cancel)
    if (waiters.size === 0) {
      signal.removeEventListener('abort', abortWaiters)
      cancellations.delete(signal)
    }
  }
}

/** The Unicode pattern leaves valid pairs intact and replaces isolated code units one for one. */
export function replaceLoneSurrogates(text: string): string {
  return text.replace(/[\uD800-\uDFFF]/gu, '\ufffd')
}

/** With text left, an empty chunk means the current payload must be flushed first. */
export function nextTextChunk(text: string, offset: number, max: number, used = 0): string {
  if (!Number.isSafeInteger(max) || max < 1) throw new RangeError('max must be a positive integer')
  if (used === max) return ''
  const end = offset + (max - used)
  let chunk = text.slice(offset, end)
  if (end < text.length) {
    const paragraph = chunk.lastIndexOf('\n\n')
    const boundary = paragraph >= 0 ? paragraph + 2 : chunk.lastIndexOf('\n') + 1
    if (boundary > 0) chunk = chunk.slice(0, boundary)
    else if ((text.codePointAt(end - 1) ?? 0) > 0xffff) {
      if (max === 1)
        throw new RangeError('Channel text limit of 1 UTF-16 code unit cannot fit a surrogate pair')
      chunk = chunk.slice(0, -1)
    }
  }
  return replaceLoneSurrogates(chunk)
}

export function chunkText(text: string, max: number): string[] {
  const chunks: string[] = []
  let offset = 0
  do {
    const chunk = nextTextChunk(text, offset, max)
    chunks.push(chunk)
    offset += chunk.length
  } while (offset < text.length)
  return chunks
}
