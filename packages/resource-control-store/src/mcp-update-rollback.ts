import { type McpStatus, type SafeError, validateResourceControlData } from '@agnes/protocol'
import type { McpLifecycleAdapter } from './adapters.js'
import type { McpOperation, McpRow } from './mcp.js'
import { onlyToolReviewsChanged } from './mcp-definition-row.js'
import type { McpJournalStore } from './mcp-journal.js'
import { mcpSignOutPending, status, validMcpRestoreObservation } from './mcp-observation.js'
import type { McpWorkerObservations } from './mcp-worker-observations.js'

type RollbackPorts = {
  journal: McpJournalStore
  observations: McpWorkerObservations
  adapter(): McpLifecycleAdapter | undefined
  retire(serverId: string): void
  observe(serverId: string, status: McpStatus): Promise<void>
}

export function recordedMcpRollback({ operation }: McpOperation): SafeError | undefined {
  if (operation.kind === '_agnes/v1/mcp.servers.update' && operation.state === 'running')
    return operation.lastSafeError
}

export async function restoreMcpUpdate(
  ports: RollbackPorts,
  profile: string,
  op: McpOperation,
  signal: AbortSignal,
  failure: SafeError,
  publish?: () => Promise<void>,
): Promise<(() => Promise<void>) | undefined> {
  if (op.operation.kind !== '_agnes/v1/mcp.servers.update') return
  const previous = op.params.previous as McpRow | undefined
  if (
    !previous ||
    typeof previous !== 'object' ||
    Array.isArray(previous) ||
    !validateResourceControlData('McpServerDefinitionInput', previous.definition).ok ||
    !validateResourceControlData('McpStatus', previous.status).ok
  )
    return
  const { journal, observations } = ports
  const serverId = op.operation.target.slice(4)
  let restored: { row: McpRow; reconcile: boolean } | undefined
  await journal.txn(profile, (j) => {
    const current = j.servers[serverId]
    const operation = j.operations.find((entry) => entry.operation.operationId === op.operation.operationId)
    if (
      operation?.operation.state !== 'running' ||
      operation.operation.lastSafeError ||
      !observations.isCurrent(signal) ||
      current?.revision !== op.operation.revision ||
      // Connection or publication failure must not undo a recorded security decision.
      onlyToolReviewsChanged(previous.definition, current.definition)
    )
      return { result: undefined }
    const prior = structuredClone(previous)
    const reconcile =
      prior.desired === 'enabled' && prior.trust === 'trusted' && !mcpSignOutPending(prior, j.operations)
    const row = reconcile ? { ...prior, status: status(serverId) } : prior
    // Keep the receipt running until publication, but durably record why this revision was
    // restored so recovery cannot interpret it as a newer, successful declaration.
    const failed = {
      ...operation,
      operation: { ...operation.operation, updatedAt: new Date().toISOString(), lastSafeError: failure },
    }
    return {
      next: {
        ...j,
        servers: { ...j.servers, [serverId]: row },
        operations: j.operations.map((entry) => (entry === operation ? failed : entry)),
      },
      result: undefined,
      canCommit: () => observations.isCurrent(signal),
      onCommit: () => {
        observations.rollback(signal, row.revision)
        ports.retire(serverId)
        restored = { row, reconcile }
      },
    }
  })
  if (!restored) return
  const { row, reconcile } = restored
  return async () => {
    // The Worker reads the published snapshot. A fresh observation of the restored revision
    // is required before the catalog becomes available again.
    await publish?.()
    const adapter = ports.adapter()
    if (reconcile && adapter && observations.isCurrent(signal)) {
      const result = await (async () =>
        adapter.reconcile({
          profile,
          serverId,
          definition: row.definition,
          enabled: true,
          signal,
        }))().catch(() => undefined)
      if (result && adapter === ports.adapter() && observations.replyIsCurrent(signal)) {
        const observed = result.status
        // The first-catalog wait may finish while this verified installation is still
        // connecting. Select its sequence so its later ready frame can publish the catalog.
        const waiting =
          observed.connectionState === 'connecting' &&
          !observed.lastSafeError &&
          observed.catalogRevision === null &&
          observed.toolCount === 0
        if (validMcpRestoreObservation(serverId, row.revision, observed, !!result.error && !waiting))
          await ports.observe(serverId, observed)
      }
    }
  }
}
