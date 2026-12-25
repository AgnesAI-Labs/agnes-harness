import { createHash, randomUUID } from 'node:crypto'
import type { ResourceControlMethodName } from '@agnes/protocol'
import {
  jcs,
  type McpServerDefinitionInput,
  type McpServerDescriptor,
  type McpStatus,
  type McpToolCatalogPage,
  type ResourceOperation,
  type ResourcePermission,
  rpcError,
  type SafeError,
  type TrustState,
  validateResourceControlData,
} from '@agnes/protocol'
import type { McpLifecycleAdapter } from './adapters.js'
import {
  definedRow,
  onlyDisclosureChanged,
  onlyToolReviewsChanged,
  withToolReviews,
} from './mcp-definition-row.js'
import { McpJournalStore } from './mcp-journal.js'
import { observedRow, status, workerObservedRow } from './mcp-observation.js'
import {
  affectsStartupObservation,
  type McpBootRecovery,
  McpStartupRecovery,
} from './mcp-startup-recovery.js'
import { changesMcpLifetime, McpWorkerObservations, type McpWorkerReport } from './mcp-worker-observations.js'
import type { ResourceAuthority, ResourceEffectAdmission } from './permissions.js'
import type { ResourceProfileScope } from './profile-scope.js'

/** The value set an OAuth 2.1 authorization_code flow can durably record for an oauth-bound MCP
 * server, minus 'pending' - a callback only ever transitions *out of* pending, never back into it
 * (see resource-control-runtime/src/oauth-http-handler.ts's OAuthAuthorizationStatus, which this
 * mirrors deliberately: both name the same three outcomes a completed flow can settle into). Absent
 * on a row means "never yet reported" - descriptor()/authorizationStatusResult() below default that
 * to the wire value 'pending' for an oauth-bound server, so this field only needs to exist at all
 * once a flow has actually finished once.
 */
type McpAuthorizationStatus = 'authorized' | 'needs-reconnect' | 'error'
export type McpRow = Readonly<{
  definition: McpServerDefinitionInput
  revision: string
  trust: TrustState
  desired: 'enabled' | 'disabled'
  status: McpStatus
  localStartApproval?: string
  authorizationStatus?: McpAuthorizationStatus
}>
export type McpOperation = Readonly<{
  operation: ResourceOperation
  owner: { principalId: string; clientId: string }
  command: { method: string; commandId: string; hash: string }
  params: Record<string, unknown>
}>
const terminal = new Set<ResourceOperation['state']>(['succeeded', 'failed', 'cancelled'])
const declarativeMcpOperations = new Set<ResourceOperation['kind']>([
  '_agnes/v1/mcp.servers.create',
  '_agnes/v1/mcp.servers.update',
  '_agnes/v1/mcp.servers.trust.set',
  '_agnes/v1/mcp.servers.enable',
  '_agnes/v1/mcp.servers.disable',
])
const digest = (value: unknown) => createHash('sha256').update(jcs(value), 'utf8').digest('hex')
const copy = <T>(value: T): T => structuredClone(value)
const fail = (code: string, message: string): SafeError => ({ code, message })
function signedOutRow(row: McpRow): McpRow {
  const { authorizationStatus: _signIn, ...pending } = row
  return {
    ...pending,
    status: status(
      row.definition.serverId,
      'unavailable',
      fail('MCP_OAUTH_NEEDS_RECONNECT', 'MCP server needs sign-in'),
    ),
  }
}
class McpLifecycleFailure extends Error {
  constructor(readonly safeError: SafeError) {
    super(safeError.code)
  }
}
function assertRemovable(row: McpRow | undefined, expectedRevision: string): void {
  if (!row) return
  if (row.revision !== expectedRevision)
    throw new McpLifecycleFailure(fail('REVISION_CONFLICT', 'MCP definition changed before removal'))
  if (row.desired === 'enabled')
    throw new McpLifecycleFailure(fail('RESOURCE_REMOVE_BLOCKED', 'Disable the MCP resource before removal'))
}
const plain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
function descriptor(row: McpRow): McpServerDescriptor {
  const status = row.status
  return {
    kind: 'mcp',
    resourceId: `mcp/${row.definition.serverId}`,
    serverId: row.definition.serverId,
    displayName: row.definition.displayName,
    revision: row.revision,
    definition: copy(row.definition),
    transportKind: row.definition.transport.kind,
    secretBindingKind: row.definition.secretBinding.kind,
    trust: row.trust,
    desired: row.desired,
    actual:
      status.connectionState === 'ready'
        ? 'ready'
        : status.connectionState === 'disabled'
          ? 'disabled'
          : status.connectionState === 'degraded'
            ? 'degraded'
            : 'unavailable',
    source: 'managed',
    ...(status.sandboxProfile ? { sandboxProfile: status.sandboxProfile } : {}),
    ...(status.lastSafeError ? { lastSafeError: status.lastSafeError } : {}),
    ...(row.definition.secretBinding.kind === 'oauth'
      ? { authorizationStatus: row.authorizationStatus ?? 'pending' }
      : {}),
  }
}

/** Shared projection for both the mcp.servers.oauth.status read and the .status.set write's own
 * result (the write returns the value it just committed, so a caller can trust its own response
 * instead of always issuing a second read): reuses McpStatus.lastSafeError verbatim rather than
 * inventing a parallel OAuth-specific error field (this
 * one connection-level failure record is what a subsequent, credential-driven connection attempt
 * would populate; it is not this file's job to distinguish "why did OAuth itself fail" from "why did
 * the resulting connection fail" beyond what McpStatus already records - see oauth-http-handler.ts's
 * `OnOAuthAuthorizationStatus`, which deliberately carries no error detail of its own either). A
 * server whose secretBinding is not 'oauth' reports `null`: the field simply does not apply to it.
 */
function authorizationStatusResult(row: McpRow): {
  authorizationStatus: McpAuthorizationStatus | 'pending' | null
  lastSafeError?: SafeError
} {
  return {
    authorizationStatus:
      row.definition.secretBinding.kind === 'oauth' ? (row.authorizationStatus ?? 'pending') : null,
    ...(row.status.lastSafeError ? { lastSafeError: row.status.lastSafeError } : {}),
  }
}
/** Durable MCP control plane. It passes definitions/SecretRefs unchanged to the Host lifecycle adapter. */
export class McpResourceStore {
  /** Process-private path used by the local shared Worker's daemon adapter. */
  readonly workerObservations: McpWorkerObservations
  private readonly journal: McpJournalStore
  private readonly startup: McpStartupRecovery
  private readonly active = new Map<string, AbortController>()
  private deferDrive = false
  constructor(
    directory: string,
    scope: ResourceProfileScope,
    private adapter?: McpLifecycleAdapter,
  ) {
    this.journal = new McpJournalStore(directory, scope)
    this.startup = new McpStartupRecovery(
      this.journal,
      (signal) => this.workerObservations.replyIsCurrent(signal),
      (...args) => this.workerObservations.bootSequence(...args),
    )
    this.workerObservations = new McpWorkerObservations(this.journal, (...args) =>
      this.startup.observed(...args),
    )
  }
  setAdapter(adapter: McpLifecycleAdapter): void {
    this.adapter = adapter
  }
  setDeferredDrive(defer: boolean): void {
    this.deferDrive = defer
  }
  async driveOperation(
    profile: string,
    operationId: string,
    beforeTerminal?: () => Promise<void>,
    afterSuccess?: () => void,
  ): Promise<void> {
    await this.drive(profile, operationId, beforeTerminal, afterSuccess)
  }
  async requiresSecretUse(
    method: ResourceControlMethodName,
    params: Record<string, unknown>,
  ): Promise<boolean> {
    if (method !== '_agnes/v1/mcp.servers.test') return false
    return this.journal.read(params.profile as string, (j) => {
      const row = j.servers[params.serverId as string]
      return !!row && row.definition.secretBinding.kind !== 'none'
    })
  }
  async call(
    method: ResourceControlMethodName,
    params: Record<string, unknown>,
    authority: ResourceAuthority,
  ): Promise<unknown> {
    if (method === '_agnes/v1/resources.operation.get')
      return this.journal.read(params.profile as string, (j) => {
        const op = j.operations.find((entry) => entry.operation.operationId === params.operationId)
        if (!op) throw rpcError('CAPABILITY_DENIED', { code: 'RESOURCE_OPERATION_UNAVAILABLE' })
        if (
          op.owner.principalId !== authority.principalId &&
          !authority.permissions.includes('resources.reconcile' as ResourcePermission)
        )
          throw rpcError('CAPABILITY_DENIED', { code: 'RESOURCE_OPERATION_OWNER_REQUIRED' })
        return copy(op.operation)
      })
    if (method === '_agnes/v1/mcp.servers.list')
      return this.journal.read(params.profile as string, (j) => {
        const all = Object.values(j.servers)
          .map(descriptor)
          .sort((a, b) => a.serverId.localeCompare(b.serverId))
          .filter((item) => !params.cursor || item.serverId > params.cursor)
        const items = all.slice(0, 100)
        const last = items.at(-1)
        return { items, ...(all.length > items.length && last ? { nextCursor: last.serverId } : {}) }
      })
    if (method === '_agnes/v1/mcp.servers.get') return this.one(params, descriptor)
    if (method === '_agnes/v1/mcp.servers.status') return this.one(params, (row) => copy(row.status))
    if (method === '_agnes/v1/mcp.servers.tools.list') return this.tools(params)
    // Pure durable-journal read/write, dispatched directly here rather than through effect()'s
    // generic journal-operation/receipt pipeline: unlike create/update/trust.set/enable/disable/
    // test/reconnect, neither of these has any business driving apply()'s reconcile/test/reconnect
    // machinery (there is no MCP connection lifecycle work to do - only a status field to read or
    // write), and mcp.servers.oauth.status.set's caller (the daemon HTTP callback endpoint, running
    // in a different process - see oauth-http-handler.ts's OnOAuthAuthorizationStatus) needs the
    // committed value back synchronously, not an operationId to poll.
    if (method === '_agnes/v1/mcp.servers.oauth.status') return this.one(params, authorizationStatusResult)
    if (method === '_agnes/v1/mcp.servers.oauth.status.set') return this.setAuthorizationStatus(params)
    if (!method.startsWith('_agnes/v1/mcp.servers.') && method !== '_agnes/v1/resources.operation.cancel')
      throw rpcError('METHOD_NOT_FOUND', { method })
    return this.effect(method, params, authority)
  }
  async recover(beforeTerminal?: (profile: string) => Promise<void>, boot?: McpBootRecovery): Promise<void> {
    const generation = this.startup.nextGeneration()
    for (const profile of await this.journal.profiles()) {
      if (boot && profile !== boot.profile) continue
      boot?.signal.throwIfAborted()
      const batch = await this.startup.begin(profile, generation, !!boot)
      if (!batch) continue
      try {
        await this.recoverProfile(profile, beforeTerminal)
        if (this.adapter) await this.startup.restore(profile, batch, () => this.adapter, boot)
      } finally {
        this.startup.finish(batch)
      }
    }
  }
  async recoverProfile(profile: string, beforeTerminal?: (profile: string) => Promise<void>): Promise<void> {
    const operations = await this.journal.read(profile, (journal) =>
      journal.operations.filter((row) => !terminal.has(row.operation.state)),
    )
    for (const operation of operations)
      await this.drive(
        profile,
        operation.operation.operationId,
        () => beforeTerminal?.(profile) ?? Promise.resolve(),
      )
  }
  /** Daemon-only: called after approval bound to this exact definition, never exposed as RPC. */
  async approveLocalStart(
    profile: string,
    serverId: string,
    revision: string,
    admission?: ResourceEffectAdmission,
  ): Promise<void> {
    await this.journal.txn(
      profile,
      (journal) => {
        const row = journal.servers[serverId]
        if (!row || row.revision !== revision || row.trust !== 'trusted')
          throw rpcError('SEMANTIC_REJECTED', { code: 'REVISION_CONFLICT' })
        return {
          next: {
            ...journal,
            servers: { ...journal.servers, [serverId]: { ...row, localStartApproval: revision } },
          },
          result: undefined,
        }
      },
      admission,
    )
  }
  async workerManaged(profile: string): Promise<
    Array<{
      definition: McpServerDefinitionInput
      revision: string
      desired: 'enabled' | 'disabled'
      trust: TrustState
      localStartApproval?: string
    }>
  > {
    return this.journal.read(profile, (journal) =>
      Object.values(journal.servers).map((row) => ({
        definition: copy(row.definition),
        ...(row.localStartApproval ? { localStartApproval: row.localStartApproval } : {}),
        revision: row.revision,
        desired: row.desired,
        trust: row.trust,
      })),
    )
  }
  /** One-way migration seam for already parsed, trusted legacy preset definitions. It is idempotent
   * for byte-identical input and fail-closed on an existing managed server id. */
  async seedLegacyPreset(profile: string, definitions: readonly McpServerDefinitionInput[]): Promise<void> {
    await this.journal.txn(profile, (journal) => {
      if (journal.legacyPresetImported) return { next: journal, result: undefined }
      const servers = { ...journal.servers }
      for (const definition of definitions) {
        if (!validateResourceControlData('McpServerDefinitionInput', definition).ok)
          throw rpcError('SEMANTIC_REJECTED', { code: 'LEGACY_MCP_INVALID' })
        const revision = digest(definition)
        const prior = servers[definition.serverId]
        if (
          prior &&
          (prior.revision !== revision || prior.trust !== 'trusted' || prior.desired !== 'enabled')
        )
          throw rpcError('SEMANTIC_REJECTED', { code: 'LEGACY_MCP_CONFLICT', serverId: definition.serverId })
        if (!prior)
          servers[definition.serverId] = {
            definition: copy(definition),
            revision,
            trust: 'trusted',
            desired: 'enabled',
            status: status(definition.serverId),
          }
      }
      return { next: { ...journal, servers, legacyPresetImported: true }, result: undefined }
    })
  }
  /** The journal's own current view of one server's observed status, or `undefined` for an unknown
   *  server. The one thing a caller outside this store needs from the raw journal today: the
   *  revision the shared session worker's row is expected to still be running, so a paginated
   *  catalog read can be refused rather than served against a definition the journal has moved
   *  past (single-resident-worker design §3.4). */
  async observedStatus(profile: string, serverId: string): Promise<McpStatus | undefined> {
    return this.journal.read(profile, (journal) => journal.servers[serverId]?.status)
  }
  async observeWorker(
    profile: string,
    statuses: readonly McpStatus[],
    isCurrent?: () => boolean,
    source?: McpWorkerReport,
    legacyBootIsCurrent?: (serverId: string) => boolean,
  ): Promise<void> {
    await this.workerObservations.observe(profile, statuses, isCurrent, source, legacyBootIsCurrent)
  }
  private async one<T>(params: Record<string, unknown>, map: (row: McpRow) => T): Promise<T> {
    return this.journal.read(params.profile as string, (j) => {
      const row = j.servers[params.serverId as string]
      if (!row) throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_NOT_FOUND' })
      return map(row)
    })
  }
  /** _agnes/v1/mcp.servers.oauth.status.set's implementation: a direct journal write of exactly one
   * field, deliberately not routed through effect()'s replay/journal-operation/apply() pipeline (see
   * the call() dispatch comment). No expectedRevision guard: authorizationStatus is not part of
   * McpServerDefinitionInput (the thing a revision digests), and its one real caller reports the
   * outcome of a flow it alone drove end to end - there is no concurrent-writer race to guard
   * against the way trust.set/enable/disable guard against a stale definition view. */
  private async setAuthorizationStatus(
    params: Record<string, unknown>,
  ): Promise<{ authorizationStatus: McpAuthorizationStatus | 'pending' | null; lastSafeError?: SafeError }> {
    const profile = params.profile as string
    const serverId = params.serverId as string
    const nextStatus = params.status as McpAuthorizationStatus
    return this.journal.txn(profile, (journal) => {
      const row = journal.servers[serverId]
      if (!row) throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_NOT_FOUND' })
      const updated: McpRow = { ...row, authorizationStatus: nextStatus }
      return {
        next: { ...journal, servers: { ...journal.servers, [serverId]: updated } },
        result: authorizationStatusResult(updated),
        onCommit: () => this.startup.retire(profile, serverId),
      }
    })
  }
  private async tools(params: Record<string, unknown>): Promise<McpToolCatalogPage> {
    const serverId = params.serverId as string
    const row = await this.one(params, (value) => value)
    if (!this.adapter || row.status.connectionState !== 'ready' || !row.status.catalogRevision)
      throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_CATALOG_UNAVAILABLE' })
    const page = await this.adapter.tools({
      profile: params.profile as string,
      serverId,
      ...(params.cursor ? { cursor: params.cursor as string } : {}),
      signal: new AbortController().signal,
    })
    if (page.serverId !== serverId || page.catalogRevision !== row.status.catalogRevision)
      throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_CATALOG_UNAVAILABLE' })
    return page
  }
  private async effect(
    method: ResourceControlMethodName,
    params: Record<string, unknown>,
    authority: ResourceAuthority,
  ): Promise<unknown> {
    const profile = params.profile as string
    const receipt = await this.journal.txn(
      profile,
      (journal) => {
        const commandId = params.commandId as string
        const requestHash = digest({
          method,
          payload: Object.fromEntries(
            Object.entries(params).filter(([key]) => key !== 'clientId' && key !== 'commandId'),
          ),
        })
        const replay = journal.operations.find(
          (op) =>
            op.owner.principalId === authority.principalId &&
            op.owner.clientId === authority.clientId &&
            op.command.commandId === commandId,
        )
        if (replay) {
          if (replay.command.method !== method || replay.command.hash !== requestHash)
            throw rpcError('SEMANTIC_REJECTED', { code: 'COMMAND_CONFLICT' })
          return {
            next: journal,
            result: {
              operationId: replay.operation.operationId,
              state: replay.operation.kind.includes('.cancel') ? 'succeeded' : 'received',
            },
          }
        }
        const cancellation =
          method === '_agnes/v1/resources.operation.cancel'
            ? journal.operations.find((entry) => entry.operation.operationId === params.operationId)
            : undefined
        const serverId = (params.serverId ??
          (params.definition as McpServerDefinitionInput | undefined)?.serverId ??
          cancellation?.operation.target.slice(4)) as string
        const prior = journal.servers[serverId]
        const target = `mcp/${serverId}`
        if (!serverId || (!prior && method !== '_agnes/v1/mcp.servers.create' && !cancellation))
          throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_NOT_FOUND' })
        if (
          method === '_agnes/v1/mcp.servers.remove' &&
          (prior?.desired === 'enabled' ||
            journal.operations.some(
              (entry) => entry.operation.target === target && !terminal.has(entry.operation.state),
            ))
        )
          throw rpcError('SEMANTIC_REJECTED', {
            code: 'RESOURCE_REMOVE_BLOCKED',
            reason: 'disable and settle the MCP resource before removal',
          })
        // Cancellation can settle the receipt before the adapter has finished unstaging.
        if (
          (method === '_agnes/v1/mcp.servers.create' ||
            method === '_agnes/v1/mcp.servers.update' ||
            method === '_agnes/v1/mcp.servers.enable') &&
          journal.operations.some(
            ({ operation }) =>
              operation.target === target &&
              operation.kind === '_agnes/v1/mcp.servers.remove' &&
              (!terminal.has(operation.state) || this.active.has(operation.operationId)),
          )
        )
          throw rpcError('SEMANTIC_REJECTED', { code: 'RESOURCE_BUSY' })
        if (
          method === '_agnes/v1/mcp.servers.oauth.signOut' &&
          prior?.definition.secretBinding.kind !== 'oauth'
        )
          throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_OAUTH_NOT_CONFIGURED' })
        if (params.expectedRevision && prior?.revision !== params.expectedRevision)
          throw rpcError('SEMANTIC_REJECTED', { code: 'REVISION_CONFLICT' })
        const existingRevision = prior?.revision ?? cancellation?.operation.revision
        const definition =
          method === '_agnes/v1/mcp.servers.create' || method === '_agnes/v1/mcp.servers.update'
            ? withToolReviews(prior?.definition, params.definition as McpServerDefinitionInput, authority)
            : undefined
        const revision = definition ? digest(definition) : existingRevision
        if (!revision) throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_NOT_FOUND' })
        const time = new Date().toISOString()
        const operation: ResourceOperation = {
          operationId: `resource-${randomUUID()}`,
          kind: method,
          state: 'received',
          profile,
          target,
          revision,
          createdAt: time,
          updatedAt: time,
          progress: 0,
        }
        if (method === '_agnes/v1/mcp.servers.create' && prior)
          throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_ALREADY_EXISTS', serverId })
        // Candidate activation may replace the journal row temporarily, but the operation retains
        // the verified prior generation so a failed candidate cannot erase its durable LKG.
        const op: McpOperation = {
          operation,
          owner: { principalId: authority.principalId, clientId: authority.clientId },
          command: { method, commandId, hash: requestHash },
          params: copy(method === '_agnes/v1/mcp.servers.update' ? { ...params, previous: prior } : params),
        }
        const servers = { ...journal.servers }
        if (definition)
          servers[serverId] = definedRow(prior, copy(definition), revision, status(serverId, 'unavailable'))
        if (method === '_agnes/v1/mcp.servers.trust.set') {
          if (!prior) throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_NOT_FOUND' })
          const { localStartApproval, ...unapproved } = prior
          servers[serverId] = {
            ...(params.trust === 'trusted' ? prior : unapproved),
            trust: params.trust as TrustState,
          }
        }
        if (method === '_agnes/v1/mcp.servers.enable') {
          if (!prior) throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_NOT_FOUND' })
          servers[serverId] = { ...prior, desired: 'enabled' }
        }
        if (method === '_agnes/v1/mcp.servers.disable') {
          if (!prior) throw rpcError('SEMANTIC_REJECTED', { code: 'MCP_NOT_FOUND' })
          servers[serverId] = { ...prior, desired: 'disabled' }
        }
        if (method === '_agnes/v1/mcp.servers.oauth.signOut' && prior) servers[serverId] = signedOutRow(prior)
        if (method === '_agnes/v1/resources.operation.cancel') {
          const target = cancellation
          if (!target) throw rpcError('CAPABILITY_DENIED', { code: 'RESOURCE_OPERATION_UNAVAILABLE' })
          if (
            target.owner.principalId !== authority.principalId &&
            !authority.permissions.includes('resources.reconcile' as ResourcePermission)
          )
            throw rpcError('CAPABILITY_DENIED', { code: 'RESOURCE_OPERATION_OWNER_REQUIRED' })
          // Do this inside the journal admission transaction, before allocating an accepted
          // cancellation operation or touching an active controller. Terminal work is immutable.
          if (terminal.has(target.operation.state))
            throw rpcError('SEMANTIC_REJECTED', {
              code: 'RESOURCE_OPERATION_TERMINAL',
              reason: 'operation has already reached a terminal state',
            })
          this.active.get(target.operation.operationId)?.abort()
          const operations = [
            ...journal.operations.map((entry) =>
              entry.operation.operationId === target.operation.operationId &&
              !terminal.has(entry.operation.state)
                ? {
                    ...entry,
                    operation: {
                      ...entry.operation,
                      state: 'cancelled' as const,
                      updatedAt: new Date().toISOString(),
                      progress: 100,
                      lastSafeError: fail('CANCELLED', 'operation cancellation was requested'),
                    },
                  }
                : entry,
            ),
            { ...op, operation: { ...operation, state: 'succeeded' as const, progress: 100 } },
          ]
          return {
            next: { ...journal, servers, operations },
            result: { operationId: operation.operationId, state: 'succeeded' },
            onCommit: () => {
              this.workerObservations.settle(target.operation.operationId)
              if (affectsStartupObservation(target.operation.kind)) this.startup.retire(profile, serverId)
            },
          }
        }
        const pending = journal.operations.filter((entry) => !terminal.has(entry.operation.state))
        if (pending.length >= 900)
          throw rpcError('OVERLOADED', {
            code: 'RESOURCE_OPERATION_LIMIT',
            reason: 'too many non-terminal resource operations',
          })
        const finished = journal.operations.filter((entry) => terminal.has(entry.operation.state)).slice(-500)
        return {
          next: { ...journal, servers, operations: [...pending, ...finished, op] },
          result: { operationId: operation.operationId, state: 'received' },
          onCommit: () => {
            this.workerObservations.admit(profile, op, changesMcpLifetime(method, prior, servers[serverId]))
            if (affectsStartupObservation(method)) this.startup.retire(profile, serverId)
          },
        }
      },
      authority.admission,
    )
    if (!this.deferDrive) void this.drive(profile, receipt.operationId)
    return receipt
  }
  private async drive(
    profile: string,
    id: string,
    beforeTerminal?: () => Promise<void>,
    afterSuccess?: () => void,
  ): Promise<void> {
    if (this.active.has(id)) return
    const ac = new AbortController()
    this.active.set(id, ac)
    const claim = this.journal.txn(profile, (j) => {
      const row = j.operations.find((entry) => entry.operation.operationId === id)
      if (!row || terminal.has(row.operation.state)) return { next: j, result: undefined }
      return {
        next: {
          ...j,
          operations: j.operations.map((entry) =>
            entry.operation.operationId === id
              ? {
                  ...entry,
                  operation: {
                    ...entry.operation,
                    state: 'running',
                    updatedAt: new Date().toISOString(),
                    progress: 50,
                  },
                }
              : entry,
          ),
        },
        result: copy(row),
        onCommit: () => {
          this.workerObservations.drive(profile, row, ac.signal)
          if (affectsStartupObservation(row.operation.kind))
            this.startup.retire(profile, row.operation.target.slice(4))
        },
      }
    })
    const op = await claim.catch((error) => {
      this.active.delete(id)
      throw error
    })
    if (!op) {
      this.active.delete(id)
      return
    }
    try {
      if (!this.adapter) throw new Error('MCP adapter unavailable')
      const result = await this.apply(profile, op, ac.signal).catch((error: unknown) => {
        // Registration commits create, trust and enable before their shared Worker applies.
        // Each declaration has taken effect in the journal. Only the current one may project.
        if (
          declarativeMcpOperations.has(op.operation.kind) &&
          !ac.signal.aborted &&
          !this.workerObservations.isCurrent(ac.signal)
        )
          return undefined
        throw error
      })
      await beforeTerminal?.()
      await this.finish(profile, id, 'succeeded', undefined, result)
      try {
        afterSuccess?.()
      } catch {}
    } catch (error) {
      if (!ac.signal.aborted) {
        await this.restorePrevious(profile, op, ac.signal)
        await beforeTerminal?.().catch(() => undefined)
        await this.finish(
          profile,
          id,
          'failed',
          error instanceof McpLifecycleFailure && validateResourceControlData('SafeError', error.safeError).ok
            ? error.safeError
            : fail('MCP_RECONCILE_FAILED', 'MCP lifecycle adapter failed safely'),
        )
      }
    } finally {
      this.active.delete(id)
    }
  }
  private async apply(
    profile: string,
    op: McpOperation,
    signal: AbortSignal,
  ): Promise<{ toolCount?: number; catalogRevision?: string } | undefined> {
    if (!this.adapter) throw new Error('MCP adapter unavailable')
    const serverId = op.operation.target.slice(4)
    const current = () => this.workerObservations.isCurrent(signal)
    if (!current()) throw new Error('MCP lifecycle operation was superseded')
    const row = await this.journal.read(profile, (j) => j.servers[serverId])
    if (op.operation.kind === '_agnes/v1/mcp.servers.remove') {
      if (!row) return
      assertRemovable(row, op.operation.revision)
      signal.throwIfAborted()
      await this.adapter.unstage?.(serverId)
      await this.journal.txn(profile, (j) => {
        signal.throwIfAborted()
        if (!current()) throw new Error('MCP removal was superseded')
        assertRemovable(j.servers[serverId], op.operation.revision)
        const servers = { ...j.servers }
        delete servers[serverId]
        return { next: { ...j, servers }, result: undefined, canCommit: current }
      })
      return
    }
    if (row?.revision !== op.operation.revision && declarativeMcpOperations.has(op.operation.kind)) return
    if (!row || row.revision !== op.operation.revision || !current())
      throw new Error('MCP definition unavailable')
    await this.adapter.stage?.({
      definition: row.definition,
      revision: row.revision,
      desired: row.desired,
      trust: row.trust,
    })
    if (op.operation.kind === '_agnes/v1/mcp.servers.test') {
      const tested = await this.adapter.test({ profile, serverId, definition: row.definition, signal })
      if (tested.error) throw new McpLifecycleFailure(tested.error)
      return { toolCount: tested.toolCount, catalogRevision: tested.catalogRevision }
    }
    if (op.operation.kind === '_agnes/v1/mcp.servers.reconnect') {
      const result = await this.adapter.reconnect({ profile, serverId, definition: row.definition, signal })
      // A reconnect is a candidate generation. If it cannot connect, the adapter has kept the
      // prior active generation alive; publishing the candidate's unavailable observation here
      // would make the durable catalog reject that still-safe active generation. The terminal
      // operation records the safe failure while the previous ready observation remains usable.
      if (result.error) {
        if (
          this.workerObservations.reconnectObserved(signal) &&
          !(
            row.authorizationStatus === undefined &&
            row.status.lastSafeError?.code === 'MCP_OAUTH_NEEDS_RECONNECT'
          )
        )
          await this.observe(profile, serverId, result.status, signal)
        throw new McpLifecycleFailure(result.error)
      }
      await this.observe(profile, serverId, result.status, signal)
      return
    }
    if (op.operation.kind === '_agnes/v1/mcp.servers.oauth.signOut') {
      // The credential is already signed out when this runs, so the sign-in reads pending first,
      // whatever happens to the connection. Unlike reconnect there is no candidate to keep the old
      // generation for: the host drops it and its status (needs sign-in) is published as is.
      if (this.workerObservations.recovered(signal))
        await this.journal.txn(profile, (journal) => {
          const prior = journal.servers[serverId]
          if (prior?.revision !== row.revision || !current()) return { result: undefined }
          return {
            next: { ...journal, servers: { ...journal.servers, [serverId]: signedOutRow(prior) } },
            result: undefined,
            canCommit: current,
          }
        })
      if (!this.adapter.signOut)
        throw new McpLifecycleFailure(fail('MCP_SIGN_OUT_UNAVAILABLE', 'MCP host cannot drop the connection'))
      const result = await this.adapter.signOut({ profile, serverId, definition: row.definition, signal })
      await this.observe(profile, serverId, result.status, signal, true)
      if (result.error) throw new McpLifecycleFailure(result.error)
      return
    }
    const result = await this.adapter.reconcile({
      profile,
      serverId,
      definition: row.definition,
      enabled: row.desired === 'enabled',
      signal,
    })
    await this.observe(profile, serverId, result.status, signal)
    if (result.error) {
      const before =
        op.operation.kind === '_agnes/v1/mcp.servers.update'
          ? (op.params.previous as McpRow | undefined)?.definition
          : undefined
      if (
        !before ||
        (!onlyDisclosureChanged(before, row.definition) && !onlyToolReviewsChanged(before, row.definition))
      )
        throw new McpLifecycleFailure(result.error)
    }
  }
  /** `signedOut` keeps the sign-in pending: the needs-sign-in status a sign-out leaves behind must
   *  not read as a sign-in that stopped working. */
  private async observe(
    profile: string,
    serverId: string,
    observed: McpStatus,
    signal: AbortSignal,
    signedOut = false,
  ): Promise<void> {
    if (!validateResourceControlData('McpStatus', observed).ok || observed.serverId !== serverId)
      throw new Error('invalid MCP observation')
    await this.journal.txn(profile, (j) => {
      const row = j.servers[serverId]
      // A ready catalog from a superseded review revision must not replace the pending observation.
      if (
        !row ||
        (row.definition.toolReviews !== undefined &&
          observed.connectionState === 'ready' &&
          observed.observedRevision !== row.revision)
      )
        return { next: j, result: undefined }
      const witness = this.workerObservations.explicit(signal, row)
      if (!witness.current()) return { result: undefined }
      const explicit = observedRow(row, observed, signedOut)
      const newer = !signedOut && witness.newer && workerObservedRow(explicit, witness.newer, j.operations)
      return {
        next: { ...j, servers: { ...j.servers, [serverId]: newer || explicit } },
        result: undefined,
        canCommit: witness.current,
        onCommit: () => {
          if (!signedOut) witness.commit(!!newer)
          this.startup.retire(profile, serverId)
        },
      }
    })
  }
  private async restorePrevious(profile: string, op: McpOperation, signal: AbortSignal): Promise<void> {
    if (op.operation.kind !== '_agnes/v1/mcp.servers.update') return
    const previous = op.params.previous
    if (
      !plain(previous) ||
      !validateResourceControlData('McpServerDefinitionInput', previous.definition).ok ||
      !validateResourceControlData('McpStatus', previous.status).ok
    )
      return
    await this.journal.txn(profile, (j) => {
      const serverId = op.operation.target.slice(4)
      const current = j.servers[serverId]
      if (
        !this.workerObservations.isCurrent(signal) ||
        current?.revision !== op.operation.revision ||
        // Connection or publication failure must not undo a recorded security decision.
        onlyToolReviewsChanged((previous as McpRow).definition, current.definition)
      )
        return { next: j, result: undefined }
      return {
        next: { ...j, servers: { ...j.servers, [serverId]: copy(previous as McpRow) } },
        result: undefined,
        canCommit: () => this.workerObservations.isCurrent(signal),
        onCommit: () => {
          this.workerObservations.rollback(signal)
          this.startup.retire(profile, serverId)
        },
      }
    })
  }
  private async finish(
    profile: string,
    id: string,
    state: ResourceOperation['state'],
    error?: SafeError,
    result?: { toolCount?: number; catalogRevision?: string },
  ): Promise<void> {
    await this.journal.txn(profile, (j) => ({
      next: {
        ...j,
        operations: j.operations.map((op) =>
          op.operation.operationId === id && !terminal.has(op.operation.state)
            ? {
                ...op,
                operation: {
                  ...op.operation,
                  state,
                  updatedAt: new Date().toISOString(),
                  progress: 100,
                  ...(error ? { lastSafeError: error } : {}),
                  ...(result ? { result } : {}),
                },
              }
            : op,
        ),
      },
      result: undefined,
      onCommit: () => this.workerObservations.settle(id),
    }))
  }
}
