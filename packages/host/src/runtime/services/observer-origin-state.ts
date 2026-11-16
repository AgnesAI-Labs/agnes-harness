import type { HostSession } from '../lifecycle/host.js'

type Proof = Readonly<{ throughSeq: number; integrityDigest: string }>
type State = Readonly<{ session: HostSession; requiredSeq: number; generation: number; proof?: Proof }>
/** Same-producer opaque cells survive only their real current/held Core owner. */
export function createObserverOriginState() {
  const states = new WeakMap<object, State>()
  let owner: ((session: HostSession) => object | undefined) | undefined
  const get = (session: HostSession): State | undefined => {
    const key = owner?.(session)
    if (!key) return
    const before = states.get(key)
    if (!before || before.session === session) return before
    // Recognized replacement carries only the obligation. Every positive proof is rebuilt.
    const next = Object.freeze({
      session,
      requiredSeq: before.requiredSeq,
      generation: before.generation + 1,
    })
    states.set(key, next)
    return next
  }
  const capture = (session: HostSession) => {
    const key = owner?.(session)
    if (!key) throw Error('observerOriginIssuerRequired')
    get(session)
    return (requiredSeq: number) => {
      const before = states.get(key)
      const state = Object.freeze({
        session: before?.session ?? session,
        requiredSeq: Math.max(requiredSeq, before?.requiredSeq ?? 0),
        generation: (before?.generation ?? 0) + 1,
      })
      states.set(key, state)
      return state
    }
  }
  return {
    capture,
    bindOwner(resolve: NonNullable<typeof owner>) {
      if (owner) throw Error('observerOriginOwnerAlreadyBound')
      owner = resolve
    },
    get,
    mark: (session: HostSession, requiredSeq: number) => capture(session)(requiredSeq),
    complete(session: HostSession, captured: State, proof: Proof) {
      const key = owner?.(session)
      if (!key || get(session) !== captured || proof.throughSeq < captured.requiredSeq) return false
      states.set(key, Object.freeze({ ...captured, proof: Object.freeze({ ...proof }) }))
      return true
    },
  }
}
export type ObserverOriginState = ReturnType<typeof createObserverOriginState>
