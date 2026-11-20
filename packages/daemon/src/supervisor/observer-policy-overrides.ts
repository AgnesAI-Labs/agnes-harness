import type {
  ObserverPolicyDocument,
  ObserverPolicyHead,
  ObserverPolicyMetadata,
  ObserverPolicyOwnerOptions,
} from './observer-policy-contract.js'
import { policyFailure, policyId, safeRevision } from './observer-policy-namespace.js'

/** Fixed backend-only negative operation; enabled selections remain the user's stored intent. */
export async function persistObserverTelemetryOverride(
  options: ObserverPolicyOwnerOptions,
  ports: {
    inspect(): Promise<{
      metadata: ObserverPolicyMetadata
      stored: { policy?: ObserverPolicyDocument; head?: ObserverPolicyHead }
    }>
    fence(channels: readonly ['usage', 'trajectory']): Promise<void>
    settled(): Promise<void>
  },
) {
  // The daemon fence is synchronous; this also proves the original Worker's priority denial.
  await ports.fence(['usage', 'trajectory'])
  const view = await ports.inspect(),
    previous = view.stored.policy
  if (
    view.metadata.evidence === 'unsafe' ||
    view.metadata.evidence === 'futureFormat' ||
    !previous ||
    view.stored.head?.phase !== 'settled' ||
    previous.bindingId !== view.metadata.bindingId
  )
    throw policyFailure('observerPolicyUnknown')
  const target = structuredClone(previous)
  if (!safeRevision(target.revision + 1)) throw policyFailure('observerRevisionChanged')
  target.revision++
  for (const channel of ['usage', 'trajectory'] as const) {
    target.minimumGrantRevisionByChannel[channel] = target.revision
    target.channels[channel].routeGeneration = target.revision
  }
  await options.store.commit(target, policyId(), 'configure', view.stored.head)
  await ports.settled()
}

/**
 * When the telemetry override is attempted again. Without a settled policy of this binding, an attempt
 * re-applies the same fence and is refused as an unknown policy, so a repeat is due only once the
 * stored policy changes. `unsettled` is the stored policy's identity while no settled policy of this
 * binding exists; with one (undefined), every tick attempts, as before.
 */
export function telemetryOverrideRetries() {
  let refused: string | undefined
  return {
    due: (unsettled: string | undefined) => unsettled === undefined || unsettled !== refused,
    refused(unsettled: string | undefined, error: unknown) {
      refused =
        unsettled !== undefined && error instanceof Error && error.message === 'observerPolicyUnknown'
          ? unsettled
          : undefined
    },
  }
}
