import type { HostSession } from '../lifecycle/host.js'

type Proof = Readonly<{ throughSeq: number; integrityDigest: string }>
type State = Readonly<{ requiredSeq: number; generation: number; proof?: Proof }>
/** One actual Host producer owns both the synchronous fence and the repaired prefix. */
export function createObserverOriginState() {
  const states = new WeakMap<HostSession, State>()
  return {
    get: (session: HostSession) => states.get(session),
    mark(session: HostSession, requiredSeq: number) {
      const before = states.get(session)
      const state = Object.freeze({ requiredSeq, generation: (before?.generation ?? 0) + 1 })
      states.set(session, state)
      return state
    },
    complete(session: HostSession, captured: State, proof: Proof) {
      if (states.get(session) !== captured || proof.throughSeq < captured.requiredSeq) return false
      states.set(session, Object.freeze({ ...captured, proof: Object.freeze({ ...proof }) }))
      return true
    },
  }
}
export type ObserverOriginState = ReturnType<typeof createObserverOriginState>
