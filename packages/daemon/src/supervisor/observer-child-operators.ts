import type { SessionPrincipalOwnership } from '@agnes/daemon-foundation/storage/session-ownership'

/** The attempt identity of one operator entry; every field comes from live server state. */
export type ObserverChildIdentity = Readonly<{
  parentId: string
  creationId: string
  childIncarnation: string
  /** The parent's active ordinary owner. */
  principal: string
  worker: Readonly<{ link: object; generation: number }>
  host: string
}>
export type ObserverChildRegistration =
  | Readonly<{ result: 'new' | 'retry' }>
  | Readonly<{ result: 'refused'; reason: 'ordinaryRow' | 'conflict' | 'capacity' }>

type Entry = { identity: ObserverChildIdentity; inert: boolean; removing: boolean }
const same = (a: ObserverChildIdentity, b: ObserverChildIdentity) =>
  a.parentId === b.parentId &&
  a.creationId === b.creationId &&
  a.childIncarnation === b.childIncarnation &&
  a.principal === b.principal &&
  a.worker.link === b.worker.link &&
  a.worker.generation === b.worker.generation &&
  a.host === b.host

/**
 * Daemon-memory record that a principal operates one live child for Observer purposes only. It never
 * writes an ordinary ownership row, so listing, service open, reclaim and permissions never see it.
 */
export function createObserverChildOperators(
  ownership: Pick<SessionPrincipalOwnership, 'reservationState'>,
  options: {
    limit?: number
    /** Static re-check of an entry's captured Worker and Host, used before refusing for capacity. */
    current?(identity: ObserverChildIdentity): boolean
    /** The entry's referenced work; the entry stays charged until it settles. */
    drained?(childId: string): Promise<unknown>
  } = {},
) {
  const limit = options.limit ?? 512,
    entries = new Map<string, Entry>()
  const supported = () => typeof ownership?.reservationState === 'function'
  const ordinaryRow = (childId: string) => !supported() || ownership.reservationState?.(childId) !== undefined
  const remove = (childId: string) => {
    const entry = entries.get(childId)
    if (!entry || entry.removing) return
    entry.removing = true
    const done = () => {
      if (entries.get(childId) === entry) entries.delete(childId)
    }
    void Promise.resolve(options.drained?.(childId)).then(done, done)
  }
  return {
    supported,
    /** Any reservation for the id, pending or active, or no way to prove there is none. */
    ordinaryRow,
    /** Check and insert in one synchronous step: no await between them. */
    register(childId: string, identity: ObserverChildIdentity): ObserverChildRegistration {
      if (ordinaryRow(childId)) return { result: 'refused', reason: 'ordinaryRow' }
      const existing = entries.get(childId)
      if (existing) {
        if (existing.removing || !same(existing.identity, identity))
          return { result: 'refused', reason: 'conflict' }
        existing.inert = false
        return { result: 'retry' }
      }
      if (entries.size >= limit) {
        for (const [key, entry] of entries)
          if (options.current && !options.current(entry.identity)) remove(key)
        return { result: 'refused', reason: 'capacity' }
      }
      entries.set(childId, { identity, inert: false, removing: false })
      return { result: 'new' }
    },
    /** A usable entry: present, not inert, not being removed, and still no ordinary row for the id. */
    get(childId: string): ObserverChildIdentity | undefined {
      const entry = entries.get(childId)
      return entry && !entry.inert && !entry.removing && !ordinaryRow(childId) ? entry.identity : undefined
    },
    /** Any entry not being removed, inert or not; for revoke and the liveness re-check. */
    peek(childId: string): ObserverChildIdentity | undefined {
      const entry = entries.get(childId)
      return entry && !entry.removing ? entry.identity : undefined
    },
    /** An unknown outcome: the entry enables no grant use until an exact retry or removal. */
    inert(childId: string, identity: ObserverChildIdentity) {
      const entry = entries.get(childId)
      if (entry && same(entry.identity, identity)) entry.inert = true
    },
    remove,
    removeAll() {
      for (const key of entries.keys()) remove(key)
    },
    ids: () => [...entries.keys()],
    size: () => entries.size,
    full: () => entries.size >= limit,
  }
}
export type ObserverChildOperators = ReturnType<typeof createObserverChildOperators>
