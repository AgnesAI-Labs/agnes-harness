import { randomUUID } from 'node:crypto'
import { jcs, type ObserverGrant } from '@agnes/protocol'
import type { AssemblyBase } from './assembly-options.js'
import type { StoresState } from './assembly-stores.js'
import type { RemoteSession } from './remote-session.js'
import type { WorkerPool } from './worker-pool.js'
/** Actual request callbacks stay in the home owner. A writer reply is only one part of admission. */
export function createObserverRequestGate(deps: {
  generation(): string
  current(id: string, channel: ObserverGrant['channel']): ObserverGrant | undefined
  verify(id: string, grant: ObserverGrant, attempt: string, signal: AbortSignal): Promise<void>
}) {
  const revisions = new Map<string, number>(),
    pending = new Map<string, { id: string; channel: ObserverGrant['channel']; abort: AbortController }>()
  let closed = false
  const fail = (): never => {
    throw Error('observerRequestFenced')
  }
  return {
    fence(id: string, channels: readonly ObserverGrant['channel'][] = ['otlp', 'usage', 'trajectory']): void {
      for (const channel of channels) {
        const key = `${id}:${channel}`
        revisions.set(key, (revisions.get(key) ?? 0) + 1)
      }
      for (const value of pending.values())
        if (value.id === id && channels.includes(value.channel)) value.abort.abort()
    },
    invalidate(channels: readonly ObserverGrant['channel'][] = ['otlp', 'usage', 'trajectory']): void {
      for (const entry of pending.values()) if (channels.includes(entry.channel)) entry.abort.abort()
    },
    async admit<T>(
      id: string,
      input: ObserverGrant,
      signal: AbortSignal,
      start: (signal: AbortSignal, beforeSend: () => boolean) => T | Promise<T>,
    ): Promise<T> {
      if (closed || pending.size >= 6 || signal.aborted) fail()
      const grant = structuredClone(input),
        generation = deps.generation(),
        revision = revisions.get(`${id}:${grant.channel}`) ?? 0
      const exact = () => {
        const current = deps.current(id, grant.channel)
        return current && jcs(current) === jcs(grant)
      }
      if (!exact()) fail()
      const attempt = randomUUID(),
        abort = new AbortController(),
        joined = AbortSignal.any([abort.signal, signal])
      pending.set(attempt, { id, channel: grant.channel, abort })
      try {
        await deps.verify(id, grant, attempt, joined)
        if (
          closed ||
          joined.aborted ||
          !pending.has(attempt) ||
          generation !== deps.generation() ||
          revision !== (revisions.get(`${id}:${grant.channel}`) ?? 0) ||
          !exact()
        )
          fail()
        // Transport retains this predicate through secret resolution, DNS and TLS. Only the
        // final synchronous HTTP boundary consumes it; admission alone cannot send bytes.
        let consumed = false
        const beforeSend = (): boolean => {
          if (consumed) return false
          consumed = true
          return (
            !closed &&
            !joined.aborted &&
            pending.has(attempt) &&
            generation === deps.generation() &&
            revision === (revisions.get(`${id}:${grant.channel}`) ?? 0) &&
            !!exact()
          )
        }
        return await start(joined, beforeSend)
      } finally {
        pending.delete(attempt)
      }
    },
    close(): void {
      closed = true
      for (const entry of pending.values()) entry.abort.abort()
    },
  }
}

/** Executable assembly binds admission to its current owner and the same source budget. */
export function createHomeObserverRequestGate(
  state: AssemblyBase & StoresState,
  pool: WorkerPool,
  withSourceBudget: <T>(
    id: string,
    signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
  ) => Promise<T>,
  session: (id: string, signal: AbortSignal) => Promise<RemoteSession>,
) {
  return createObserverRequestGate({
    generation: () => `${state.lock.owner.generation}:${pool.businessWorker()?.generation ?? 'closed'}`,
    // Missing trusted settings authority fails closed before transport admission.
    current: (id, channel) => state.o.observerRequestAuthority?.current(id, channel),
    verify: (id, grant, attempt, caller) =>
      withSourceBudget(id, caller, async (caller) => {
        const authority = state.o.observerRequestAuthority
        if (!authority) throw Error('observerReceiverUnverified')
        const credential = await authority.credential(id, caller)
        const backend = await session(id, caller)
        const reply = (await backend.observerCommand(
          'admitRequest',
          { grant, attempt },
          credential,
          caller,
        )) as { attempt?: string }
        if (reply?.attempt !== attempt) throw Error('observerRequestFenced')
      }),
  })
}
