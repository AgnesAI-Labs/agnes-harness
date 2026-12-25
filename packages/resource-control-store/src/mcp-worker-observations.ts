import { randomBytes } from 'node:crypto'
import { type McpStatus, validateResourceControlData } from '@agnes/protocol'
import type { McpOperation, McpRow } from './mcp.js'
import type { McpJournalStore } from './mcp-journal.js'
import { workerObservedRow } from './mcp-observation.js'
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
  selected?: Confirmation | undefined
}
type Admission = {
  lifetime: RowLifetime | undefined
  ticket?: Ticket
  previous?: Confirmation
}
type Drive = {
  profile: string
  serverId: string
  revision: string
  admission: Admission
  reconnect: boolean
  recovered: boolean
  worker?: Worker
  report?: Report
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
        if (!updated) return { result: undefined }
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
    const pending = new Set([...this.rows].filter(([, row]) => row.pending).map(([key]) => key))
    return (serverId) => {
      const key = this.key(profile, serverId)
      return !pending.has(key) && (this.rows.get(key)?.boundary ?? 0) <= boundary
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
    const lifetime = { boundary: ++this.boundary, pending: true }
    this.rows.set(key, lifetime)
    this.pending.delete(key)
    this.admitted.set(operationId, {
      lifetime,
      ticket: { id: randomBytes(16).toString('hex'), revision },
      ...(prior?.selected ? { previous: prior.selected } : {}),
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
    return drive.admission.ticket ?? null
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
    if (
      pending?.worker?.invitation === invitation &&
      pending.admission.ticket?.id === observation.id &&
      pending.revision === observation.revision &&
      lifetime?.selected?.observation.id !== observation.id &&
      observation.sequence > (pending.report?.confirmation.observation.sequence ?? 0)
    ) {
      pending.report = { confirmation, status }
      return
    }
    const current = () => {
      const selected = lifetime?.selected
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
    const report = drive?.report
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

  rollback(signal: AbortSignal): void {
    const drive = this.drives.get(signal)
    if (drive?.admission.lifetime) drive.admission.lifetime.selected = undefined
  }
}
