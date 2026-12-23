import type { McpStatus, SafeError } from '@agnes/protocol'
import type { McpRow } from './mcp.js'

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
  if (observed.lastSafeError?.code === 'MCP_OAUTH_NEEDS_RECONNECT')
    return { ...updated, authorizationStatus: 'needs-reconnect' }
  if (observed.connectionState === 'ready') return { ...updated, authorizationStatus: 'authorized' }
  return updated
}
