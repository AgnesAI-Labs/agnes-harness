import { rpcError } from '@agnes/protocol'

/** Clock shared by a scoped binding attempt and its plugin login flow. */
export function createChannelAuthDeadline(ttlMs: number, expire: () => void) {
  let until = Date.now() + ttlMs
  let timer = setTimeout(expire, ttlMs)
  timer.unref?.()
  return {
    assertActive() {
      if (Date.now() >= until) throw rpcError('REQUEST_TIMEOUT')
    },
    schedule(deadline: number) {
      clearTimeout(timer)
      until = deadline
      timer = setTimeout(expire, Math.max(0, until - Date.now()))
      timer.unref?.()
    },
    close() {
      clearTimeout(timer)
    },
  }
}

/** One Host-selected private-message deadline per live pairing attempt. */
export function createPrivateMessageWait(
  entry: { assertCurrent(): void },
  signal: AbortSignal,
  deadline: ReturnType<typeof createChannelAuthDeadline>,
  ttlMs: number,
  extendOuterDeadline?: (deadline: number) => void,
): () => number {
  let expiresAt: number | undefined
  return () => {
    signal.throwIfAborted()
    entry.assertCurrent()
    deadline.assertActive()
    if (expiresAt !== undefined) return expiresAt
    const next = Date.now() + ttlMs
    extendOuterDeadline?.(next)
    deadline.schedule(next)
    expiresAt = next
    return next
  }
}
