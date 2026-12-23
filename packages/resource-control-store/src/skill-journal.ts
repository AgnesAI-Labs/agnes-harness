import { randomUUID } from 'node:crypto'
import { type FileHandle, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  type ResourceOperation,
  rpcError,
  type SkillDescriptor,
  type SkillRootStatus,
  type TrustState,
  validateResourceControlData,
} from '@agnes/protocol'
import { renameWriteThrough, renameWriteThroughSync } from '@agnes/system-node'
import type { ResourceEffectAdmission } from './permissions.js'
import { assertResourceProfile, type ResourceProfileScope } from './profile-scope.js'

const windows = process.platform === 'win32' // guards-allow-platform: serialize Windows read handles and retry file replacement.

export type SkillTrustDecision = Readonly<{ revision: string; capabilityHash: string; state: TrustState }>
export type ResourceOperationRecord = Readonly<{
  operation: ResourceOperation
  owner: Readonly<{ principalId: string; clientId: string }>
  command: Readonly<{ method: string; commandId: string; payloadHash: string }>
  cancelRequested?: boolean
  workspaceId?: string
  reinstall?: Readonly<{ resourceId: string; expectedRevision: string }>
  /** A transient automatic lease must be supplied again; recovery cannot recreate it. */
  requiresAdmission?: true
}>
export type SkillJournal = Readonly<{
  version: 4
  priorities: Readonly<Record<string, number>>
  removed: readonly string[]
  discovered: readonly SkillDescriptor[]
  capability: Readonly<Record<string, string>>
  trust: Readonly<Record<string, SkillTrustDecision>>
  desired: Readonly<Record<string, 'enabled' | 'disabled'>>
  /** Adapter observation only; desired/operation never synthesize actual. */
  actual: Readonly<
    Record<
      string,
      Readonly<{ state: SkillDescriptor['actual']; lastSafeError?: { code: string; message: string } }>
    >
  >
  operations: readonly ResourceOperationRecord[]
  roots: readonly SkillRootStatus[]
}>

type OperationRow = Pick<ResourceOperationRecord, 'operation' | 'owner'>
type OperationLookup = (id: string) => OperationRow | undefined
type OperationReader = (profile: string, id: string) => Promise<OperationRow | undefined>

// SkillResourceStore is the only caller. Keep the optimized lookup off SkillJournalStore's public API.
const operationReaders = new WeakMap<SkillJournalStore, OperationReader>()
export function findSkillJournalOperation(store: SkillJournalStore, profile: string, id: string) {
  const read = operationReaders.get(store)
  if (!read) throw new TypeError('Invalid Skill journal store')
  return read(profile, id)
}

// Retain one raw journal (up to 1 MiB) and only its validated operation and owner fields.
const operationIndexByteLimit = 1024 * 1024
const operationReadChunkBytes = 64 * 1024
const operationUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const limit = 1_000
const revisionPattern = /^[a-f0-9]{64}$/
const initial = (): SkillJournal => ({
  version: 4,
  priorities: {},
  removed: [],
  discovered: [],
  capability: Object.create(null),
  trust: Object.create(null),
  desired: Object.create(null),
  actual: Object.create(null),
  operations: [],
  roots: [],
})
const bad = (): never => {
  throw rpcError('INTERNAL_ERROR', { code: 'RESOURCE_JOURNAL_CORRUPT' })
}
function checkJournalReadError(error: unknown): void {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'ENOENT') return
  if (code === 'INTERNAL_ERROR') throw error
  bad()
}
const plain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const own = (value: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(value).every((key) => allowed.includes(key))

function decode(value: unknown): SkillJournal {
  if (!plain(value)) return bad()
  const row: Record<string, unknown> = value
  if (row.version !== 2 && row.version !== 3 && row.version !== 4) return bad()
  const allowed =
    row.version === 2
      ? ['version', 'discovered', 'capability', 'trust', 'desired', 'actual', 'operations']
      : ['version', 'discovered', 'capability', 'trust', 'desired', 'actual', 'operations', 'roots']
  if (row.version === 4) allowed.push('priorities', 'removed')
  if (!own(row, allowed)) bad()
  const priorities = row.version === 4 ? row.priorities : {}
  const removed = row.version === 4 ? row.removed : []
  if (
    !plain(priorities) ||
    Object.keys(priorities).length > limit ||
    !Object.entries(priorities).every(
      ([id, n]) => /^skill\//.test(id) && typeof n === 'number' && Number.isInteger(n) && n >= 50 && n <= 500,
    )
  )
    bad()
  if (
    !Array.isArray(removed) ||
    removed.length > limit ||
    !removed.every((id) => typeof id === 'string' && /^skill\//.test(id))
  )
    bad()
  const { discovered, capability, trust, desired, actual, operations } = row
  const roots: unknown[] = row.version === 2 ? [] : Array.isArray(row.roots) ? row.roots : bad()
  if (
    !Array.isArray(discovered) ||
    discovered.length > limit ||
    !plain(capability) ||
    !plain(trust) ||
    !plain(desired) ||
    !plain(actual) ||
    !Array.isArray(operations) ||
    operations.length > limit ||
    !Array.isArray(roots) ||
    roots.length > 64
  )
    bad()
  if (!roots.every((entry) => validateResourceControlData('SkillRootStatus', entry).ok)) bad()
  const discoveredRows = discovered as unknown[]
  const capabilityRows = capability as Record<string, unknown>
  const trustRows = trust as Record<string, unknown>
  const desiredRows = desired as Record<string, unknown>
  const actualRows = actual as Record<string, unknown>
  const operationRows = operations as unknown[]
  if (!discoveredRows.every((entry) => validateResourceControlData('SkillDescriptor', entry).ok)) bad()
  const byId = new Map((discoveredRows as SkillDescriptor[]).map((entry) => [entry.resourceId, entry]))
  const ids = new Set(byId.keys())
  if (ids.size !== discoveredRows.length) bad()
  if (Object.keys(capabilityRows).length !== ids.size) bad()
  for (const [id, value] of Object.entries(capabilityRows))
    if (!ids.has(id) || !revisionPattern.test(String(value))) bad()
  for (const [id, decision] of Object.entries(trustRows)) {
    const descriptor = byId.get(id)
    if (
      !ids.has(id) ||
      !descriptor ||
      !plain(decision) ||
      !own(decision, ['revision', 'capabilityHash', 'state']) ||
      decision.revision !== descriptor.revision ||
      decision.capabilityHash !== capabilityRows[id] ||
      !['untrusted', 'trusted', 'rejected'].includes(String(decision.state))
    )
      bad()
  }
  for (const [id, state] of Object.entries(desiredRows))
    if (!ids.has(id) || (state !== 'enabled' && state !== 'disabled')) bad()
  for (const [id, value] of Object.entries(actualRows))
    if (
      !ids.has(id) ||
      !plain(value) ||
      !own(value, ['state', 'lastSafeError']) ||
      !['unavailable', 'disabled', 'preparing', 'ready', 'degraded'].includes(String(value.state)) ||
      (value.lastSafeError !== undefined && !validateResourceControlData('SafeError', value.lastSafeError).ok)
    )
      bad()
  for (const row of operationRows) {
    if (
      !plain(row) ||
      !own(row, [
        'operation',
        'owner',
        'command',
        'cancelRequested',
        'workspaceId',
        'reinstall',
        'requiresAdmission',
      ]) ||
      !validateResourceControlData('ResourceOperation', row.operation).ok ||
      !plain(row.owner) ||
      !own(row.owner, ['principalId', 'clientId']) ||
      typeof row.owner.principalId !== 'string' ||
      typeof row.owner.clientId !== 'string' ||
      !plain(row.command) ||
      !own(row.command, ['method', 'commandId', 'payloadHash']) ||
      typeof row.command.method !== 'string' ||
      typeof row.command.commandId !== 'string' ||
      !revisionPattern.test(String(row.command.payloadHash)) ||
      (row.cancelRequested !== undefined && typeof row.cancelRequested !== 'boolean') ||
      (row.requiresAdmission !== undefined && row.requiresAdmission !== true) ||
      (row.workspaceId !== undefined && !revisionPattern.test(String(row.workspaceId))) ||
      (row.reinstall !== undefined &&
        (!plain(row.reinstall) ||
          !own(row.reinstall, ['resourceId', 'expectedRevision']) ||
          typeof row.reinstall.resourceId !== 'string' ||
          !/^skill\//.test(row.reinstall.resourceId) ||
          !revisionPattern.test(String(row.reinstall.expectedRevision))))
    )
      bad()
  }
  return {
    version: 4,
    priorities: priorities as SkillJournal['priorities'],
    removed: removed as string[],
    discovered: discoveredRows as SkillDescriptor[],
    capability: capabilityRows as SkillJournal['capability'],
    trust: trustRows as SkillJournal['trust'],
    desired: desiredRows as SkillJournal['desired'],
    actual: actualRows as SkillJournal['actual'],
    operations: operationRows as ResourceOperationRecord[],
    roots: roots as SkillRootStatus[],
  }
}

/** One profile is a serial, bounded durable control-plane transaction domain. */
export class SkillJournalStore {
  private readonly root: string
  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly operationReads = new Map<string, Promise<OperationLookup | undefined>>()
  private operationIndex: { profile: string; bytes: Buffer; find: OperationLookup } | undefined
  private operationReadChunk: Buffer | undefined
  private operationReadChunkInUse = false
  constructor(
    dir: string,
    private readonly scope: ResourceProfileScope,
  ) {
    this.root = resolve(dir)
    operationReaders.set(this, (profile, id) => this.findOperation(profile, id))
  }
  private path(profile: string): string {
    assertResourceProfile(this.scope, profile)
    return join(this.root, `${profile}.skills.json`)
  }
  private async load(profile: string): Promise<SkillJournal> {
    const path = this.path(profile)
    try {
      return decode(JSON.parse(await readFile(path, 'utf8')))
    } catch (error) {
      checkJournalReadError(error)
      return initial()
    }
  }
  private dropOperationIndex(profile: string): void {
    if (this.operationIndex?.profile === profile) this.operationIndex = undefined
  }
  private invalidateOperationReads(profile: string): void {
    this.operationReads.delete(profile)
    this.dropOperationIndex(profile)
  }
  private async matchesOperationBytes(handle: FileHandle, expected: Buffer): Promise<boolean> {
    // An overlapping read can finish independently using the full-read path.
    if (this.operationReadChunkInUse) return false
    this.operationReadChunk ??= Buffer.allocUnsafe(operationReadChunkBytes)
    const chunk = this.operationReadChunk
    this.operationReadChunkInUse = true
    try {
      let offset = 0
      while (offset < expected.length) {
        const length = Math.min(chunk.length, expected.length - offset)
        const { bytesRead } = await handle.read(chunk, 0, length, offset)
        if (bytesRead === 0 || expected.compare(chunk, 0, bytesRead, offset, offset + bytesRead) !== 0)
          return false
        offset += bytesRead
      }
      return (await handle.read(chunk, 0, 1, offset)).bytesRead === 0
    } finally {
      chunk.fill(0)
      this.operationReadChunkInUse = false
    }
  }
  private async loadOperationLookup(
    profile: string,
    isCurrent: () => boolean,
  ): Promise<OperationLookup | undefined> {
    const path = this.path(profile)
    try {
      const handle = await open(path, 'r')
      let bytes: Buffer
      try {
        const index = this.operationIndex
        if (index?.profile === profile && (await this.matchesOperationBytes(handle, index.bytes)))
          return index.find

        // Positional comparisons leave the handle at byte zero. Keep it open so the
        // full read and its EOF check see the same file even if the path is replaced.
        bytes = await handle.readFile()
        if ((await handle.read(Buffer.allocUnsafe(1), 0, 1, bytes.length)).bytesRead !== 0) bad()
      } finally {
        await handle.close()
      }

      const current = isCurrent()
      if (current) this.dropOperationIndex(profile)
      const { operations } = decode(JSON.parse(operationUtf8.decode(bytes)))
      if (!operations.length) return undefined
      if (!current || bytes.length > operationIndexByteLimit)
        return (id) => operations.find((row) => row.operation.operationId === id)

      const byId = new Map<string, OperationRow>()
      for (const { operation, owner } of operations) {
        if (!byId.has(operation.operationId)) byId.set(operation.operationId, { operation, owner })
      }
      const find = byId.get.bind(byId)
      this.operationIndex = { profile, bytes, find }
      return find
    } catch (error) {
      if (isCurrent()) this.dropOperationIndex(profile)
      checkJournalReadError(error)
      return undefined
    }
  }
  private async findOperation(profile: string, id: string): Promise<OperationRow | undefined> {
    assertResourceProfile(this.scope, profile)
    const pending = this.operationReads.get(profile)
    if (pending) return (await pending)?.(id)

    // A read separated from new callers by a transaction must never publish its older index.
    const isCurrent = (): boolean => this.operationReads.get(profile) === run
    const load = () => this.loadOperationLookup(profile, isCurrent)
    const run = windows ? this.serialize(profile, load) : load()
    this.operationReads.set(profile, run)
    try {
      return (await run)?.(id)
    } finally {
      if (isCurrent()) this.operationReads.delete(profile)
    }
  }
  private async write(
    profile: string,
    journal: SkillJournal,
    admission?: ResourceEffectAdmission,
  ): Promise<void> {
    const next = decode(journal) // validation precedes every write
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const destination = this.path(profile)
    const temporary = `${destination}.${randomUUID()}.tmp`
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(temporary, 'wx', 0o600)
      await handle.writeFile(JSON.stringify(next), 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      if (admission) {
        await admission.verify()
        admission.assertActive()
      }
      // guards-allow-platform: Windows readers can briefly deny replacement of the journal.
      if (admission) renameWriteThroughSync(temporary, destination)
      else if (windows) await renameWriteThrough(temporary, destination)
      else await rename(temporary, destination)
    } catch (error) {
      await handle?.close().catch(() => undefined)
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }
  async transact<T>(
    profile: string,
    fn: (
      current: SkillJournal,
    ) => Promise<{ next: SkillJournal; result: T }> | { next: SkillJournal; result: T },
    admission?: ResourceEffectAdmission,
  ): Promise<T> {
    // Readers can observe the last durable cut while this transaction runs. Separate readers
    // on both sides of the transaction from reads whose file handles may still hold older bytes.
    this.invalidateOperationReads(profile)
    return this.serialize(profile, async () => {
      try {
        const current = await this.load(profile)
        if (admission) {
          await admission.verify()
          admission.assertActive()
        }
        const out = await fn(current)
        if (admission) {
          await admission.verify()
          admission.assertActive()
        }
        await this.write(profile, out.next, admission)
        return out.result
      } finally {
        this.invalidateOperationReads(profile)
      }
    })
  }
  private async serialize<T>(profile: string, action: () => Promise<T>): Promise<T> {
    const prior = this.tails.get(profile) ?? Promise.resolve()
    const run = prior.catch(() => undefined).then(action)
    this.tails.set(profile, run)
    try {
      return await run
    } finally {
      if (this.tails.get(profile) === run) this.tails.delete(profile)
    }
  }
  async read<T>(profile: string, fn: (current: SkillJournal) => T | Promise<T>): Promise<T> {
    // guards-allow-platform: do not hold an asynchronous read handle across a Windows replacement.
    const journal = windows
      ? await this.serialize(profile, () => this.load(profile))
      : await this.load(profile)
    return fn(journal)
  }
  async profiles(): Promise<string[]> {
    try {
      return (await readdir(this.root)).flatMap((name) =>
        name.endsWith('.skills.json') && this.scope.allowedProfiles.includes(name.slice(0, -12))
          ? [name.slice(0, -12)]
          : [],
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }
}
