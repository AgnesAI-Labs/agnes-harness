import { randomBytes } from 'node:crypto'
import { type McpStatus, validateResourceControlData } from '@agnes/protocol'
import type { McpOperation, McpRow } from './mcp.js'
import type { McpJournalStore } from './mcp-journal.js'
import { mcpSignOutPending, workerObservedRow } from './mcp-observation.js'
import { affectsStartupObservation } from './mcp-startup-recovery.js'

type Ticket = Readonly<{ id: string; revision: string }>
type Observation = Ticket & Readonly<{ sequence: number }>
type Worker = Readonly<{
  invitation: string
  bootIsCurrent: (serverId: string) => boolean
}>
/** A row can outlive the reporting link and its startup fence. */
type Confirmation = Readonly<{ invitation: string; observation: Observation }>
type Report = { confirmation: Confirmation; status: McpStatus }
type RowLifetime = {
  boundary: number
  pending: boolean
  undispatchedReconnect?: true
  selected?: Confirmation | undefined
  resume?: Confirmation
}
type Admission = {
  lifetime: RowLifetime | undefined
  ticket?: Ticket
  previous?: Confirmation
  reconnect?: boolean
  dispatched?: boolean
}
type Drive = {
  profile: string
  serverId: string
  revision: string
  admission: Admission
  reconnect: boolean
  recovered: boolean
  worker?: Worker
  recoveryWorker?: Worker
  reports: Map<string, Report>
  reply?: Confirmation
}

export type McpWorkerReport = Readonly<{
  invitation: string
  bootIsCurrent: (serverId: string) => boolean
  observation: Observation
}>

function confirm(invitation: string, { id, revision, sequence }: Observation): Confirmation {
  return { invitation, observation: { id, revision, sequence } }
}

export function changesMcpLifetime(kind: string, previous: McpRow | undefined, next: McpRow | undefined) {
  switch (kind) {
    case '_agnes/v1/mcp.servers.reconnect':
    case '_agnes/v1/mcp.servers.oauth.signOut':
    case '_agnes/v1/mcp.servers.remove':
      return true
    case '_agnes/v1/mcp.servers.create':
    case '_agnes/v1/mcp.servers.update':
      return previous?.revision !== next?.revision
    case '_agnes/v1/mcp.servers.enable':
    case '_agnes/v1/mcp.servers.disable':
      return previous?.desired !== next?.desired
    case '_agnes/v1/mcp.servers.trust.set':
      return previous?.trust !== next?.trust
    default:
      return false
  }
}

/** Daemon process state. Journal transactions own admissions and commits; nothing here is serialized. */
export class McpWorkerObservations {
  private boundary = 0
  private readonly rows = new Map<string, RowLifetime>()
  private readonly admitted = new Map<string, Admission>()
  private readonly drives = new WeakMap<AbortSignal, Drive>()
  private readonly links = new WeakMap<AbortSignal, () => boolean>()
  private readonly pending = new Map<string, Drive>()

  constructor(
    private readonly journal: McpJournalStore,
    private readonly recordStartupObservation: (profile: string, serverId: string, row: McpRow) => void,
  ) {}

  async observe(
    profile: string,
    statuses: readonly McpStatus[],
    isCurrent?: () => boolean,
    source?: McpWorkerReport,
    legacyBootIsCurrent?: (serverId: string) => boolean,
  ): Promise<void> {
    if (!statuses.every((status) => validateResourceControlData('McpStatus', status).ok))
      throw new Error('invalid worker MCP observation')
    for (const status of statuses) {
      const { serverId } = status
      await this.journal.txn(profile, (journal) => {
        if (isCurrent && !isCurrent()) return { result: undefined }
        const row = journal.servers[serverId]
        if (!row || (source && row.revision !== source.observation.revision)) return { result: undefined }
        if (
          (legacyBootIsCurrent || (source && source.observation.id === source.invitation)) &&
          journal.operations.some(
            ({ operation }) =>
              operation.target === `mcp/${serverId}` &&
              (operation.state === 'received' || operation.state === 'running') &&
              affectsStartupObservation(operation.kind) &&
              !this.admitted.has(operation.operationId),
          )
        )
          return { result: undefined }
        const guarded = source && isCurrent ? this.broadcast(profile, status, source, isCurrent) : undefined
        const current =
          guarded?.current ??
          (() =>
            !source &&
            (!isCurrent ||
              (isCurrent() && (legacyBootIsCurrent?.(serverId) ?? this.legacy(profile, serverId)))))
        if (!current()) return { result: undefined }
        const updated = workerObservedRow(row, status, journal.operations)
        if (!updated) {
          // Confirmation attests to an installation. A signed-out row can attest that it
          // has no catalog without changing the durable sign-in state or publishing tools.
          if (
            guarded &&
            source &&
            source.observation.id === source.invitation &&
            row.trust === 'trusted' &&
            row.desired === 'enabled' &&
            (status.connectionState === 'connecting' || status.connectionState === 'unavailable') &&
            (status.observedRevision === null || status.observedRevision === row.revision) &&
            status.catalogRevision === null &&
            status.toolCount === 0 &&
            mcpSignOutPending(row, journal.operations)
          )
            guarded.commit()
          return { result: undefined }
        }
        return {
          next: { ...journal, servers: { ...journal.servers, [serverId]: updated } },
          result: undefined,
          ...(isCurrent ? { canCommit: current } : {}),
          onCommit: () => {
            guarded?.commit()
            this.recordStartupObservation(profile, serverId, updated)
          },
        }
      })
    }
  }

  private key(profile: string, serverId: string) {
    return `${profile}/${serverId}`
  }

  boot(profile: string): (serverId: string) => boolean {
    const boundary = this.boundary
    const pending = new Map([...this.rows].filter(([, row]) => row.pending))
    return (serverId) => {
      const key = this.key(profile, serverId)
      const row = this.rows.get(key)
      const blocked = pending.get(key)
      return (
        (row?.boundary ?? 0) <= boundary &&
        (!blocked || (row === blocked && row.undispatchedReconnect === true))
      )
    }
  }

  bootSequence(profile: string, serverId: string, revision: string, invitation: string): number {
    const selected = this.rows.get(this.key(profile, serverId))?.selected
    return selected?.invitation === invitation &&
      selected.observation.id === invitation &&
      selected.observation.revision === revision
      ? selected.observation.sequence
      : 0
  }

  admit(profile: string, op: McpOperation, changes: boolean): void {
    const { operationId, revision, target } = op.operation
    const key = this.key(profile, target.slice(4))
    const prior = this.rows.get(key)
    if (!changes) {
      this.admitted.set(operationId, { lifetime: prior })
      return
    }
    const lifetime: RowLifetime = { boundary: ++this.boundary, pending: true }
    const previous = prior?.selected ?? prior?.resume
    this.rows.set(key, lifetime)
    this.pending.delete(key)
    this.admitted.set(operationId, {
      lifetime,
      ticket: { id: randomBytes(16).toString('hex'), revision },
      reconnect: op.operation.kind === '_agnes/v1/mcp.servers.reconnect',
      ...(previous ? { previous } : {}),
    })
  }

  drive(profile: string, op: McpOperation, signal: AbortSignal): void {
    const { operationId, revision, target, kind } = op.operation
    const serverId = target.slice(4)
    // An operation recovered from disk has no live in-process admission.
    const recovered = !this.admitted.has(operationId)
    if (recovered) this.admit(profile, op, kind !== '_agnes/v1/mcp.servers.test')
    const admission = this.admitted.get(operationId)
    if (!admission) throw new Error('missing MCP observation admission')
    const drive = {
      profile,
      serverId,
      revision,
      admission,
      reconnect: kind === '_agnes/v1/mcp.servers.reconnect',
      recovered,
      reports: new Map<string, Report>(),
    }
    this.drives.set(signal, drive)
    if (admission.ticket && this.isCurrent(signal)) this.pending.set(this.key(profile, serverId), drive)
  }

  settle(operationId: string): void {
    const admission = this.admitted.get(operationId)
    this.admitted.delete(operationId)
    if (admission?.ticket && admission.lifetime) {
      // Keep the boundary for boot fences that can still veto a late report.
      admission.lifetime.pending = false
      if (admission.reconnect && !admission.dispatched) {
        // The cancellation left the installation alone. A fresh frame still has to identify
        // either the previously witnessed installation or the live replacement's boot row.
        admission.lifetime.undispatchedReconnect = true
        if (admission.previous) admission.lifetime.resume = admission.previous
      }
      for (const [key, drive] of this.pending) if (drive.admission === admission) this.pending.delete(key)
    }
  }

  isCurrent(signal: AbortSignal): boolean {
    const drive = this.drives.get(signal)
    return (
      !signal.aborted &&
      (!drive ||
        (this.rows.get(this.key(drive.profile, drive.serverId))?.boundary ?? 0) ===
          (drive.admission.lifetime?.boundary ?? 0))
    )
  }

  command(signal: AbortSignal, isCurrent: () => boolean, worker?: Worker): Ticket | null {
    if (!this.isCurrent(signal) || !isCurrent()) throw new Error('MCP command was superseded')
    this.links.set(signal, isCurrent)
    const drive = this.drives.get(signal)
    if (!drive) return null
    if (worker) drive.worker = worker
    drive.admission.dispatched = true
    return drive.admission.ticket ?? null
  }

  /** A lost reconnect reply did not establish which installation survived. Read the current
   * Worker's installation using the ordinary snapshot apply, without another reconnect. */
  async confirmReconnect(
    signal: AbortSignal,
    worker: Worker,
    linkIsCurrent: () => boolean,
    read: () => Promise<{ status: McpStatus; observation: Observation | undefined }>,
  ): Promise<void> {
    const drive = this.drives.get(signal)
    if (!drive?.reconnect || !drive.worker) return
    const { profile, serverId, revision, admission } = drive
    const { ticket, previous, lifetime } = admission
    if (!ticket || !lifetime || drive.reply) return
    const key = this.key(profile, serverId)
    const current = () => linkIsCurrent() && this.rows.get(key) === lifetime
    const eligible = (row: McpRow | undefined) =>
      current() && row?.revision === revision && row.trust === 'trusted' && row.desired === 'enabled'
    const started = await this.journal.inspect(profile, (journal) => {
      if (!eligible(journal.servers[serverId])) return
      drive.recoveryWorker = worker
      this.pending.set(key, drive)
      return { reply: (async () => read())().catch(() => undefined) }
    })
    if (!started) return
    try {
      const result = await started.reply
      const observation = result?.observation
      if (!result || !observation || observation.revision !== revision) return
      const prior =
        previous?.invitation === worker.invitation &&
        observation.id === previous.observation.id &&
        observation.sequence >= previous.observation.sequence
      const boot =
        observation.id === worker.invitation && (!previous || worker.invitation !== drive.worker.invitation)
      if (!prior && !boot && (worker !== drive.worker || observation.id !== ticket.id)) return
      const reply = confirm(worker.invitation, observation)
      await this.journal.txn(profile, (journal) => {
        const row = journal.servers[serverId]
        if (!row || !eligible(row)) return { result: undefined }
        const last = lifetime.selected
        if (last?.invitation === reply.invitation && last.observation.sequence >= observation.sequence)
          return { result: undefined }
        const reported = drive.reports.get(observation.id)
        const newer =
          reported?.confirmation.invitation === reply.invitation &&
          reported.confirmation.observation.sequence > observation.sequence
            ? workerObservedRow(row, reported.status, journal.operations)
            : undefined
        const updated = newer ?? workerObservedRow(row, result.status, journal.operations)
        if (!updated) return { result: undefined }
        return {
          next: { ...journal, servers: { ...journal.servers, [serverId]: updated } },
          result: undefined,
          canCommit: current,
          onCommit: () => {
            lifetime.selected = newer && reported ? reported.confirmation : reply
            delete lifetime.resume
            this.recordStartupObservation(profile, serverId, updated)
          },
        }
      })
    } finally {
      if (this.pending.get(key) === drive) this.pending.delete(key)
    }
  }

  reply(signal: AbortSignal, observation: Observation | undefined): void {
    const drive = this.drives.get(signal)
    if (!drive?.worker) return
    const { ticket, previous } = drive.admission
    const selected = this.rows.get(this.key(drive.profile, drive.serverId))?.selected
    if (
      !this.isCurrent(signal) ||
      !this.replyIsCurrent(signal) ||
      (observation && observation.revision !== drive.revision) ||
      (ticket &&
        observation?.id !== ticket.id &&
        (!drive.reconnect ||
          !previous ||
          previous.invitation !== drive.worker.invitation ||
          observation?.id !== previous.observation.id ||
          observation.sequence < previous.observation.sequence)) ||
      (!ticket &&
        observation &&
        !(selected?.invitation === drive.worker.invitation && selected.observation.id === observation.id) &&
        !(observation.id === drive.worker.invitation && drive.worker.bootIsCurrent(drive.serverId)))
    )
      throw new Error('MCP reply did not confirm the current command')
    if (observation) drive.reply = confirm(drive.worker.invitation, observation)
  }

  reconnectObserved(signal: AbortSignal): boolean {
    return this.drives.get(signal)?.reply !== undefined
  }

  recovered(signal: AbortSignal): boolean {
    return this.drives.get(signal)?.recovered === true
  }

  replyIsCurrent(signal: AbortSignal): boolean {
    return !signal.aborted && (this.links.get(signal)?.() ?? true)
  }

  /** Checks both a received observation and its final synchronous journal replacement. */
  private broadcast(profile: string, status: McpStatus, source: McpWorkerReport, isCurrent: () => boolean) {
    const key = this.key(profile, status.serverId)
    const { invitation } = source
    if (!isCurrent()) return
    const confirmation = confirm(invitation, source.observation)
    const { observation } = confirmation
    const pending = this.pending.get(key)
    let lifetime = this.rows.get(key)
    const previous = pending?.admission.previous
    if (
      pending?.revision === observation.revision &&
      lifetime?.selected?.observation.id !== observation.id &&
      ((pending.worker?.invitation === invitation && pending.admission.ticket?.id === observation.id) ||
        (pending.reconnect &&
          ((previous?.invitation === invitation &&
            previous.observation.id === observation.id &&
            observation.sequence > previous.observation.sequence) ||
            (pending.recoveryWorker?.invitation === invitation && observation.id === invitation))))
    ) {
      if (
        observation.sequence > (pending.reports.get(observation.id)?.confirmation.observation.sequence ?? 0)
      )
        pending.reports.set(observation.id, { confirmation, status })
      return
    }
    const current = () => {
      const selected = lifetime?.selected ?? lifetime?.resume
      return (
        isCurrent() &&
        this.rows.get(key) === lifetime &&
        (selected?.invitation === invitation && selected.observation.id === observation.id
          ? observation.sequence > selected.observation.sequence
          : observation.id === invitation &&
            source.bootIsCurrent(status.serverId) &&
            selected?.invitation !== invitation)
      )
    }
    return {
      current,
      commit: () => {
        if (!lifetime) {
          lifetime = { boundary: 0, pending: false }
          this.rows.set(key, lifetime)
        }
        lifetime.selected = confirmation
        delete lifetime.resume
      },
    }
  }

  private legacy(profile: string, serverId: string): boolean {
    return !this.rows.get(this.key(profile, serverId))?.boundary
  }

  explicit(signal: AbortSignal, row: McpRow) {
    const drive = this.drives.get(signal)
    const reply = drive?.reply
    const key = drive && this.key(drive.profile, drive.serverId)
    let lifetime = key ? this.rows.get(key) : undefined
    const report = reply && drive?.reports.get(reply.observation.id)
    const newer =
      reply &&
      report &&
      report.confirmation.invitation === reply.invitation &&
      report.confirmation.observation.id === reply.observation.id &&
      report.confirmation.observation.sequence > reply.observation.sequence
        ? report
        : undefined
    const current = () => {
      if (!this.isCurrent(signal) || (drive && row.revision !== drive.revision)) return false
      if (!this.replyIsCurrent(signal)) throw new Error('shared session worker retired before MCP commit')
      const selected = lifetime?.selected
      return (
        !selected ||
        !reply ||
        selected.invitation !== reply.invitation ||
        selected.observation.id !== reply.observation.id ||
        selected.observation.sequence < reply.observation.sequence
      )
    }
    return {
      current,
      newer: newer?.status,
      commit: (usedNewer: boolean) => {
        if (!reply || !key) return
        if (!lifetime) {
          lifetime = { boundary: 0, pending: false }
          this.rows.set(key, lifetime)
        }
        lifetime.selected = usedNewer && newer ? newer.confirmation : reply
      },
    }
  }

  rollback(signal: AbortSignal, revision: string): void {
    const drive = this.drives.get(signal)
    if (!drive?.admission.ticket || !drive.admission.lifetime) return
    drive.admission.lifetime.selected = undefined
    // The failed installation and its queued reports cannot prove the restored revision.
    drive.admission.ticket = { id: randomBytes(16).toString('hex'), revision }
    drive.revision = revision
    drive.reports.clear()
    delete drive.reply
  }
}
