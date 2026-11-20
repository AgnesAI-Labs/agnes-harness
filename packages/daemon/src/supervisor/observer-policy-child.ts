import type { ObserverChildIdentity, ObserverChildOperators } from './observer-child-operators.js'
import type { ObserverChildTarget } from './observer-policy-command.js'
import type { ObserverGuardScope } from './observer-policy-guard.js'
import type { RuntimeLive, RuntimeOptions } from './observer-policy-runtime.js'

/** The Host's `otlp.child` reply: one live resident child, read only. */
export type ObserverChildLive = Readonly<{
  version: 1
  childSessionId: string
  parentSessionId: string
  creationId: string
  kind: 'spawn' | 'fork'
  boundarySeq: number
  childIncarnation: string
}>
function isLive(value: unknown, id: string): value is ObserverChildLive {
  const live = value as ObserverChildLive
  return (
    !!live &&
    typeof live === 'object' &&
    Object.keys(live).sort().join() ===
      'boundarySeq,childIncarnation,childSessionId,creationId,kind,parentSessionId,version' &&
    live.version === 1 &&
    live.childSessionId === id &&
    typeof live.parentSessionId === 'string' &&
    live.parentSessionId.length > 0 &&
    Buffer.byteLength(live.parentSessionId) <= 512 &&
    live.parentSessionId !== id &&
    typeof live.creationId === 'string' &&
    live.creationId.length > 0 &&
    Buffer.byteLength(live.creationId) <= 512 &&
    (live.kind === 'spawn' || live.kind === 'fork') &&
    Number.isSafeInteger(live.boundarySeq) &&
    live.boundarySeq > 0 &&
    typeof live.childIncarnation === 'string' &&
    /^[a-f0-9]{64}$/.test(live.childIncarnation)
  )
}

/** A3: only these owner cases may take the child branch, and only for channel 1. */
export function observerChildScope(scope: ObserverGuardScope | undefined) {
  return (
    !!scope &&
    (scope.method === 'get' ||
      scope.method === 'enrollContinuation' ||
      ((scope.method === 'activate' || scope.method === 'revoke') && scope.channel === 'otlp'))
  )
}

/**
 * Observer-only access to live resident children. It reads the captured Worker only, writes no ordinary
 * ownership row and is consulted only by the admin guard, the owner session commands, `current(id,
 * 'otlp')`, the nested policy authority, Observer requests and the OTLP runtime.
 */
export function createPolicyChildAccess(ctx: {
  options: RuntimeOptions
  live: RuntimeLive
  operators: ObserverChildOperators
}) {
  const { options, live, operators } = ctx
  const { state, pool } = options
  const parentOwner = (parentId: string) => {
    const owner = state.sessionOwnership.resolve(parentId)
    return owner?.active ? owner.principalId : undefined
  }
  // §16.8 and A3: no child lookup reaches the Worker unless channel 1 is enabled.
  const enabled = () => !!options.otlp && !!options.child && live.policy?.channels.otlp.enabled === true
  /**
   * A1: only with the currently captured Worker; never acquires a Worker, opens or wakes a session. Undefined
   * means the Host refused (no such live child); a transport failure throws and removes nothing (M-3).
   */
  const lookup = async (id: string, signal: AbortSignal) => {
    if (!pool.businessWorker()) throw Error('observerOwnerChanged')
    const value = await options.child!(id, signal)
    return isLive(value, id) ? value : undefined
  }
  /** An entry for a child that is no longer the same live object is removed after its work drains. */
  const reconcile = (id: string, child: ObserverChildLive | undefined) => {
    const entry = operators.peek(id)
    if (
      entry &&
      (!child ||
        entry.parentId !== child.parentSessionId ||
        entry.creationId !== child.creationId ||
        entry.childIncarnation !== child.childIncarnation)
    )
      operators.remove(id)
  }
  const resolve = async (id: string, principal: string, signal: AbortSignal) => {
    if (!enabled() || !operators.supported() || operators.ordinaryRow(id)) return undefined
    const child = await lookup(id, signal)
    reconcile(id, child)
    // Grandchildren are unsupported: a child's own children have a parent with no ordinary owner.
    if (!child || parentOwner(child.parentSessionId) !== principal || operators.ordinaryRow(id)) return
    return child
  }
  const target = (child: ObserverChildLive): ObserverChildTarget => ({
    parentId: child.parentSessionId,
    childIncarnation: child.childIncarnation,
  })
  /** Static per-use re-check: entry, captured Worker and Host, parent's active owner, no ordinary row. */
  const usable = (id: string) => {
    const entry = operators.get(id),
      worker = pool.businessWorker()
    return entry &&
      parentOwner(entry.parentId) === entry.principal &&
      worker?.link === entry.worker.link &&
      worker.generation === entry.worker.generation &&
      live.ack?.host === entry.host
      ? entry
      : undefined
  }
  return {
    /** The guard's child branch: the caller owns the live child's parent; never for other cases. */
    async guard(id: string, principal: string, scope: ObserverGuardScope | undefined, signal: AbortSignal) {
      if (!observerChildScope(scope)) return false
      try {
        return !!(await resolve(id, principal, signal))
      } catch {
        // No answer from the Worker: refuse this operation, keep the entry.
        signal.throwIfAborted()
        return false
      }
    },
    /** A2: an explicit `enrollContinuation` or `activate` registers (or exactly retries) its entry. */
    async begin(id: string, principal: string, signal: AbortSignal) {
      if (operators.full())
        for (const key of operators.ids()) {
          const answer = await lookup(key, signal).then(
            (child) => ({ child }),
            () => undefined,
          )
          if (answer) reconcile(key, answer.child)
        }
      const child = await resolve(id, principal, signal),
        worker = pool.businessWorker(),
        ack = live.ack
      if (
        !child ||
        !worker ||
        !ack ||
        worker.link !== ack.worker.link ||
        worker.generation !== ack.worker.generation
      )
        throw Error('observerAuthorityDenied')
      const identity: ObserverChildIdentity = {
        parentId: child.parentSessionId,
        creationId: child.creationId,
        childIncarnation: child.childIncarnation,
        principal,
        worker: { link: worker.link, generation: worker.generation },
        host: ack.host,
      }
      if (operators.register(id, identity).result === 'refused') throw Error('observerAuthorityDenied')
      return { target: target(child), identity }
    },
    /** `revoke` needs an existing entry for the same live child. */
    async existing(id: string, principal: string, signal: AbortSignal) {
      const child = await resolve(id, principal, signal),
        entry = operators.peek(id)
      if (!child || entry?.principal !== principal || entry.childIncarnation !== child.childIncarnation)
        throw Error('observerAuthorityDenied')
      return { target: target(child), identity: entry }
    },
    /**
     * I-2: an operated child is reconciled only while the Host confirms it is the same live child object the
     * entry names; otherwise its entry ends. A transport failure throws and removes nothing.
     */
    async live(id: string, signal: AbortSignal) {
      const entry = usable(id)
      if (!entry) return false
      const child = await lookup(id, signal)
      reconcile(id, child)
      return !!child && usable(id) === entry
    },
    inert: operators.inert,
    remove: operators.remove,
    removeAll: operators.removeAll,
    /** For `current(id, 'otlp')`: the usable entry is operated by this principal. */
    current: (id: string, principal: string) => usable(id)?.principal === principal,
    /** A usable entry, for the nested policy authority and Observer requests. */
    usable,
  }
}
export type PolicyChildAccess = ReturnType<typeof createPolicyChildAccess>
