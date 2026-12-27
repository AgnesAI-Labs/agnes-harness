import type { Failure, Lease, Method, MethodCall } from '@agnes/cua-contract'

type Refusal = Extract<
  Failure,
  | 'STALE_TARGET'
  | 'USER_BUSY'
  | 'DESKTOP_QUEUE_TIMEOUT'
  | 'DENIED'
  | 'CONTROL_LOST'
  | 'PARTIAL'
  | 'READBACK_FAILED'
  | 'TIMEOUT'
>
type Interruption = Extract<Refusal, 'STALE_TARGET' | 'USER_BUSY' | 'CONTROL_LOST' | 'DENIED'>
export type HelperFault =
  | Refusal
  | 'lost-receipt'
  | 'malformed-receipt'
  | { readonly afterDispatch: Interruption }
type Reply = (payload: unknown) => void

// One script per simulated connection. The peer owns framing and authentication.
// Key work faults by operation ID so sibling leases cannot consume each other's script.
export function createHelperScript(disconnect: () => void) {
  const faults = new Map<string, HelperFault>()
  const revoked = new Set<string>()
  const unclean = new Set<string>()
  const held = new Map<Method, (send: () => void) => void>()
  const dispatches: string[] = []
  const interrupted: { operationId: string; cause: Interruption }[] = []

  return {
    disconnect,
    dispatches: dispatches as readonly string[],
    interrupted: interrupted as ReadonlyArray<(typeof interrupted)[number]>,
    inject(operationId: string, fault: HelperFault) {
      if (faults.has(operationId)) throw Error('operation already scripted')
      faults.set(operationId, fault)
    },
    revoke(lease: Lease) {
      revoked.add(lease.id)
    },
    grantCurrent: (lease: Lease) => !revoked.has(lease.id),
    failCleanup(lease: Lease) {
      unclean.add(lease.id)
    },
    cleanupFailed: (leaseId: string) => unclean.has(leaseId),

    // Hold the next reply of this method before sealing it. Release is explicit
    // so the control lane can finish cancellation ahead of a late work reply.
    hold(method: Method) {
      if (held.has(method)) throw Error('reply already held')
      let release: (() => void) | undefined
      held.set(method, (send) => {
        release = send
      })
      return () => {
        if (!release) throw Error('no pending reply')
        const send = release
        release = undefined
        send()
      }
    },
    deliver(method: Method, send: () => void) {
      const delay = held.get(method)
      held.delete(method)
      if (delay) delay(send)
      else send()
    },
    operate(
      call: MethodCall,
      dispatch: (reply: Reply) => void,
      reply: Reply,
      refuse: (code: Refusal | 'UNKNOWN_OUTCOME') => void,
    ) {
      const id = call.operationId
      const fault = faults.get(id)
      faults.delete(id)
      if (
        fault === 'STALE_TARGET' ||
        fault === 'USER_BUSY' ||
        fault === 'DESKTOP_QUEUE_TIMEOUT' ||
        fault === 'DENIED' ||
        fault === 'CONTROL_LOST'
      )
        return refuse(fault)

      // Never deduplicate in the fixture. A client replay must be observable.
      dispatches.push(id)
      dispatch((payload) => {
        // Let the receiver observe the actual request (including any prefix)
        // before replacing its response with the scripted failure.
        if (fault === 'PARTIAL' || fault === 'READBACK_FAILED' || fault === 'TIMEOUT') return refuse(fault)
        // Only the peer can see which interruption followed the effect. The
        // sender must not get a refusal that implies it is safe to retry.
        if (typeof fault === 'object') {
          interrupted.push({ operationId: id, cause: fault.afterDispatch })
          return refuse('UNKNOWN_OUTCOME')
        }
        if (fault === 'lost-receipt') return disconnect()
        reply(fault === 'malformed-receipt' ? { result: {} } : payload)
      })
    },
  }
}
