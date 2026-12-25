import { jcs, type McpStatus, validateResourceControlData } from '@agnes/protocol'
import type { McpLifecycleAdapter } from './adapters.js'
import type { McpOperation, McpRow } from './mcp.js'
import { mcpWorkerRows } from './mcp-definition-row.js'
import type { McpJournal, McpJournalStore } from './mcp-journal.js'
import { observedRow, status } from './mcp-observation.js'

type Request = { row: McpRow; controller: AbortController }
type Target = Readonly<{ serverId: string; revision: string }>
type BootConfirmation = Readonly<{
  invitation: string
  rows: readonly (Target & { sequence: number })[]
  isCurrent(): boolean
  isExpired(): boolean
  adopt(): void
}>
export type McpBootHandoff = Readonly<{
  signal: AbortSignal
  confirm(input: {
    snapshotRevision: string
    snapshotWasReplacedBy(revision: string): boolean
    targets: readonly Target[]
    signal: AbortSignal
  }): Promise<BootConfirmation | undefined>
}>
export type McpBootRecovery = McpBootHandoff & {
  profile: string
  publishSnapshot(): Promise<{
    revision: string
    currentRevision(): string | undefined
    matchesMcp(rows: string): boolean
    isCurrent(): boolean
  }>
}
type BootSequence = (profile: string, serverId: string, revision: string, invitation: string) => number

type Batch = {
  generation: number
  requests: Map<string, Request>
  operationIds: Set<string>
  boot?: { targets: Target[]; revoked: AbortController }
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
    private readonly bootSequence: BootSequence,
  ) {}

  nextGeneration(): number {
    return ++this.generation
  }

  async begin(profile: string, generation: number, allowHandoff: boolean): Promise<Batch | undefined> {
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
          status: status(
            serverId,
            'unavailable',
            row.desired === 'enabled' && row.trust !== 'trusted'
              ? { code: 'MCP_UNTRUSTED_REVISION', message: 'MCP connection awaits trust review' }
              : {
                  code: 'MCP_RESTART_REQUIRED',
                  message: 'MCP connection awaits current Host observation',
                },
          ),
        }
        servers[serverId] = updated
        if (updated.trust === 'trusted' && updated.desired === 'enabled')
          requests.set(serverId, { row: updated, controller: new AbortController() })
      }
      const batch: Batch = {
        generation,
        requests,
        operationIds: new Set(journal.operations.map(({ operation }) => operation.operationId)),
        ...(allowHandoff
          ? { boot: { targets: remoteTargets(journal), revoked: new AbortController() } }
          : {}),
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
    const boot = this.batches.get(profile)?.boot
    if (boot?.targets.some((target) => target.serverId === serverId)) boot.revoked.abort()
    this.observed(profile, serverId)
  }

  observed(profile: string, serverId: string, row?: McpRow): void {
    const batch = this.batches.get(profile)
    const request = batch?.requests.get(serverId)
    if (!batch || !request) return
    // A committed connecting observation can advance the original request's snapshot.
    // Compare the whole row so changes such as OAuth authorization still retire the request.
    if (
      row?.status.connectionState === 'connecting' &&
      !row.status.lastSafeError &&
      row.trust === 'trusted' &&
      row.desired === 'enabled'
    ) {
      const updated = { ...request.row, status: row.status }
      if (jcs(updated) === jcs(row)) {
        request.row = updated
        return
      }
    }
    batch.requests.delete(serverId)
    request.controller.abort()
  }

  finish(batch: Batch): void {
    batch.boot?.revoked.abort()
    delete batch.boot
    for (const request of batch.requests.values()) request.controller.abort()
    batch.requests.clear()
    batch.operationIds.clear()
  }

  async restore(
    profile: string,
    batch: Batch,
    getAdapter: () => McpLifecycleAdapter | undefined,
    boot?: McpBootRecovery,
  ): Promise<void> {
    if (boot && batch.boot?.targets.length) {
      boot.signal.throwIfAborted()
      const adapter = getAdapter()
      const snapshot = await boot.publishSnapshot()
      const recovery = { signal: boot.signal, matchesMcp: snapshot.matchesMcp }
      await this.restoreRequests(profile, batch, getAdapter, { ...recovery, nonRemoteOnly: true })
      if (await this.handoff(profile, batch, boot, snapshot, () => adapter === getAdapter())) return
      // Apply reloads every MCP row. Require a snapshot that includes even changes to servers
      // outside the remaining requests, so it cannot remount a row the journal has revoked.
      return this.restoreRequests(profile, batch, getAdapter, recovery)
    }
    await this.restoreRequests(profile, batch, getAdapter, boot)
  }

  private async restoreRequests(
    profile: string,
    batch: Batch,
    getAdapter: () => McpLifecycleAdapter | undefined,
    boot?: { signal: AbortSignal; nonRemoteOnly?: boolean; matchesMcp?(rows: string): boolean },
  ): Promise<void> {
    for (const [serverId, request] of batch.requests) {
      if (boot?.nonRemoteOnly && isRemote(request.row)) continue
      boot?.signal.throwIfAborted()
      const signal = boot
        ? AbortSignal.any([boot.signal, request.controller.signal])
        : request.controller.signal
      try {
        const started = await this.journal.inspect(profile, (journal) => {
          const adapter = getAdapter()
          const current = this.current(profile, serverId, batch, request, journal)
          if (!adapter || !current) return
          if (boot?.matchesMcp && !boot.matchesMcp(jcs(mcpWorkerRows(journal.servers)))) return
          // Dispatch under the journal's ordering, but release it while the Host is responding.
          return {
            adapter,
            reply: (async () =>
              adapter.reconcile({
                profile,
                serverId,
                definition: current.definition,
                enabled: true,
                signal,
              }))().catch(() => undefined),
          }
        })
        if (!started) continue
        const result = await started.reply
        if (!result) continue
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
            canCommit: () => started.adapter === getAdapter() && this.replyIsCurrent(signal),
          }
        })
      } finally {
        batch.requests.delete(serverId)
      }
    }
    boot?.signal.throwIfAborted()
  }

  private async handoff(
    profile: string,
    batch: Batch,
    boot: McpBootRecovery,
    snapshot: Awaited<ReturnType<McpBootRecovery['publishSnapshot']>>,
    adapterIsCurrent: () => boolean,
  ): Promise<boolean> {
    const candidate = batch.boot
    if (!candidate?.targets.length) return false
    const { targets, revoked } = candidate
    const signal = AbortSignal.any([boot.signal, revoked.signal])
    const targetsAreCurrent = (journal: McpJournal) => jcs(remoteTargets(journal)) === jcs(targets)
    const current = (journal: McpJournal) =>
      !signal.aborted &&
      this.generation === batch.generation &&
      this.batches.get(profile) === batch &&
      adapterIsCurrent() &&
      snapshot.isCurrent() &&
      targetsAreCurrent(journal) &&
      !journal.operations.some(
        ({ operation }) =>
          (operation.state === 'received' || operation.state === 'running') &&
          affectsStartupObservation(operation.kind) &&
          targets.some(({ serverId }) => operation.target === `mcp/${serverId}`),
      )
    if (!(await this.journal.inspect(profile, current))) return false
    // The Worker reports through the ordinary status observer while the journal queue is free.
    let confirmed: BootConfirmation | undefined
    try {
      confirmed = await boot.confirm({
        snapshotRevision: snapshot.revision,
        snapshotWasReplacedBy: (revision) =>
          revision !== snapshot.revision && revision === snapshot.currentRevision(),
        targets,
        signal,
      })
    } catch (error) {
      if (!boot.signal.aborted && revoked.signal.aborted && error === revoked.signal.reason) return false
      // The Worker can refuse a superseded publication using the same code as for other
      // refusals. Require independent daemon evidence before treating it as obsolete.
      if (
        !boot.signal.aborted &&
        (error as { code?: string } | null)?.code === 'E_MCP_BOOT_CONFIRM_REFUSED' &&
        (revoked.signal.aborted ||
          snapshot.currentRevision() !== snapshot.revision ||
          !(await this.journal.inspect(profile, targetsAreCurrent)))
      )
        return false
      throw error
    }
    const proof = confirmed
    if (!proof) return false
    return this.journal.inspect(profile, (journal) => {
      boot.signal.throwIfAborted()
      if (!current(journal)) return false
      if (
        !proof.isCurrent() ||
        proof.rows.length !== targets.length ||
        !targets.every(({ serverId, revision }) =>
          proof.rows.some(
            (row) =>
              row.serverId === serverId &&
              row.revision === revision &&
              this.bootSequence(profile, serverId, revision, proof.invitation) >= row.sequence,
          ),
        )
      )
        throw new Error('MCP boot observations did not confirm the current recovery batch')
      if (proof.isExpired()) return false
      proof.adopt()
      return true
    })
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

function isRemote(row: McpRow): boolean {
  return row.definition.transport.kind !== 'stdio'
}

function remoteTargets(journal: McpJournal): Target[] {
  return Object.values(journal.servers)
    .filter((row) => row.trust === 'trusted' && row.desired === 'enabled' && isRemote(row))
    .map(({ definition, revision }) => ({ serverId: definition.serverId, revision }))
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
