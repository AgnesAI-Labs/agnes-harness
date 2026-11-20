import type { HostSession } from '../lifecycle/host.js'

type Proof = Readonly<{ throughSeq: number; integrityDigest: string }>
type State = Readonly<{
  session: HostSession
  requiredSeq: number
  generation: number
  /** Advanced only by 'other' marks and a replacement; origin marks and witness completion carry it. */
  fence: number
  proof?: Proof
}>
/** Same-producer opaque cells survive only their real current/held Core owner. */
export function createObserverOriginState() {
  const states = new WeakMap<object, State>()
  let owner: ((session: HostSession) => object | undefined) | undefined
  // Every advance takes a fresh value, so a published binding never matches a later fence.
  let fences = 0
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
      fence: ++fences,
    })
    states.set(key, next)
    return next
  }
  /** `cause`: a committed child origin, or anything else (rebind restore, birth seeding). */
  const capture = (session: HostSession, cause: 'origin' | 'other' = 'other') => {
    const key = owner?.(session)
    if (!key) throw Error('observerOriginIssuerRequired')
    get(session)
    return (requiredSeq: number) => {
      const before = states.get(key)
      const state = Object.freeze({
        session: before?.session ?? session,
        requiredSeq: Math.max(requiredSeq, before?.requiredSeq ?? 0),
        generation: (before?.generation ?? 0) + 1,
        fence: cause === 'origin' ? (before?.fence ?? 0) : ++fences,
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
    /** Read-only: the fence of this exact session object; a cell held by another object never matches. */
    fence(session: HostSession) {
      const key = owner?.(session),
        state = key && states.get(key)
      if (!state) return 0
      return state.session === session ? state.fence : Number.NaN
    },
    mark: (session: HostSession, requiredSeq: number, cause: 'origin' | 'other' = 'other') =>
      capture(session, cause)(requiredSeq),
    complete(session: HostSession, captured: State, proof: Proof) {
      const key = owner?.(session)
      if (!key || get(session) !== captured || proof.throughSeq < captured.requiredSeq) return false
      states.set(key, Object.freeze({ ...captured, proof: Object.freeze({ ...proof }) }))
      return true
    },
  }
}
export type ObserverOriginState = ReturnType<typeof createObserverOriginState>
