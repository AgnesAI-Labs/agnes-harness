import type { ConnectionStatusEvent, McpServerOpener } from '@agnes/base'
import { assertHostPublication, type Host } from '@agnes/host'
import {
  type McpStatus,
  type McpTool,
  type McpToolCatalogPage,
  validateResourceControlData,
} from '@agnes/protocol'
import { McpOAuthNeedsReconnectError, mcpConnectionFailure } from '@agnes/resource-control-runtime'
import type { McpObservationTicket } from './frames.js'
import { FIRST_ATTEMPT_TIMEOUT_MS } from './mcp-attempt-budget.js'
import {
  type McpBootConfirmReply,
  type McpBootRegistrationRow,
  sameMcpBootInstallation,
} from './mcp-boot-registration.js'
import { withMcpCatalogReadScope } from './mcp-catalog-scope.js'
import {
  createMcpInitialCatalogs,
  type McpCatalogEvidence,
  type McpInitialCatalogs,
  settledWithin,
} from './mcp-initial-catalogs.js'
import { createMcpRowInstallations, mcpRowObservers } from './mcp-row-installations.js'
import {
  type McpServerRowsResult,
  type McpServerSnapshotEntry,
  mcpServerRowsFromDefinitions,
} from './mcp-server-rows.js'
import type { McpStatusEvidence } from './status-frame-buffer.js'

/** The part of Host this runtime drives. Mounted rows are the catalog fact. */
export type McpRowHost = Readonly<{
  extensionRows: Host['extensionRows']
}>

const observedAt = (): string => new Date().toISOString()

/** A status uses the definition and binding captured when its Host installation started. */
function toMcpStatus(
  serverId: string,
  revision: string,
  event: ConnectionStatusEvent,
  bindingKind?: string,
): McpStatus {
  if (event.state === 'ready')
    return {
      serverId,
      connectionState: 'ready',
      observedRevision: revision,
      catalogRevision: event.catalogRevision,
      toolCount: event.toolCount,
      observedAt: observedAt(),
      ...(event.skippedToolCount
        ? { skippedToolCount: event.skippedToolCount, skippedTools: [...(event.skippedTools ?? [])] }
        : {}),
    }
  if (event.state === 'unavailable') {
    const failure = mcpConnectionFailure(event.error, bindingKind)
    // A server that needs sign-in says so even after the retries ran out: only a sign-in helps.
    const code =
      failure.code === 'MCP_OAUTH_NEEDS_RECONNECT' && event.reason !== 'lost'
        ? failure.code
        : event.reason === 'exhausted'
          ? 'MCP_RECONNECT_EXHAUSTED'
          : event.reason === 'lost'
            ? 'MCP_CONNECTION_LOST'
            : failure.code
    return {
      serverId,
      connectionState: 'unavailable',
      observedRevision: null,
      catalogRevision: null,
      toolCount: 0,
      observedAt: observedAt(),
      lastSafeError: {
        code,
        message: failure.message,
      },
    }
  }
  return {
    serverId,
    connectionState: 'connecting',
    observedRevision: null,
    catalogRevision: null,
    toolCount: 0,
    observedAt: observedAt(),
  }
}

/**
 * A skipped entry never becomes a row, so no connection status event will ever describe it: this is
 * its only status, synthesized once per `apply()` straight from `mcpServerRowsFromDefinitions`'s
 * reason, immediately returning disabled or unavailable for entries omitted by the snapshot.
 */
function statusForSkip(serverId: string, reason: string): McpStatus {
  const base = {
    serverId,
    observedRevision: null,
    catalogRevision: null,
    toolCount: 0,
    observedAt: observedAt(),
  }
  if (reason === 'disabled') return { ...base, connectionState: 'disabled' }
  if (reason.startsWith('trust is '))
    return {
      ...base,
      connectionState: 'unavailable',
      lastSafeError: { code: 'MCP_UNTRUSTED_REVISION', message: reason },
    }
  return {
    ...base,
    connectionState: 'unavailable',
    lastSafeError: { code: 'MCP_DEFINITION_INVALID', message: reason },
  }
}

/** A signed-out server's status: no connection, and only a new sign-in brings it back. */
function statusForSignOut(serverId: string): McpStatus {
  return {
    serverId,
    connectionState: 'unavailable',
    observedRevision: null,
    catalogRevision: null,
    toolCount: 0,
    observedAt: observedAt(),
    lastSafeError: mcpConnectionFailure(new McpOAuthNeedsReconnectError(serverId)),
  }
}

export type McpRowApplyResult = Readonly<{
  /** The `ext:` row ids now on the tree for these entries, one per server. */
  rowIds: readonly string[]
  skipped: McpServerRowsResult['skipped']
  /** Every server this apply() was given, with its settled status: the observed outcome for a
   *  (re)started row once its first attempt's result landed or the cap elapsed, an
   *  unchanged row's carried-over status, or a skipped entry's synthesized one. This is what
   *  `resourceMcpApply` returns to the daemon synchronously - no wait for an async status frame. */
  statuses: ReadonlyMap<string, McpStatus>
  /** Read once at hello, after successful boot publication, while these mounts are still selected. */
  bootRegistration?(): readonly McpBootRegistrationRow[] | undefined
  /** Recheck all rows before publishing any confirmation frames on the existing observation stream. */
  confirmBoot?(issued: readonly McpBootRegistrationRow[]): McpBootConfirmReply | undefined
}>

/** Keeps the tree's MCP rows equal to one resource snapshot's MCP entries. */
export type McpRowChange = Readonly<{ ticket: McpObservationTicket; reconnect: boolean }>
type McpApplyOptions = {
  settleCatalogs?: boolean
  bootObservation?: string
  changes?: ReadonlyMap<string, McpRowChange>
}

export type McpRowRuntime = Readonly<{
  apply(entries: readonly McpServerSnapshotEntry[], options?: McpApplyOptions): Promise<McpRowApplyResult>
  /** This server's current installation or snapshot skip status, if one is available. */
  status(serverId: string): McpStatus | undefined
  evidence?(status: McpStatus): McpStatusEvidence | undefined
  /** Join first attempts still inside their original deadline. Named tools skip unrelated cold servers. */
  prepareTurn?(
    signal?: AbortSignal,
    explicitTools?: () => Iterable<string>,
    evidence?: McpCatalogEvidence,
  ): Promise<void>
  /** Wait for the observed installation's ready/failure or retirement. */
  waitForStatus(serverId: string, timeoutMs?: number, signal?: AbortSignal): Promise<McpStatus | undefined>
  /** A page of this server's live tool catalog, or `undefined` if it has no row, no successful sync
   *  yet, or `expectedRevision` no longer matches its current one (the daemon's own guard against
   *  serving a page from a revision the journal has already moved past). */
  tools(serverId: string, expectedRevision: string, cursor?: string): McpToolCatalogPage | undefined
  /** Forces this server's row to remount and reconnect on the *next* `apply()`, even when its
   *  definition revision is unchanged (design §3.3 - the epoch a `resourceMcpReconnect` command
   *  needs, since `superviseConnection`'s own backoff has no external "reconnect now" once it is
   *  past its first attempt, and gives up for good after `maxAttempts`). A no-op until the next
   *  apply(); has no effect on a server apply() has never seen. */
  reconnect(serverId: string): void
  /** After a sign-out: drops this server's row on the *next* `apply()` and mounts none for it, so no
   *  connection holds on to the old sign-in, until `reconnect()` (a new sign-in) or a new revision.
   *  Its status meanwhile reads as needing sign-in. That status is not passed to `onStatus`: the
   *  daemon records it from the sign-out's own reply, as a sign-out. A no-op for a server apply()
   *  has never seen. */
  signOut(serverId: string, ticket?: McpObservationTicket): void
  /** Servers of the last applied snapshot whose first connection is still in progress: their tools
   *  are not registered yet, so a turn starting now runs without them. */
  connecting?(): readonly Readonly<{ serverId: string; displayName: string }>[]
}>

/**
 * The shared session worker's MCP supply: one Host `ext:` row per server,
 * derived from the resource snapshot the worker already reads. Boot and every `resource.stale`
 * reload call the same `apply`, with the snapshot's full entry list.
 *
 * Each call derives every row afresh and hands Host the complete set: the non-MCP rows as they are,
 * plus these. Host reuses a row whose identity did not change and swaps only a row whose did -- an
 * edited definition changes its `revision`, hence its row identity -- so one server's edit remounts
 * that server's row alone, a removed server's row unmounts, and the rest keep their connections.
 * Rows are prepared without `config` on purpose: see `mcpServerRowsFromDefinitions`.
 *
 * `apply` resolves once the rows it (re)mounted finished their first connection attempt, or after
 * `firstAttemptTimeoutMs`: the caller runs it at a turn boundary, so a server enabled or edited before
 * a turn is usable in that turn, as it was when the resource manager connected everything up front
 *. Host's own apply never waits on a connection.
 *
 * Ownership includes all attempted MCP row ids, because individual Host containers may publish
 * successfully even when the overall publication fails. The worker resource slot serializes apply.
 */
export function createMcpRowRuntime(
  deps: Readonly<{
    host: McpRowHost
    env?: Readonly<Record<string, string | undefined>>
    opener: McpServerOpener
    /** Update the Windows worker's private executable policy before any newly enabled row starts. */
    beforeApply?(entries: readonly McpServerSnapshotEntry[]): Promise<void>
    /** Upper bound on waiting for started rows' first connection attempts. */
    firstAttemptTimeoutMs?: number
    /** Shared with cold generation restore so a later turn joins those attempts. */
    initialCatalogs?: McpInitialCatalogs
    /** Every server's live `McpStatus` as it changes, including a skip's synthesized one (design
     *  §3.2) - the daemon's only source of MCP status once management-plane connections are gone.
     *  `apply()`'s own return also carries the settled-by-then value; this is for everything after. */
    onStatus?(serverId: string, status: McpStatus, evidence?: McpStatusEvidence): void
  }>,
): McpRowRuntime {
  let owned: ReadonlySet<string> = new Set()
  const revisions = new Map<string, string>()
  const epochs = new Map<string, number>()
  const requests = new Map<string, string>()
  const signedOut = new Map<string, ReadonlySet<string>>()
  const staticStatuses = new Map<string, McpStatus>()
  const evidenceByStatus = new WeakMap<McpStatus, McpStatusEvidence>()
  let sequence = 0
  const capture = (status: McpStatus, id: string, revision: string, isCurrent: () => boolean) => {
    const evidence = { observation: { id, revision, sequence: ++sequence }, isCurrent }
    evidenceByStatus.set(status, evidence)
    return evidence
  }
  const statusChanged = new Set<() => void>()
  const notify = () => {
    for (const changed of statusChanged) changed()
  }
  const cap = deps.firstAttemptTimeoutMs ?? FIRST_ATTEMPT_TIMEOUT_MS
  const initialCatalogs = deps.initialCatalogs ?? createMcpInitialCatalogs()
  const installations = createMcpRowInstallations(
    initialCatalogs,
    cap,
    (mount, event) => ({
      status: toMcpStatus(mount.serverId, mount.revision, event, mount.bindingKind),
      ...(event.state === 'ready' ? { tools: event.tools } : {}),
    }),
    ({ mount: { serverId, revision }, plan, observationId }, observation, isCurrent) => {
      staticStatuses.delete(serverId)
      const evidence =
        plan.confirmed && observationId
          ? capture(observation.status, observationId, revision, isCurrent)
          : undefined
      deps.onStatus?.(serverId, observation.status, evidence)
      notify()
    },
    notify,
  )
  const status = (serverId: string) =>
    installations.current(serverId)?.published?.status ?? staticStatuses.get(serverId)
  return Object.freeze({
    apply: withMcpCatalogReadScope(
      async (
        entries: readonly McpServerSnapshotEntry[],
        options?: McpApplyOptions,
      ): Promise<McpRowApplyResult> => {
        await deps.beforeApply?.(entries)
        const present = new Set<string>()
        for (const { definition, revision } of entries) {
          const { serverId } = definition
          present.add(serverId)
          revisions.set(serverId, revision)
          const request = options?.changes?.get(serverId)
          const change = request?.ticket
          if (change?.revision === revision && requests.get(serverId) !== change.id) {
            requests.set(serverId, change.id)
            epochs.set(serverId, (epochs.get(serverId) ?? 0) + 1)
            if (request?.reconnect) signedOut.delete(serverId)
          }
        }
        // Disabled and untrusted entries are skipped for their own reason.
        const dropped = new Set(
          entries
            .filter(
              ({ definition, revision, desired, trust }) =>
                signedOut.get(definition.serverId)?.has(revision) &&
                desired === 'enabled' &&
                trust === 'trusted',
            )
            .map(({ definition }) => definition.serverId),
        )
        const publication = installations.begin()
        let published = false
        let started: Promise<unknown>[]
        let rowIds: readonly string[]
        let skipped: McpServerRowsResult['skipped']
        try {
          const rowOptions = { startupCatalogWaitMs: cap, ...(deps.env ? { env: deps.env } : {}) }
          mcpRowObservers.set(rowOptions, ({ definition: { serverId }, revision }) => {
            const request = options?.changes?.get(serverId)?.ticket
            return publication.row(
              serverId,
              revision,
              epochs.get(serverId),
              request?.revision === revision ? request.id : options?.bootObservation,
            )
          })
          const mounting = entries.filter(({ definition }) => !dropped.has(definition.serverId))
          const derived = mcpServerRowsFromDefinitions(mounting, deps.opener, rowOptions)
          skipped = derived.skipped
          const others = deps.host.extensionRows.current().filter((row) => !owned.has(row.id))
          const prepared = derived.rows.map((dynamic) =>
            deps.host.extensionRows.prepare({ extensionId: dynamic.spec.id, dynamic }),
          )
          rowIds = Object.freeze(prepared.map((row) => row.id))
          // Do not republish the ordinary Host tree for an initially empty set.
          if (owned.size || prepared.length) {
            owned = new Set([...owned, ...rowIds])
            const report = await deps.host.extensionRows.apply([...others, ...prepared])
            assertHostPublication(report.publication)
          }
          owned = new Set(rowIds)
          for (const serverId of revisions.keys()) {
            if (present.has(serverId)) continue
            revisions.delete(serverId)
            epochs.delete(serverId)
            requests.delete(serverId)
            signedOut.delete(serverId)
            staticStatuses.delete(serverId)
          }
          for (const {
            definition: { serverId },
            revision,
          } of entries) {
            if (signedOut.get(serverId)?.has(revision)) continue
            signedOut.delete(serverId)
            staticStatuses.delete(serverId)
          }
          for (const { serverId, reason } of skipped)
            staticStatuses.set(serverId, statusForSkip(serverId, reason))
          for (const serverId of dropped) staticStatuses.set(serverId, statusForSignOut(serverId))
          for (const [serverId, value] of staticStatuses) {
            const revision = revisions.get(serverId)
            const change = options?.changes?.get(serverId)?.ticket
            if (revision && change?.revision === revision)
              capture(value, change.id, revision, () => staticStatuses.get(serverId) === value)
          }
          published = true
        } finally {
          started = publication.finish(published)
        }
        for (const { serverId } of skipped) {
          const skippedStatus = staticStatuses.get(serverId)
          if (skippedStatus) deps.onStatus?.(serverId, skippedStatus)
        }
        notify()
        // Cold startup publishes the rows and returns. Named turns and live edits still wait.
        if (options?.settleCatalogs !== false) await settledWithin(started, cap)
        const settled = new Map<string, McpStatus>()
        for (const serverId of present) {
          const observed = status(serverId)
          if (observed) settled.set(serverId, observed)
        }
        const invitation = options?.bootObservation
        const bootTargets =
          invitation && options?.settleCatalogs === false && !options.changes
            ? () => {
                const targets: NonNullable<ReturnType<typeof publication.bootTarget>>[] = []
                for (const { definition, revision, desired, trust } of entries) {
                  if (desired !== 'enabled' || trust !== 'trusted' || definition.transport.kind === 'stdio')
                    continue
                  const serverId = definition.serverId
                  if (epochs.has(serverId)) return undefined
                  const target = publication.bootTarget(serverId, revision, invitation)
                  if (!target) return undefined
                  targets.push(target)
                }
                return targets.length ? targets : undefined
              }
            : undefined
        return Object.freeze({
          rowIds,
          skipped,
          statuses: settled,
          ...(bootTargets && invitation
            ? {
                bootRegistration() {
                  const targets = bootTargets()
                  if (targets?.some(({ row }) => row.remainingMs !== null && row.remainingMs <= 0)) return
                  return targets?.map(({ row }) => row)
                },
                confirmBoot(issued: readonly McpBootRegistrationRow[]): McpBootConfirmReply | undefined {
                  const targets = bootTargets()
                  const report = deps.onStatus
                  if (
                    !report ||
                    !targets ||
                    targets.length !== issued.length ||
                    !targets.every(({ row }, index) => {
                      const original = issued[index]
                      return original && sameMcpBootInstallation(row, original)
                    })
                  )
                    return undefined
                  // Only an otherwise valid confirmation may request ordinary recovery.
                  // Do not publish even a partial set of observations for an expired batch.
                  if (targets.some(({ row }) => row.remainingMs !== null && row.remainingMs <= 0))
                    throw Object.assign(new Error('MCP boot attempt expired'), {
                      code: 'E_MCP_BOOT_CONFIRM_EXPIRED',
                    })
                  const rows = targets.map(({ row, status, isCurrent }) => {
                    // Keep the original status and timestamp. Only its transmission has a new sequence.
                    const observation = { id: invitation, revision: row.revision, sequence: ++sequence }
                    report(row.serverId, status, { observation, isCurrent })
                    return { ...row, sequence: observation.sequence }
                  })
                  return { rows }
                },
              }
            : {}),
        })
      },
    ),
    async prepareTurn(signal, explicitTools, evidence) {
      // A composition can mount these factories after apply() has returned. Its first model
      // request joins those attempts inside the deadline they already started with.
      await initialCatalogs.settle(signal, explicitTools, evidence)
    },
    status,
    evidence(observed) {
      const evidence = evidenceByStatus.get(observed)
      return evidence?.isCurrent() ? evidence : undefined
    },
    waitForStatus(serverId, timeoutMs = cap, signal) {
      if (signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'))
      const installation = installations.current(serverId)
      const observed = status(serverId)
      if (observed?.connectionState !== 'connecting') return Promise.resolve(observed)
      return new Promise((resolve, reject) => {
        const finish = (status: McpStatus | undefined, aborted = false) => {
          clearTimeout(timer)
          statusChanged.delete(changed)
          signal?.removeEventListener('abort', abort)
          if (aborted) reject(new DOMException('aborted', 'AbortError'))
          else resolve(status)
        }
        const changed = () => {
          const current = installations.current(serverId)
          if (current !== installation) finish(current ? undefined : status(serverId))
          else {
            const observed = status(serverId)
            if (observed?.connectionState !== 'connecting') finish(observed)
          }
        }
        const abort = () => finish(undefined, true)
        const timer = setTimeout(
          () => {
            const timeout: McpStatus = {
              ...observed,
              connectionState: 'unavailable',
              observedAt: observedAt(),
              lastSafeError: {
                code: 'MCP_OBSERVATION_TIMEOUT',
                message: 'MCP connection did not report its status before the deadline',
              },
            }
            const evidence = evidenceByStatus.get(observed)
            if (evidence) evidenceByStatus.set(timeout, evidence)
            finish(timeout)
          },
          Math.max(0, timeoutMs),
        )
        statusChanged.add(changed)
        signal?.addEventListener('abort', abort, { once: true })
        changed()
      })
    },
    tools(serverId, expectedRevision, cursor) {
      const observed = installations.current(serverId)?.published
      const catalogRevision = observed?.status.catalogRevision
      if (!observed?.tools || !catalogRevision || observed.status.observedRevision !== expectedRevision)
        return undefined
      return catalogPage(serverId, catalogRevision, observed.tools, cursor)
    },
    reconnect(serverId) {
      if (!revisions.has(serverId)) return
      epochs.set(serverId, (epochs.get(serverId) ?? 0) + 1)
      signedOut.delete(serverId)
    },
    signOut(serverId, ticket) {
      const revision = revisions.get(serverId)
      if (revision === undefined) return
      const mounted = installations.current(serverId)?.mount.revision
      signedOut.set(serverId, new Set(mounted === undefined ? [revision] : [revision, mounted]))
      // The stored sign-in is already gone. A failed unmount cannot make this authorization live.
      installations.revoke(serverId)
      const value = statusForSignOut(serverId)
      staticStatuses.set(serverId, value)
      if (ticket?.revision === revision)
        capture(value, ticket.id, revision, () => staticStatuses.get(serverId) === value)
      notify()
    },
    connecting: installations.connecting,
  })
}

/** How long a turn waits for a newly enabled server's first connection. A server still connecting
 * after this starts the turn without its tools, and the session shows a quiet notice instead; its
 * tools join the next turn once connected. Cold historical restore uses the same cap but does not
 * spend it on servers the turn did not name. */
export { FIRST_ATTEMPT_TIMEOUT_MS, settledWithin }

/** Matches the protocol schema's `McpToolCatalogPage.items` cap. */
const PAGE_SIZE = 100

/** A decimal-offset cursor over an already-sorted tool list; same semantics as the retired
 *  management-plane manager's own (`resource-control-runtime/src/mcp.ts`'s `catalogPage`), kept here
 *  independently since row-based and manager-based catalogs are now different data. */
function catalogPage(
  serverId: string,
  catalogRevision: string,
  tools: Extract<ConnectionStatusEvent, { state: 'ready' }>['tools'],
  cursor?: string,
): McpToolCatalogPage {
  const offset = cursor === undefined ? 0 : /^(?:0|[1-9][0-9]*)$/.test(cursor) ? Number(cursor) : -1
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > tools.length)
    throw new TypeError('invalid MCP tool cursor')
  const slice = tools.slice(offset, offset + PAGE_SIZE)
  // Catalog validation already skips every tool outside the protocol `McpTool` shape, so this filter
  // drops nothing today; it stays as a defence because the page is protocol-typed. The cursor still
  // advances by the raw slice, not the filtered count, so a dropped tool is skipped exactly once.
  const items = slice.filter((tool): tool is McpTool => validateResourceControlData('McpTool', tool).ok)
  return Object.freeze({
    serverId,
    catalogRevision,
    items: [...items],
    ...(offset + slice.length < tools.length ? { nextCursor: String(offset + slice.length) } : {}),
  })
}
