import { jcs, validateAgainst } from '@agnes/protocol'
import { ObserverAdminChannel } from '@agnes/protocol/gen/app-server'
import type {
  ObserverAdminChannelName,
  ObserverPolicyDocument,
  ObserverPolicyOwnerOptions,
  ObserverPolicySessionSnapshot,
} from './observer-policy-contract.js'

const channels = ['otlp', 'usage'] as const
function closed(value: unknown, keys: string): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join() === keys.split(',').sort().join()
  )
}
/** Bounded current metadata only. The owning backend derives whole-grant/source/continuity status. */
export async function observerPolicySessionSnapshot(
  options: ObserverPolicyOwnerOptions,
  sessionId: string | undefined,
  policy: ObserverPolicyDocument,
  context: unknown,
): Promise<ObserverPolicySessionSnapshot | undefined> {
  if (!sessionId || !options.session?.snapshot) return undefined
  try {
    const value = await options.session.snapshot(sessionId, structuredClone(policy), context)
    if (
      !closed(value, 'sessionId,policyNamespaceId,policyRevision,channels,canEnrollContinuation') ||
      value.sessionId !== sessionId ||
      value.policyNamespaceId !== policy.policyNamespaceId ||
      value.policyRevision !== policy.revision ||
      typeof value.canEnrollContinuation !== 'boolean' ||
      !closed(value.channels, channels.join())
    )
      return undefined
    for (const channel of channels) {
      const row = value.channels[channel]
      if (
        !(closed(row, 'state,canActivate,canRevoke') || closed(row, 'state,reason,canActivate,canRevoke')) ||
        !validateAgainst(ObserverAdminChannel, { ...row, enabled: false, canConfigure: false }).ok
      )
        return undefined
    }
    if (Buffer.byteLength(jcs(value)) > 16 * 1024) return undefined
    return structuredClone(value) as ObserverPolicySessionSnapshot
  } catch {
    return undefined
  }
}
export function observerPolicyChannelSnapshot(
  options: ObserverPolicyOwnerOptions,
  policy: ObserverPolicyDocument,
  source: ObserverPolicySessionSnapshot | undefined,
  channel: ObserverAdminChannelName,
  readOnly: boolean,
): ObserverAdminChannel {
  const selected = policy.channels[channel],
    status = source?.channels[channel]
  // Usage records on this device only: it has no destination, even when an older policy named one.
  const local = channel === 'usage' && selected.enabled
  const destinationId = channel === 'otlp' ? selected.destinationId : undefined
  const destination = destinationId ? options.destination?.(channel, destinationId) : undefined
  const denied = !selected.enabled
  const routeSupported =
    !destinationId ||
    (destination?.approved === true &&
      (destination.configurationDigest === undefined ||
        destination.configurationDigest === selected.configurationDigest))
  const reason =
    denied || local
      ? undefined
      : !routeSupported
        ? 'receiverUnverified'
        : !status
          ? 'observerSourceUnsupported'
          : status.reason
  return {
    enabled: selected.enabled,
    ...(destinationId ? { destinationId } : {}),
    ...(destination && /^[a-zA-Z0-9.:[\]-]{1,253}$/.test(destination.endpointHost)
      ? { endpointHost: destination.endpointHost }
      : {}),
    state: denied ? 'denied' : local ? 'local' : !routeSupported || !status ? 'blocked' : status.state,
    ...(reason ? { reason } : {}),
    canActivate:
      !readOnly &&
      !denied &&
      !!destinationId &&
      destination?.approved === true &&
      status?.canActivate === true &&
      typeof options.session?.activate === 'function',
    canRevoke: !readOnly && status?.canRevoke === true && typeof options.session?.revoke === 'function',
    canConfigure: !readOnly && channel === 'usage',
  }
}
