import type { McpStatus, SafeError } from '@agnes/protocol'
import type { McpOperation, McpRow } from './mcp.js'

const needsReconnect = 'MCP_OAUTH_NEEDS_RECONNECT'

export function status(
  serverId: string,
  connectionState: McpStatus['connectionState'] = 'unavailable',
  error?: SafeError,
): McpStatus {
  return {
    serverId,
    connectionState,
    observedRevision: null,
    catalogRevision: null,
    toolCount: 0,
    observedAt: new Date().toISOString(),
    ...(error ? { lastSafeError: error } : {}),
  }
}

/** Connection and OAuth status reflect the same observation. Sign-out keeps OAuth pending. */
export function observedRow(row: McpRow, observed: McpStatus, signedOut = false): McpRow {
  const updated = { ...row, status: structuredClone(observed) }
  if (signedOut || row.definition.secretBinding.kind !== 'oauth') return updated
  if (observed.lastSafeError?.code === needsReconnect)
    return { ...updated, authorizationStatus: 'needs-reconnect' }
  if (observed.connectionState === 'ready') return { ...updated, authorizationStatus: 'authorized' }
  return updated
}

/** A broadcast can refresh the current row. Explicit commands publish their replies separately. */
export function workerObservedRow(
  row: McpRow,
  observed: McpStatus,
  operations: readonly McpOperation[],
): McpRow | undefined {
  if (
    observed.serverId !== row.definition.serverId ||
    row.trust === 'rejected' ||
    (observed.observedRevision !== null && observed.observedRevision !== row.revision) ||
    (observed.connectionState === 'ready' && observed.lastSafeError)
  )
    return

  const oauth = row.definition.secretBinding.kind === 'oauth'
  const target = `mcp/${observed.serverId}`
  const removed = oauth
    ? operations.findLastIndex(
        ({ operation }) =>
          operation.target === target &&
          operation.kind === '_agnes/v1/mcp.servers.remove' &&
          operation.state === 'succeeded',
      )
    : -1
  const currentOperations = oauth
    ? operations.filter(
        ({ operation }, index) =>
          operation.target === target &&
          operation.revision === row.revision &&
          (index > removed || operation.state === 'received' || operation.state === 'running'),
      )
    : []
  if (
    oauth &&
    ((row.authorizationStatus === undefined && row.status.lastSafeError?.code === needsReconnect) ||
      currentOperations.some(
        ({ operation }) =>
          operation.kind === '_agnes/v1/mcp.servers.oauth.signOut' &&
          (operation.state === 'received' ||
            operation.state === 'running' ||
            row.authorizationStatus === undefined),
      ))
  )
    return

  if (row.desired === 'disabled') {
    // A newly configured OAuth server can report sign-in before it is enabled. Only infer
    // authorization in that case so a connection or catalog cannot become visible while disabled.
    if (
      !oauth ||
      (observed.connectionState !== 'ready' && observed.lastSafeError?.code !== needsReconnect) ||
      currentOperations.some(
        ({ operation, params }) =>
          operation.kind === '_agnes/v1/mcp.servers.disable' ||
          (operation.kind === '_agnes/v1/mcp.servers.trust.set' && params.trust !== 'trusted'),
      )
    )
      return
    const { authorizationStatus } = observedRow(row, observed)
    if (authorizationStatus !== undefined) return { ...row, authorizationStatus }
    return
  }

  if (row.trust !== 'trusted' || observed.connectionState === 'disabled') return
  if (
    observed.connectionState === 'ready' &&
    (observed.observedRevision !== row.revision || !observed.catalogRevision)
  )
    return
  return observedRow(row, observed)
}
