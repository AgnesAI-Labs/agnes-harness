import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { assertCurrentPackageFormat, PackageError, type PackageSource } from '@agnes/package-manager'
import {
  jcs,
  type PackageAdminDataName,
  type PackageAdminError,
  type PackageInstalledDescriptor,
  type PackageOperation,
  type PackagePreview,
  rpcError,
  validatePackageAdminData,
} from '@agnes/protocol'
import { renameWriteThrough } from '@agnes/system-node'

export type PackageOperationKind = PackageOperation['operation']
export type PackageOperationState = PackageOperation['state']
export type PackageOperationIdentity = Readonly<{
  principalId: string
  installer?: 'agent'
  clientId: string
  commandId: string
}>
export type PackageOperationRequest = Readonly<{
  kind: PackageOperationKind
  params: Record<string, unknown>
}>
export type PackageOperationRecovery = Readonly<{
  /** The version/integrity fact which proves a rollback committed before a crash. */
  rollbackTargetIntegrity?: string
  /** The installed fact recorded before a destructive remove can begin. */
  removeTargetIntegrity?: string
  /** Canonical sources verified together before an update transaction commits. */
  updateTargets?: readonly Readonly<{ id: string; source: PackageSource; identity: string }>[]
}>
export type StoredPackageOperation = Readonly<{
  operation: PackageOperation
  identity: PackageOperationIdentity
  payloadHash: string
  request: PackageOperationRequest
  recovery?: PackageOperationRecovery
  cancelRequested?: boolean
}>

type StoredCancel = Readonly<{
  identity: PackageOperationIdentity
  payloadHash: string
  operationId: string
  params: Record<string, unknown>
}>
type Journal = { version: 1; operations: StoredPackageOperation[]; cancels: StoredCancel[] }

const terminal = new Set<PackageOperationState>(['completed', 'failed', 'cancelled', 'rolled-back'])
export const packageOperationTerminal = (state: PackageOperationState): boolean => terminal.has(state)

/**
 * A settled operation, and with it its command identity, stays for seven days: the window in which a
 * client retries a lost receipt or reads the outcome back, even after a weekend away. Pending work is
 * never reclaimed, and a cancel command lives as long as its operation.
 */
const RETENTION_MS = 7 * 86_400_000
const CAPACITY = 10_000

function reclaim(journal: Journal, now: string): void {
  const at = Date.parse(now)
  // An unreadable time keeps the record: `NaN >= RETENTION_MS` is false.
  journal.operations = journal.operations.filter(
    (entry) =>
      !packageOperationTerminal(entry.operation.state) ||
      !(at - Date.parse(entry.operation.updatedAt) >= RETENTION_MS),
  )
  const retained = new Set(journal.operations.map((entry) => entry.operation.operationId))
  journal.cancels = journal.cancels.filter((entry) => retained.has(entry.operationId))
}

/** Every record left after reclaim is pending or inside its replay window, so a full journal stays full. */
function refuseWhenFull(records: readonly unknown[]): void {
  if (records.length >= CAPACITY)
    throw rpcError('SEMANTIC_REJECTED', {
      reason: 'E_PACKAGE_STATE',
      detail: { reason: 'operation-journal-full' },
    })
}

const paramsDataName: Record<PackageOperationKind, PackageAdminDataName> = {
  inspect: 'PackageInspectParams',
  install: 'PackageInstallParams',
  trust: 'PackageTrustParams',
  untrust: 'PackageUntrustParams',
  enable: 'PackageEnableParams',
  disable: 'PackageDisableParams',
  update: 'PackageUpdateParams',
  rollback: 'PackageRollbackParams',
  remove: 'PackageRemoveParams',
}
const action = (value: unknown): value is PackageOperationKind =>
  typeof value === 'string' && Object.hasOwn(paramsDataName, value)
const identity = (value: unknown): value is PackageOperationIdentity => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    (row.installer === undefined || row.installer === 'agent') &&
    typeof row.principalId === 'string' &&
    row.principalId.length > 0 &&
    row.principalId.length <= 256 &&
    typeof row.clientId === 'string' &&
    row.clientId.length > 0 &&
    row.clientId.length <= 128 &&
    typeof row.commandId === 'string' &&
    row.commandId.length > 0 &&
    row.commandId.length <= 128
  )
}
const payloadHash = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const integrity = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:sha256-[a-f0-9]{64}|sha512-[A-Za-z0-9+/]{86}==)$/.test(value)
const methodByKind: Record<PackageOperationKind, string> = {
  inspect: '_agnes/v1/packages.inspect',
  install: '_agnes/v1/packages.install',
  trust: '_agnes/v1/packages.trust',
  untrust: '_agnes/v1/packages.untrust',
  enable: '_agnes/v1/packages.enable',
  disable: '_agnes/v1/packages.disable',
  update: '_agnes/v1/packages.update',
  rollback: '_agnes/v1/packages.rollback',
  remove: '_agnes/v1/packages.remove',
}
function computedPayloadHash(kind: PackageOperationKind, params: Record<string, unknown>): string {
  const { clientId: _clientId, commandId: _commandId, ...payload } = params
  return createHash('sha256')
    .update(jcs({ method: methodByKind[kind], payload }), 'utf8')
    .digest('hex')
}
function computedCancelPayloadHash(params: Record<string, unknown>): string {
  const { clientId: _clientId, commandId: _commandId, ...payload } = params
  return createHash('sha256')
    .update(jcs({ method: '_agnes/v1/packages.operation.cancel', payload }), 'utf8')
    .digest('hex')
}
const request = (value: unknown): value is PackageOperationRequest => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    action(row.kind) &&
    !!row.params &&
    typeof row.params === 'object' &&
    !Array.isArray(row.params) &&
    validatePackageAdminData(paramsDataName[row.kind], row.params).ok
  )
}
const validOperation = (value: unknown): value is PackageOperation => {
  assertCurrentPackageFormat(value)
  return validatePackageAdminData('PackageOperation', value).ok
}
const clone = <T>(value: T): T => structuredClone(value)

/** The journal file without derived read-only facts. `bundledOrigin` is recomputed from the reviewed
 * tree, never coordination state; an older release validates this file against its own closed schemas
 * and would refuse the whole journal over it, so it stays in this process's memory only. A record read
 * back from disk, after a restart or a failed write, omits it and shows the ordinary source review.
 * The required MCP connections, their configured state and the status naming them are kept out for
 * the same reason: they are read again on the next list. */
type Derived = {
  bundledOrigin?: unknown
  mcpRequirements?: unknown
  presentation?: { requiredMcp?: unknown }
  primaryStatus?: { reasonCode?: unknown }
}
const hasDerived = (value: Derived | undefined) =>
  value !== undefined &&
  (value.bundledOrigin !== undefined ||
    value.mcpRequirements !== undefined ||
    value.presentation?.requiredMcp !== undefined ||
    value.primaryStatus?.reasonCode === 'mcp-required')
export function legacyPackageContributions(
  contributions: PackagePreview['contributions'],
): PackagePreview['contributions'] {
  if (
    !contributions.some(
      (item) =>
        'client' in item && (item.client?.supportsAdditiveUi !== undefined || 'authoredClientFields' in item),
    )
  )
    return contributions
  return contributions.map((item) => {
    if (
      !('client' in item) ||
      !item.client ||
      (item.client.supportsAdditiveUi === undefined && !('authoredClientFields' in item))
    )
      return item
    const { supportsAdditiveUi: _supported, handoffs: _handoffs, ...client } = item.client
    if (item.kind !== 'client') return { ...item, client }
    const { authoredClientFields: _fields, ...contribution } = item
    return { ...contribution, client }
  })
}

function withoutDerived<T extends Derived>(value: T): T {
  const { bundledOrigin: _, mcpRequirements: _requirements, ...rest } = value
  if (rest.presentation?.requiredMcp !== undefined) {
    const { requiredMcp: _required, ...presentation } = rest.presentation
    rest.presentation = presentation
  }
  if (rest.primaryStatus?.reasonCode === 'mcp-required') delete rest.primaryStatus
  return rest as T
}
function persisted(journal: Journal): Journal {
  return {
    ...journal,
    operations: journal.operations.map((entry) => {
      const { preview, installed } = entry.operation
      if (!hasDerived(preview) && !hasDerived(installed)) return entry
      return {
        ...entry,
        operation: {
          ...entry.operation,
          ...(preview ? { preview: withoutDerived(preview) } : {}),
          ...(installed ? { installed: withoutDerived(installed) } : {}),
        },
      }
    }),
  }
}

function validUpdateTargets(value: unknown, params: Record<string, unknown>): boolean {
  const ids = [params.id, ...((params.dependents as { id: string }[] | undefined) ?? []).map(({ id }) => id)]
  return (
    Array.isArray(value) &&
    value.length === ids.length &&
    value.every(
      (target, index) =>
        target &&
        Object.keys(target).length === 3 &&
        target.id === ids[index] &&
        validatePackageAdminData('PackageSource', target.source).ok &&
        payloadHash(target.identity),
    )
  )
}

function validStoredOperation(value: unknown): value is StoredPackageOperation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  const stored = row.request as PackageOperationRequest
  const current = row.operation as PackageOperation
  const actor = row.identity as PackageOperationIdentity
  const params = stored.params
  return (
    Object.keys(row).every((key) =>
      ['operation', 'identity', 'payloadHash', 'request', 'recovery', 'cancelRequested'].includes(key),
    ) &&
    validOperation(row.operation) &&
    identity(row.identity) &&
    payloadHash(row.payloadHash) &&
    request(row.request) &&
    computedPayloadHash(stored.kind, params) === row.payloadHash &&
    current.operation === stored.kind &&
    current.profile === params.profile &&
    actor.clientId === params.clientId &&
    actor.commandId === params.commandId &&
    (row.recovery === undefined ||
      (!!row.recovery &&
        typeof row.recovery === 'object' &&
        !Array.isArray(row.recovery) &&
        Object.keys(row.recovery as Record<string, unknown>).every((key) =>
          ['rollbackTargetIntegrity', 'removeTargetIntegrity', 'updateTargets'].includes(key),
        ) &&
        ((row.recovery as Record<string, unknown>).rollbackTargetIntegrity === undefined ||
          integrity((row.recovery as Record<string, unknown>).rollbackTargetIntegrity)) &&
        ((row.recovery as Record<string, unknown>).removeTargetIntegrity === undefined ||
          integrity((row.recovery as Record<string, unknown>).removeTargetIntegrity)) &&
        ((row.recovery as Record<string, unknown>).updateTargets === undefined ||
          (stored.kind === 'update' &&
            validUpdateTargets((row.recovery as Record<string, unknown>).updateTargets, params))))) &&
    (row.cancelRequested === undefined || typeof row.cancelRequested === 'boolean')
  )
}

function validCancel(value: unknown): value is StoredCancel {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    Object.keys(row).every((key) => ['identity', 'payloadHash', 'operationId', 'params'].includes(key)) &&
    identity(row.identity) &&
    payloadHash(row.payloadHash) &&
    typeof row.operationId === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(row.operationId) &&
    !!row.params &&
    typeof row.params === 'object' &&
    !Array.isArray(row.params) &&
    validatePackageAdminData('PackageOperationCancelParams', row.params).ok &&
    (row.params as Record<string, unknown>).operationId === row.operationId &&
    (row.params as Record<string, unknown>).clientId ===
      (row.identity as PackageOperationIdentity).clientId &&
    (row.params as Record<string, unknown>).commandId ===
      (row.identity as PackageOperationIdentity).commandId &&
    computedCancelPayloadHash(row.params as Record<string, unknown>) === row.payloadHash
  )
}

function validJournal(value: unknown): value is Journal {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    Object.keys(row).every((key) => ['version', 'operations', 'cancels'].includes(key)) &&
    row.version === 1 &&
    Array.isArray(row.operations) &&
    row.operations.length <= CAPACITY &&
    row.operations.every(validStoredOperation) &&
    Array.isArray(row.cancels) &&
    row.cancels.length <= CAPACITY &&
    row.cancels.every(validCancel) &&
    new Set(row.operations.map((entry) => entry.operation.operationId)).size === row.operations.length
  )
}

export type OperationAdmission =
  | Readonly<{ state: 'new'; record: StoredPackageOperation }>
  | Readonly<{ state: 'existing'; record: StoredPackageOperation }>
  | Readonly<{ state: 'conflict' }>
export type CancelAdmission =
  | Readonly<{ state: 'new'; operationId: string }>
  | Readonly<{ state: 'existing'; operationId: string }>
  | Readonly<{ state: 'conflict' }>

export interface PackageOperationStore {
  /** `now` (default: the wall clock) dates the reclaim of settled records; pass the caller's clock. */
  admit(input: {
    operation: PackageOperation
    identity: PackageOperationIdentity
    payloadHash: string
    request: PackageOperationRequest
    now?: string
  }): Promise<OperationAdmission>
  admitCancel(input: {
    identity: PackageOperationIdentity
    payloadHash: string
    operationId: string
    params: Record<string, unknown>
    now?: string
  }): Promise<CancelAdmission>
  get(profile: string, operationId: string): Promise<StoredPackageOperation | undefined>
  pending(): Promise<StoredPackageOperation[]>
  update(
    operationId: string,
    mutate: (current: StoredPackageOperation) => StoredPackageOperation,
  ): Promise<StoredPackageOperation>
}

/** A compact, atomic package-operation journal. It records coordination facts, never desired state. */
export class FilePackageOperationStore implements PackageOperationStore {
  private journal: Journal | undefined
  private tail = Promise.resolve()

  constructor(private readonly directory: string) {}

  async admit(input: {
    operation: PackageOperation
    identity: PackageOperationIdentity
    payloadHash: string
    request: PackageOperationRequest
    now?: string
  }): Promise<OperationAdmission> {
    return this.write(async (journal) => {
      reclaim(journal, input.now ?? new Date().toISOString())
      const existing = journal.operations.find(
        (entry) =>
          entry.identity.principalId === input.identity.principalId &&
          entry.identity.clientId === input.identity.clientId &&
          entry.identity.commandId === input.identity.commandId,
      )
      if (existing) {
        if (
          existing.request.kind !== input.request.kind ||
          existing.payloadHash !== input.payloadHash ||
          existing.identity.installer !== input.identity.installer
        )
          return { state: 'conflict' }
        return { state: 'existing', record: clone(existing) }
      }
      refuseWhenFull(journal.operations)
      const record: StoredPackageOperation = {
        operation: clone(input.operation),
        identity: clone(input.identity),
        payloadHash: input.payloadHash,
        request: clone(input.request),
      }
      if (!validStoredOperation(record)) throw new Error('package operation admission is invalid')
      journal.operations.push(record)
      return { state: 'new', record: clone(record) }
    })
  }

  async admitCancel(input: {
    identity: PackageOperationIdentity
    payloadHash: string
    operationId: string
    params: Record<string, unknown>
    now?: string
  }): Promise<CancelAdmission> {
    return this.write(async (journal) => {
      const { now = new Date().toISOString(), ...command } = input
      reclaim(journal, now)
      const existing = journal.cancels.find(
        (entry) =>
          entry.identity.principalId === input.identity.principalId &&
          entry.identity.clientId === input.identity.clientId &&
          entry.identity.commandId === input.identity.commandId,
      )
      if (existing) {
        if (existing.operationId !== input.operationId || existing.payloadHash !== input.payloadHash)
          return { state: 'conflict' }
        return { state: 'existing', operationId: existing.operationId }
      }
      refuseWhenFull(journal.cancels)
      const record: StoredCancel = clone(command)
      if (!validCancel(record)) throw new Error('package cancellation admission is invalid')
      journal.cancels.push(record)
      return { state: 'new', operationId: input.operationId }
    })
  }

  async get(profile: string, operationId: string): Promise<StoredPackageOperation | undefined> {
    return this.read((journal) => {
      const found = journal.operations.find(
        (entry) => entry.operation.profile === profile && entry.operation.operationId === operationId,
      )
      return found ? clone(found) : undefined
    })
  }

  async pending(): Promise<StoredPackageOperation[]> {
    return this.read((journal) =>
      journal.operations.filter((entry) => !packageOperationTerminal(entry.operation.state)).map(clone),
    )
  }

  async update(
    operationId: string,
    mutate: (current: StoredPackageOperation) => StoredPackageOperation,
  ): Promise<StoredPackageOperation> {
    return this.write(async (journal) => {
      const index = journal.operations.findIndex((entry) => entry.operation.operationId === operationId)
      if (index < 0) throw new Error('package operation is missing')
      const next = mutate(clone(journal.operations[index] as StoredPackageOperation))
      if (!validStoredOperation(next) || next.operation.operationId !== operationId)
        throw new Error('package operation update is invalid')
      journal.operations[index] = clone(next)
      return clone(next)
    })
  }

  private async read<T>(fn: (journal: Journal) => T): Promise<T> {
    return this.serial(async () => fn(await this.load()))
  }

  private async write<T>(fn: (journal: Journal) => Promise<T> | T): Promise<T> {
    return this.serial(async () => {
      // A failed flush can follow a committed rename. Discard the cache on failure so the next
      // operation reloads disk; writes (including idempotent retries) still persist before replying.
      const journal = clone(await this.load())
      const value = await fn(journal)
      try {
        await this.save(journal)
      } catch (error) {
        this.journal = undefined
        throw error
      }
      this.journal = journal
      return value
    })
  }

  private async serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn)
    this.tail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async load(): Promise<Journal> {
    if (this.journal) return this.journal
    const file = join(this.directory, 'operations.json')
    try {
      const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
      if (!validJournal(parsed)) throw new Error('invalid package operation journal')
      this.journal = parsed
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
        this.journal = { version: 1, operations: [], cancels: [] }
      else if (error instanceof PackageError && error.detail.reason === 'clean-home-required') throw error
      else throw new Error('package operation journal is unavailable')
    }
    return this.journal
  }

  private async save(journal: Journal): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const file = join(this.directory, 'operations.json')
    const temporary = join(this.directory, `.operations-${randomUUID()}.tmp`)
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(persisted(journal)), 'utf8')
      await handle.sync()
      await handle.close()
      await renameWriteThrough(temporary, file)
    } finally {
      await handle.close().catch(() => undefined)
      await unlink(temporary).catch(() => undefined)
    }
  }
}

export function makePackageOperation(input: {
  profile: string
  kind: PackageOperationKind
  now: string
  packageId?: string
}): PackageOperation {
  return {
    operationId: `pkg-${randomUUID()}`,
    profile: input.profile,
    operation: input.kind,
    ...(input.packageId === undefined ? {} : { packageId: input.packageId }),
    state: 'received',
    cancellable: true,
    retryable: false,
    progress: 0,
    startedAt: input.now,
    updatedAt: input.now,
  }
}

export function withOperationState(
  current: StoredPackageOperation,
  next: {
    state: PackageOperationState
    progress?: number
    now: string
    preview?: PackagePreview
    installed?: PackageInstalledDescriptor
    error?: PackageAdminError
    recovery?: PackageOperationRecovery
    cancelRequested?: boolean
  },
): StoredPackageOperation {
  const { recovery: priorRecovery, ...record } = current
  let recovery = next.recovery ?? priorRecovery
  if (recovery?.updateTargets && packageOperationTerminal(next.state)) {
    const { updateTargets: _prepared, ...remaining } = recovery
    recovery = Object.keys(remaining).length ? remaining : undefined
  }
  const operation: PackageOperation = {
    ...current.operation,
    ...(current.operation.packageId
      ? {}
      : next.installed
        ? { packageId: next.installed.id }
        : next.preview
          ? { packageId: next.preview.id }
          : {}),
    state: next.state,
    cancellable: !packageOperationTerminal(next.state) && !['switching', 'draining'].includes(next.state),
    retryable:
      next.state === 'failed' &&
      (next.error?.code === 'E_PACKAGE_PREVIEW_STALE' || next.error?.code === 'E_PACKAGE_BUSY'),
    progress: next.progress ?? current.operation.progress,
    updatedAt: next.now,
    ...(next.preview ? { preview: next.preview } : {}),
    ...(next.installed ? { installed: next.installed } : {}),
    ...(next.error ? { error: next.error } : {}),
  }
  return {
    ...record,
    operation,
    ...(recovery ? { recovery } : {}),
    ...(next.cancelRequested === undefined ? {} : { cancelRequested: next.cancelRequested }),
  }
}
