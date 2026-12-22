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
  private readonly sleep: (delayMs: number) => Promise<void>
  private tokens: number
  private refilledAt: number
  private tail = Promise.resolve()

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
    this.sleep = options.sleep ?? ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)))
    this.tokens = options.capacity
    this.refilledAt = this.now()
  }

  take(signal?: AbortSignal): Promise<void> {
    const turn = this.tail.then(() => this.acquire(signal))
    this.tail = turn.catch(() => undefined)
    return turn
  }

  private async acquire(signal?: AbortSignal): Promise<void> {
    while (true) {
      signal?.throwIfAborted()
      const now = this.now()
      const elapsedSeconds = Math.max(0, now - this.refilledAt) / 1_000
      this.tokens = Math.min(this.capacity, this.tokens + elapsedSeconds * this.tokensPerSecond)
      this.refilledAt = now
      if (this.tokens >= 1) {
        this.tokens -= 1
        return
      }
      const waitMs = Math.max(1, Math.ceil(((1 - this.tokens) / this.tokensPerSecond) * 1_000))
      await abortable(this.sleep(waitMs), signal)
    }
  }
}

async function abortable(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return promise
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const aborted = (): void => reject(signal.reason)
    signal.addEventListener('abort', aborted, { once: true })
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted))
  })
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
  if (/[\uD800-\uDFFF]/u.test(chunk)) throw new RangeError('Channel text contains malformed UTF-16')
  return chunk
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
