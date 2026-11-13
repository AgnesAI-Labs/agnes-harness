import { randomUUID } from 'node:crypto'
import { jcs, type ObserverGrant } from '@agnes/protocol'
/** Actual request callbacks stay in the home owner. A writer reply is only one part of admission. */
export function createObserverRequestGate(deps: {
  generation(): string
  current(id: string, channel: ObserverGrant['channel']): ObserverGrant | undefined
  verify(id: string, grant: ObserverGrant, attempt: string, signal: AbortSignal): Promise<void>
}) {
  const revisions = new Map<string, number>(),
    pending = new Map<string, { id: string; abort: AbortController }>()
  let closed = false
  const fail = (): never => {
    throw Error('observerRequestFenced')
  }
  return {
    fence(id: string): void {
      revisions.set(id, (revisions.get(id) ?? 0) + 1)
      for (const [key, value] of pending)
        if (value.id === id) {
          value.abort.abort()
          pending.delete(key)
        }
    },
    invalidate(): void {
      for (const entry of pending.values()) entry.abort.abort()
      pending.clear()
    },
    async admit<T>(
      id: string,
      input: ObserverGrant,
      signal: AbortSignal,
      start: (signal: AbortSignal) => T | Promise<T>,
    ): Promise<T> {
      if (closed || pending.size >= 6 || signal.aborted) fail()
      const grant = structuredClone(input),
        generation = deps.generation(),
        revision = revisions.get(id) ?? 0
      const exact = () => {
        const current = deps.current(id, grant.channel)
        return current && jcs(current) === jcs(grant)
      }
      if (!exact()) fail()
      const attempt = randomUUID(),
        abort = new AbortController(),
        joined = AbortSignal.any([abort.signal, signal])
      pending.set(attempt, { id, abort })
      try {
        await deps.verify(id, grant, attempt, joined)
        if (
          closed ||
          joined.aborted ||
          !pending.has(attempt) ||
          generation !== deps.generation() ||
          revision !== (revisions.get(id) ?? 0) ||
          !exact()
        )
          fail()
        // Consume before calling transport. No await is allowed between these checks and start.
        return await start(joined)
      } finally {
        pending.delete(attempt)
      }
    },
    close(): void {
      closed = true
      for (const entry of pending.values()) entry.abort.abort()
      pending.clear()
    },
  }
}
