import { jcs, type McpStatus, validateResourceControlData } from '@agnes/protocol'
import type { McpLifecycleAdapter } from './adapters.js'
import type { McpOperation, McpRow } from './mcp.js'
import type { McpJournal, McpJournalStore } from './mcp-journal.js'
import { observedRow, status } from './mcp-observation.js'

type Request = { row: McpRow; controller: AbortController }
type Batch = {
  generation: number
  requests: Map<string, Request>
  operationIds: Set<string>
}

export function affectsStartupObservation(kind: McpOperation['operation']['kind']): boolean {
  return kind !== '_agnes/v1/mcp.servers.test' && kind !== '_agnes/v1/resources.operation.cancel'
}

/** Owns only the requests that restore departed Host observations. */
export class McpStartupRecovery {
  private generation = 0
  private readonly batches = new Map<string, Batch>()

  constructor(
    private readonly journal: McpJournalStore,
    private readonly replyIsCurrent: (signal: AbortSignal) => boolean,
  ) {}

  nextGeneration(): number {
    return ++this.generation
  }

  async begin(profile: string, generation: number): Promise<Batch | undefined> {
    return this.journal.txn(profile, (journal) => {
      const prior = this.batches.get(profile)
      if (prior && prior.generation >= generation) return { next: journal, result: undefined }

      // Retire the departed Host's observations and capture the eligible requests together.
      // Replayed operations can still establish current observations before these requests run.
      const servers = { ...journal.servers }
      const requests = new Map<string, Request>()
      for (const [serverId, row] of Object.entries(journal.servers)) {
        if (row.desired === 'disabled' && row.status.connectionState === 'disabled') continue
        const updated = {
          ...row,
          status: status(serverId, 'unavailable', {
            code: 'MCP_RESTART_REQUIRED',
            message: 'MCP connection awaits current Host observation',
          }),
        }
        servers[serverId] = updated
        if (updated.trust === 'trusted' && updated.desired === 'enabled')
          requests.set(serverId, { row: updated, controller: new AbortController() })
      }
      const batch = {
        generation,
        requests,
        operationIds: new Set(journal.operations.map(({ operation }) => operation.operationId)),
      }
      return {
        next: { ...journal, servers },
        result: batch,
        onCommit: () => {
          this.batches.set(profile, batch)
          if (prior) this.finish(prior)
        },
      }
    })
  }

  retire(profile: string, serverId: string): void {
    const requests = this.batches.get(profile)?.requests
    if (!requests) return
    const request = requests.get(serverId)
    if (!request) return
    requests.delete(serverId)
    request.controller.abort()
  }

  finish(batch: Batch): void {
    for (const request of batch.requests.values()) request.controller.abort()
    batch.requests.clear()
    batch.operationIds.clear()
  }

  async restore(
    profile: string,
    batch: Batch,
    getAdapter: () => McpLifecycleAdapter | undefined,
  ): Promise<void> {
    for (const [serverId, request] of batch.requests) {
      try {
        const started = await this.journal.inspect(profile, (journal) => {
          const adapter = getAdapter()
          const current = this.current(profile, serverId, batch, request, journal)
          if (!adapter || !current) return
          // Dispatch under the journal's ordering, but release it while the Host is responding.
          return {
            adapter,
            reply: adapter.reconcile({
              profile,
              serverId,
              definition: current.definition,
              enabled: true,
              signal: request.controller.signal,
            }),
          }
        })
        if (!started) continue
        const result = await started.reply
        const observed = structuredClone(result.status)
        if (!validObservation(serverId, request.row.revision, observed, !!result.error)) continue
        await this.journal.txn(profile, (journal) => {
          const row =
            started.adapter === getAdapter()
              ? this.current(profile, serverId, batch, request, journal)
              : undefined
          return {
            next: row
              ? { ...journal, servers: { ...journal.servers, [serverId]: observedRow(row, observed) } }
              : journal,
            result: undefined,
            canCommit: () =>
              started.adapter === getAdapter() && this.replyIsCurrent(request.controller.signal),
          }
        })
      } catch {
        // Keep the unavailable restart status or the newer observation already in the journal.
      } finally {
        batch.requests.delete(serverId)
      }
    }
  }

  private current(
    profile: string,
    serverId: string,
    batch: Batch,
    request: Request,
    journal: McpJournal,
  ): McpRow | undefined {
    const row = journal.servers[serverId]
    // Ticket identity also fences equal-value changes that a fresh journal row cannot distinguish.
    if (
      this.batches.get(profile) !== batch ||
      batch.requests.get(serverId) !== request ||
      request.controller.signal.aborted ||
      row?.definition.serverId !== serverId ||
      row.trust !== 'trusted' ||
      row.desired !== 'enabled' ||
      jcs(row) !== jcs(request.row) ||
      journal.operations.some(
        ({ operation }) =>
          operation.target === `mcp/${serverId}` &&
          affectsStartupObservation(operation.kind) &&
          (!batch.operationIds.has(operation.operationId) ||
            operation.state === 'received' ||
            operation.state === 'running'),
      )
    )
      return undefined
    return row
  }
}

function validObservation(serverId: string, revision: string, observed: McpStatus, failed: boolean): boolean {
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
