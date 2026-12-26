import { type McpStatus, type SafeError, validateResourceControlData } from '@agnes/protocol'
import type { McpOperation, McpRow } from './mcp.js'

const needsReconnect = 'MCP_OAUTH_NEEDS_RECONNECT'

export function signedOutStatus(serverId: string): McpStatus {
  return status(serverId, 'unavailable', {
    code: needsReconnect,
    message: 'MCP server needs sign-in',
  })
}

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

export function validMcpRestoreObservation(
  serverId: string,
  revision: string,
  observed: McpStatus,
  failed: boolean,
): boolean {
  if (!validateResourceControlData('McpStatus', observed).ok || observed.serverId !== serverId) return false
  if (observed.observedRevision !== null && observed.observedRevision !== revision) return false
  if (observed.connectionState === 'ready')
    return (
      !failed &&
      !observed.lastSafeError &&
      observed.observedRevision === revision &&
      !!observed.catalogRevision
    )
  return observed.connectionState !== 'disabled' && (!failed || observed.connectionState === 'unavailable')
}

function currentOAuthOperations(row: McpRow, operations: readonly McpOperation[]) {
  const target = `mcp/${row.definition.serverId}`
  const removed = operations.findLastIndex(
    ({ operation }) =>
      operation.target === target &&
      operation.kind === '_agnes/v1/mcp.servers.remove' &&
      operation.state === 'succeeded',
  )
  return operations.filter(
    ({ operation }, index) =>
      operation.target === target &&
      operation.revision === row.revision &&
      (index > removed || operation.state === 'received' || operation.state === 'running'),
  )
}

function signOutPending(row: McpRow, currentOperations: readonly McpOperation[]): boolean {
  return (
    (row.authorizationStatus === undefined && row.status.lastSafeError?.code === needsReconnect) ||
    currentOperations.some(
      ({ operation }) =>
        operation.kind === '_agnes/v1/mcp.servers.oauth.signOut' &&
        (operation.state === 'received' ||
          operation.state === 'running' ||
          row.authorizationStatus === undefined),
    )
  )
}

export function mcpSignOutPending(row: McpRow, operations: readonly McpOperation[]): boolean {
  return (
    row.definition.secretBinding.kind === 'oauth' &&
    signOutPending(row, currentOAuthOperations(row, operations))
  )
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
  const currentOperations = oauth ? currentOAuthOperations(row, operations) : []
  if (oauth && signOutPending(row, currentOperations)) return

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
