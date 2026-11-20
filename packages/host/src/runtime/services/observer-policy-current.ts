import type { ObserverGrant } from '@agnes/protocol'
import { jcs } from '@agnes/protocol'
import type { createObserverPolicyCurrent } from '@agnes/system-node/observer-policy-current'

type Physical = ReturnType<typeof createObserverPolicyCurrent>
type Known = NonNullable<ReturnType<Physical['check']>['settled']>
type Expected = {
  policyNamespaceId: string
  grant: ObserverGrant
  routeGeneration: number
  configurationDigest: string
  destinationKey: string
}
/**
 * New-session admission from the same physical policy the daemon owner writes. `admits` reads it
 * afresh (a few bounded metadata reads, once per session open); `observing` is that last answer for
 * hot paths such as per-append wake hints. Without readable policy nothing is admitted.
 */
export function createHostObserverAdmission(physical: Pick<Physical, 'observing'> | undefined) {
  let last = physical?.observing() ?? false
  return {
    admits(): boolean {
      last = physical?.observing() ?? false
      return last
    },
    observing: () => last,
  }
}
export type HostObserverAdmission = ReturnType<typeof createHostObserverAdmission>

/** One readonly physical metadata cache, shared by the bounded local scopes; never permission. */
export function createHostObserverPolicyCurrent(physical: Physical) {
  let known: Known | undefined, registryIdentity: string | undefined
  const read = () => {
    const current = physical.check(known?.policy, 'otlp', known?.head)
    if (!current.registryIdentity || (registryIdentity && current.registryIdentity !== registryIdentity))
      return
    registryIdentity ??= current.registryIdentity
    if (current.settled) {
      const next = current.settled
      if (
        known &&
        next.policy.bindingId === known.policy.bindingId &&
        next.policy.policyNamespaceId === known.policy.policyNamespaceId &&
        next.policy.revision < known.policy.revision
      )
        return
      known = next
      return { known, current: true }
    }
    return known ? { known, current: current.current } : undefined
  }
  return {
    bind(expected: Expected) {
      const first = read()
      const permitted = (value: Known) => {
        const policy = value.policy,
          selection = policy.channels.otlp
        return (
          expected.grant.channel === 'otlp' &&
          policy.policyNamespaceId === expected.policyNamespaceId &&
          policy.minimumGrantRevisionByChannel.otlp <= expected.grant.policyRevision &&
          expected.grant.policyRevision <= policy.revision &&
          selection.enabled &&
          selection.destinationId === expected.grant.destinationId &&
          selection.destinationId === expected.destinationKey &&
          selection.routeGeneration === expected.routeGeneration &&
          selection.configurationDigest === expected.configurationDigest
        )
      }
      if (!first?.current || !permitted(first.known)) return
      const binding = first.known.policy.bindingId,
        floor = first.known.policy.minimumGrantRevisionByChannel.otlp,
        selection = jcs(first.known.policy.channels.otlp),
        abort = new AbortController()
      return Object.freeze({
        signal: abort.signal,
        current() {
          if (abort.signal.aborted) return false
          const next = read()
          if (!next) {
            abort.abort()
            return false
          }
          const same =
            next.known.policy.bindingId === binding &&
            next.known.policy.policyNamespaceId === expected.policyNamespaceId &&
            next.known.policy.minimumGrantRevisionByChannel.otlp === floor &&
            jcs(next.known.policy.channels.otlp) === selection
          if (!same) {
            abort.abort()
            return false
          }
          return next.current && permitted(next.known)
        },
      })
    },
  }
}
