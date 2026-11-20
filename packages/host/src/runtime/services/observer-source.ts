import type { PersistenceObserverReadPort } from '@agnes/extension-api'
import type { ObserverReadPort } from '@agnes/observability/contract'
import type { EventEnvelope } from '@agnes/protocol'

/**
 * `inspectJsonData(value, maxBytes).ok` for a value JSON.parse returned. Such a value has only plain
 * objects, dense arrays and own enumerable data properties, so that verdict reduces to: every
 * number finite, nesting depth at most 32 (root at 0) and the UTF-8 JSON encoding within maxBytes.
 */
export function parsedJsonWithin(value: unknown, maxBytes: number): boolean {
  const walk = (v: unknown, depth: number): boolean => {
    if (depth > 32) return false
    if (typeof v === 'number') return Number.isFinite(v)
    if (v === null || typeof v !== 'object') return true
    if (Array.isArray(v)) {
      for (const item of v) if (!walk(item, depth + 1)) return false
      return true
    }
    for (const key of Object.keys(v)) if (!walk((v as Record<string, unknown>)[key], depth + 1)) return false
    return true
  }
  return walk(value, 0) && Buffer.byteLength(JSON.stringify(value)) <= maxBytes
}
const utf8 = new TextDecoder('utf-8', { fatal: true })
/** Normalize only the explicitly admitted backend. Missing privacy is never a raw fallback. */
export function normalizeObserverSource(
  raw: PersistenceObserverReadPort | undefined,
  privacy: ObserverReadPort['privacy'],
): ObserverReadPort {
  let busy = false
  const waiters: (() => void)[] = []
  const acquire = async (signal: AbortSignal) => {
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        const at = waiters.indexOf(enter)
        if (at >= 0) waiters.splice(at, 1)
        reject(signal.reason)
      }
      const enter = () => {
        signal.removeEventListener('abort', cancel)
        busy = true
        resolve()
      }
      if (!busy) enter()
      else {
        waiters.push(enter)
        signal.addEventListener('abort', cancel, { once: true })
      }
    })
    let released = false
    return () => {
      if (released) return
      released = true
      busy = false
      waiters.shift()?.()
    }
  }
  const run = async <T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> => {
    const release = await acquire(signal)
    try {
      signal.throwIfAborted()
      return await operation()
    } finally {
      release()
    }
  }
  const requireSource = () => {
    if (!raw) throw Error('observerSourceUnsupported')
    return raw
  }
  const decode = (
    page: Awaited<ReturnType<PersistenceObserverReadPort['scanBounded']>>,
    query: { fromSeq: number; limit: number; maxBytes: number; maxEventBytes: number },
    signal: AbortSignal,
    verified = false,
  ) => {
    if (
      !Array.isArray(page.rows) ||
      page.rows.length > Math.min(query.limit, 64) ||
      page.nextSeq !== query.fromSeq + page.rows.length ||
      page.rows.some(
        (row, index) => row.seq !== query.fromSeq + index || !(row.encoded instanceof Uint8Array),
      )
    )
      throw Error('observerSourceUnsupported')
    const bytes = page.rows.reduce((sum, row) => sum + row.encoded.byteLength, 0)
    if (bytes !== page.sourceBytes || (page.rows.length > 1 && bytes > Math.min(query.maxBytes, 1024 * 1024)))
      throw Error('observerSourceUnsupported')
    const events = page.rows.map((row) => {
      signal.throwIfAborted()
      if (row.encoded.byteLength > Math.min(query.maxEventBytes, 4 * 1024 * 1024))
        throw Error('eventTooLarge')
      const event = JSON.parse(utf8.decode(row.encoded)) as EventEnvelope
      if (event.seq !== row.seq || !parsedJsonWithin(event, 65536)) throw Error('observerSourceUnsupported')
      return event
    })
    if (!verified) return { events, sourceBytes: page.sourceBytes, nextSeq: page.nextSeq }
    // A snapshot page's rows passed its lease verification: additive chained row digests for the
    // trajectory projector. Null keeps absent legacy proof absent; nothing here reaches a wire.
    const rowIntegrity = page.rows.map((row) => ({
      seq: row.seq,
      digest: row.integrity && /^[a-f0-9]{64}$/.test(row.integrity.digest) ? row.integrity.digest : null,
    }))
    return { events, sourceBytes: page.sourceBytes, nextSeq: page.nextSeq, rowIntegrity }
  }
  return {
    ...(raw?.snapshot
      ? {
          snapshot: async (id: string, cut: number, signal: AbortSignal) => {
            const release = await acquire(signal)
            let lease: Awaited<ReturnType<NonNullable<PersistenceObserverReadPort['snapshot']>>>
            try {
              lease = await raw.snapshot!(id, cut, signal)
            } catch (error) {
              release()
              throw error
            }
            let closing: Promise<void> | undefined
            const close = () =>
              (closing ??= Promise.resolve()
                .then(() => lease.close())
                .finally(() => {
                  signal.removeEventListener('abort', cancel)
                  release()
                }))
            const cancel = () => {
              void close().catch(() => undefined)
            }
            signal.addEventListener('abort', cancel, { once: true })
            if (signal.aborted) {
              await close()
              signal.throwIfAborted()
            }
            return {
              scan: async (query: Parameters<typeof lease.scan>[0], signal: AbortSignal) =>
                decode(await lease.scan(query, signal), query, signal, true),
              integrityAt: (seq: number, signal: AbortSignal) => lease.integrityAt(seq, signal),
              close,
            }
          },
        }
      : {}),
    async list(cursor, limit, signal) {
      const page = await requireSource().list(cursor, limit, signal)
      return {
        items: page.items.map((row) => ({ sessionId: row.key, lastSeq: row.lastSeq })),
        ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
      }
    },
    async scan(id, query, signal) {
      return run(
        async () => decode(await requireSource().scanBounded(id, query, signal), query, signal),
        signal,
      )
    },
    integrityAt: (id, seq, signal) => run(() => requireSource().integrityAt(id, seq, signal), signal),
    async privacy(id, signal) {
      requireSource()
      signal.throwIfAborted()
      const result = await privacy(id, signal)
      if (
        !result ||
        typeof result.memory !== 'boolean' ||
        !Array.isArray(result.privateRoots) ||
        !result.privateRoots.length ||
        result.privateRoots.some((root) => typeof root !== 'string' || !root)
      )
        throw Error('observerPrivacyUnavailable')
      return result
    },
  }
}
