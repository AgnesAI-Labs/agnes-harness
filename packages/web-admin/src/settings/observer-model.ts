import type {
  AdminObservabilityResult,
  ObserverAdminChannel,
  ObserverAdminSnapshot,
  ObserverUsageLocalStatus,
} from '@agnes/protocol/gen/app-server'

export type ObserverReady = Extract<ObserverAdminSnapshot, { state: 'ready' }>
export type ObserverTone = 'ok' | 'warn' | 'error' | 'muted'
/** A card's status: a tone, a catalog key (`key`) for the tag and an optional catalog key explaining it. */
export type ObserverStatus = { tone: ObserverTone; key: string; reason?: string | undefined }

export const observerReady = (snapshot: ObserverAdminSnapshot | undefined): ObserverReady | undefined =>
  snapshot?.state === 'ready' ? snapshot : undefined

/** True while any channel is enabled: the Observer runs only then. */
export const observerOn = (snapshot: ObserverAdminSnapshot | undefined) => {
  const ready = observerReady(snapshot)
  return !!ready && Object.values(ready.channels).some((channel) => channel.enabled)
}

/** Whether an unknown setup saw an earlier namespace, rather than a home never set up. */
export const observerHadSetup = (snapshot: ObserverAdminSnapshot | undefined) =>
  !!snapshot && 'precondition' in snapshot && !!snapshot.precondition?.observedPolicyNamespaceId

/** The setup this snapshot offers: none, a first setup, or a new one that abandons earlier permissions. */
export function observerSetup(snapshot: ObserverAdminSnapshot | undefined): 'first' | 'new' | undefined {
  if (!snapshot || snapshot.state === 'ready' || snapshot.readOnly || !snapshot.precondition) return undefined
  if (snapshot.canFirstSetup) return 'first'
  return snapshot.canNewNamespace ? 'new' : undefined
}

const blocked = (channel: ObserverAdminChannel): ObserverStatus => ({
  tone: 'warn',
  key: 'blocked',
  reason: channel.reason,
})
/** An enabled channel's delivery state for a destination or a session, each with its fixed reason. */
function delivery(channel: ObserverAdminChannel, active: string): ObserverStatus {
  if (channel.state === 'active') return { tone: 'ok', key: active }
  if (channel.state === 'blocked') return blocked(channel)
  if (channel.state === 'pending') return { tone: 'warn', key: 'statePending', reason: channel.reason }
  if (channel.state === 'discarded') return { tone: 'muted', key: 'stateDiscarded', reason: channel.reason }
  return { tone: 'muted', key: 'notGranted', reason: channel.reason }
}

/** Channel 1 for the whole home. Delivery health refines an enabled channel only. */
export function otlpStatus(
  snapshot: ObserverAdminSnapshot | undefined,
  legacy: AdminObservabilityResult | undefined,
): ObserverStatus {
  const channel = observerReady(snapshot)?.channels.otlp
  // Saved settings an earlier version enabled stay inactive until the owner turns them on again.
  const saved = legacy?.settings.enabled ? 'otlpSavedInactive' : undefined
  if (!channel) return { tone: 'muted', key: 'off', reason: saved ?? 'setupFirst' }
  if (!channel.enabled) return { tone: 'muted', key: 'off', reason: saved }
  const health = [legacy?.health.status, legacy?.workerHealth?.status]
  if (health.includes('rejected')) return { tone: 'error', key: 'rejected' }
  if (health.includes('backoff')) return { tone: 'warn', key: 'retrying' }
  return { tone: 'ok', key: 'on' }
}

/** Pending, dropped and last success of the App Server and session Worker exporters together. */
export function otlpDelivery(legacy: AdminObservabilityResult | undefined) {
  const rows = [legacy?.health, legacy?.workerHealth].filter((row) => row !== undefined)
  const last = rows
    .map((row) => row.lastExportAt)
    .filter((value): value is string => !!value && Number.isFinite(Date.parse(value)))
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0]
  return {
    pending: rows.reduce((sum, row) => sum + row.queued, 0),
    dropped: rows.reduce((sum, row) => sum + row.dropped, 0),
    lastSuccess: last,
  }
}

/** The collector host: the backend's sanitized host, else the saved endpoint's host. */
export function otlpDestination(
  snapshot: ObserverAdminSnapshot | undefined,
  legacy: AdminObservabilityResult | undefined,
): string | undefined {
  const host = observerReady(snapshot)?.channels.otlp.endpointHost
  if (host) return host
  const endpoint = legacy?.settings.endpoint ?? legacy?.settings.tracesEndpoint
  if (!endpoint) return undefined
  try {
    return new URL(endpoint).host || undefined
  } catch {
    return undefined
  }
}

/** Channel 2 local recording: enabled usage without a destination records on this device. */
export function usageStatus(snapshot: ObserverAdminSnapshot | undefined): ObserverStatus {
  const channel = observerReady(snapshot)?.channels.usage
  if (!channel) return { tone: 'muted', key: 'off', reason: 'setupFirst' }
  return channel.enabled ? { tone: 'ok', key: 'recording' } : { tone: 'muted', key: 'off' }
}

/** Optional external usage sending, gated until a verified receiver and a destination exist. */
export function usageExternalStatus(snapshot: ObserverAdminSnapshot | undefined): ObserverStatus {
  const channel = observerReady(snapshot)?.channels.usage
  if (snapshot?.telemetryDisabled) return { tone: 'muted', key: 'unavailable', reason: 'telemetryDisabled' }
  if (!channel?.destinationId) return { tone: 'muted', key: 'unavailable', reason: 'receiverUnverified' }
  if (!channel.enabled) return { tone: 'muted', key: 'off' }
  return delivery(channel, 'sending')
}

/**
 * Channel 3 for the whole home. It needs a verified receiving service: without one (production
 * today) it stays unavailable, and an enabled policy whose route lost approval shows as blocked.
 */
export function trajectoryStatus(snapshot: ObserverAdminSnapshot | undefined): ObserverStatus {
  const channel = observerReady(snapshot)?.channels.trajectory
  if (!channel) return { tone: 'muted', key: 'off', reason: 'setupFirst' }
  if (snapshot?.telemetryDisabled) return { tone: 'muted', key: 'unavailable', reason: 'telemetryDisabled' }
  if (channel.enabled)
    return channel.reason === 'receiverUnverified'
      ? { tone: 'warn', key: 'blocked', reason: 'trajectoryReceiverUnverified' }
      : { tone: 'ok', key: 'on' }
  if (!channel.destinationId)
    return { tone: 'muted', key: 'unavailable', reason: 'trajectoryReceiverUnverified' }
  return { tone: 'muted', key: 'off' }
}

/** One session's state in an enabled channel: granted, not granted, or blocked with a reason. */
export function sessionStatus(channel: ObserverAdminChannel | undefined): ObserverStatus | undefined {
  return channel?.enabled ? delivery(channel, 'granted') : undefined
}

/** The stored records' state for one session. */
export function localRecordsStatus(status: ObserverUsageLocalStatus | undefined): ObserverStatus | undefined {
  if (!status) return undefined
  // The daemon marks a session blocked while it materializes or rebuilds its records: in progress.
  if (
    status.state === 'blocked' &&
    (status.reason === 'observerProjectionPending' || status.reason === 'observerRebuildPending')
  )
    return { tone: 'warn', key: 'local.updating', reason: status.reason }
  const tone: ObserverTone = status.state === 'active' ? 'ok' : status.state === 'blocked' ? 'warn' : 'muted'
  return { tone, key: `local.${status.state}`, reason: status.reason }
}

/** Exact UTF-8 byte length of the records shown, the same bytes the daemon stored. */
export const recordBytes = (records: readonly string[]) =>
  records.reduce((sum, record) => sum + new TextEncoder().encode(record).length, 0)
