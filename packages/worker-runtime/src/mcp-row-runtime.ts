import type { ConnectionStatusEvent, McpServerOpener } from '@agnes/base'
import { assertHostPublication, bindMcpCatalogScope, type Host } from '@agnes/host'
import {
  type McpStatus,
  type McpTool,
  type McpToolCatalogPage,
  validateResourceControlData,
} from '@agnes/protocol'
import { McpOAuthNeedsReconnectError, mcpConnectionFailure } from '@agnes/resource-control-runtime'
import { withMcpCatalogReadScope } from './mcp-catalog-scope.js'
import {
  createMcpInitialCatalogs,
  type McpCatalogEvidence,
  type McpInitialCatalogs,
  settledWithin,
} from './mcp-initial-catalogs.js'
import {
  type McpServerRowsResult,
  type McpServerSnapshotEntry,
  mcpServerRowsFromDefinitions,
} from './mcp-server-rows.js'

/** The part of Host this runtime drives. `kernel` receives the mounted-catalog fact. */
export type McpRowHost = Readonly<{
  extensionRows: Host['extensionRows']
  kernel?: Host['kernel']
}>

/** One server's live catalog, kept for `tools()` pagination independent of the status frame the
 *  daemon already has - the same content, read back on demand instead of streamed. */
type Catalog = Readonly<{
  revision: string
  catalogRevision: string
  tools: readonly Readonly<{ name: string; description: string; inputSchema: Record<string, unknown> }>[]
}>

const observedAt = (): string => new Date().toISOString()

/**
 * Turns one server's live `ConnectionStatusEvent` into the full `McpStatus` the daemon's journal
 * expects, filling in what a single event does not itself carry: which definition revision this row
 * is running, and a timestamp. `revision` is this row's own mount identity input, not a live read -
 * a row survives unchanged across `apply()` calls exactly because its revision did not change, so
 * whichever revision is current when the event fires is the one this status is about.
 * `bindingKind` is a remote server's secret binding, which decides what a 401 or 403 means.
 */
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
}>

/** Keeps the tree's MCP rows equal to one resource snapshot's MCP entries. */
export type McpRowRuntime = Readonly<{
  apply(
    entries: readonly McpServerSnapshotEntry[],
    options?: { settleCatalogs?: boolean },
  ): Promise<McpRowApplyResult>
  /** This server's last-known status, or `undefined` if it has never been part of any applied
   *  snapshot. Read after an out-of-band status frame, or by a caller that only has a serverId. */
  status(serverId: string): McpStatus | undefined
  /** Join first attempts still inside their original deadline. Named tools skip unrelated cold servers. */
  prepareTurn?(
    signal?: AbortSignal,
    explicitTools?: () => Iterable<string>,
    evidence?: McpCatalogEvidence,
  ): Promise<void>
  /** Wait for the current row's ready/failure observation, including a generation remount. */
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
  signOut(serverId: string): void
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
 * Which rows are "ours" is tracked here rather than matched by id prefix: `agnes/mcp-*` also names
 * other builtin extensions. Only a successful apply replaces that set; a rejected apply leaves Host on
 * its previous rows (Host restores them itself) and this runtime on its previous set, so the caller's
 * retry starts from the same place. Callers serialize `apply` (boot runs before any reload can start,
 * and reloads are single-flighted by the worker's resource slot).
 */
export function createMcpRowRuntime(
  deps: Readonly<{
    host: McpRowHost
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
    onStatus?(serverId: string, status: McpStatus): void
  }>,
): McpRowRuntime {
  let owned: ReadonlySet<string> = new Set()
  // The daemon-authored revision each present server is currently mounted at - not necessarily what
  // the row was actually identity-mounted under, see `epochs` below - so a status event (which does
  // not itself carry one) can still be turned into a complete McpStatus. Rebuilt on every apply().
  const revisions = new Map<string, string>()
  // Bumped by reconnect(); folded into the identity mcpServerRowsFromDefinitions mounts a server's
  // row under, so a forced reconnect remounts (and thus reconnects) even when the daemon's own
  // revision for this server has not changed. Never reported as this server's `observedRevision` -
  // `revisions` above keeps the real one for that.
  const epochs = new Map<string, number>()
  // Set by signOut(): the revision a server was signed out at. While its entry still has that
  // revision, apply() leaves it unmounted; reconnect() or a new revision ends it.
  const signedOut = new Map<string, string>()
  // Every present server's last-known status, kept across apply() calls: an unchanged row fires no
  // fresh event, so its status here is exactly the one still-accurate answer for it.
  const statuses = new Map<string, McpStatus>()
  const catalogs = new Map<string, Catalog>()
  const statusChanged = new Set<() => void>()
  const displayNames = new Map<string, string>()
  const bindingKinds = new Map<string, string>()
  const cap = deps.firstAttemptTimeoutMs ?? FIRST_ATTEMPT_TIMEOUT_MS
  const initialCatalogs = deps.initialCatalogs ?? createMcpInitialCatalogs()
  // Enabled trusted rows can publish after the turn snapshot. Connection state is not the fact.
  let publishable = false
  if (deps.host.kernel) bindMcpCatalogScope(deps.host.kernel, () => publishable)
  return Object.freeze({
    apply: withMcpCatalogReadScope(
      async (
        entries: readonly McpServerSnapshotEntry[],
        options?: { settleCatalogs?: boolean },
      ): Promise<McpRowApplyResult> => {
        await deps.beforeApply?.(entries)
        const present = new Set(entries.map((entry) => entry.definition.serverId))
        for (const serverId of [...revisions.keys()])
          if (!present.has(serverId)) {
            revisions.delete(serverId)
            statuses.delete(serverId)
            catalogs.delete(serverId)
            epochs.delete(serverId)
            signedOut.delete(serverId)
            for (const notify of statusChanged) notify()
          }
        displayNames.clear()
        bindingKinds.clear()
        for (const entry of entries) {
          revisions.set(entry.definition.serverId, entry.revision)
          displayNames.set(entry.definition.serverId, entry.definition.displayName)
          if (entry.definition.transport.kind !== 'stdio')
            bindingKinds.set(entry.definition.serverId, entry.definition.secretBinding.kind)
        }
        for (const [serverId, revision] of signedOut)
          if (revisions.get(serverId) !== revision) signedOut.delete(serverId)
        // A signed-out server that would otherwise run gets no row; a disabled or untrusted one is
        // skipped for that reason, as before.
        const dropped = entries.filter(
          (entry) =>
            signedOut.has(entry.definition.serverId) &&
            entry.desired === 'enabled' &&
            entry.trust === 'trusted',
        )
        // A row's extension starts while Host applies it, so by the time Host's apply resolves this
        // holds exactly the rows Host (re)mounted in this call -- never an unchanged row.
        const started: Promise<unknown>[] = []
        const mounting = entries
          .filter((entry) => !dropped.includes(entry))
          .map((entry) => {
            const epoch = epochs.get(entry.definition.serverId)
            return epoch === undefined ? entry : { ...entry, revision: `${entry.revision}#${epoch}` }
          })
        const { rows, skipped } = mcpServerRowsFromDefinitions(mounting, deps.opener, {
          // The same bound apply() waits. A later turn joins only the time still left on this attempt.
          startupCatalogWaitMs: cap,
          onFirstAttempt: (serverId, ready) => {
            started.push(ready)
            // Named turns join this attempt. Unrelated servers stay in the background.
            initialCatalogs.track(ready, cap, serverId)
          },
          onStatus: (serverId, event) => {
            const revision = revisions.get(serverId)
            // A signed-out server's row is going or gone; what it reports no longer describes it.
            if (revision === undefined || signedOut.has(serverId)) return
            const status = toMcpStatus(serverId, revision, event, bindingKinds.get(serverId))
            statuses.set(serverId, status)
            if (event.state === 'ready')
              catalogs.set(serverId, { revision, catalogRevision: event.catalogRevision, tools: event.tools })
            deps.onStatus?.(serverId, status)
            for (const notify of statusChanged) notify()
          },
        })
        // Enabled trusted rows can publish after the snapshot freezes. Connection state is not the fact.
        publishable = rows.length > 0 || owned.size > 0
        const others = deps.host.extensionRows.current().filter((row) => !owned.has(row.id))
        const prepared = rows.map((dynamic) =>
          deps.host.extensionRows.prepare({ extensionId: dynamic.spec.id, dynamic }),
        )
        // A composition may apply only part of this desired set. Retain ownership of attempted ids
        // too, so retry/replacement cannot mistake partially published MCP rows for unrelated code.
        // A fresh empty MCP set owns nothing to publish. Keep policy/status synchronization, but
        // do not re-verify and republish the entire ordinary Host tree just to add zero rows.
        if (owned.size || prepared.length) {
          owned = new Set([...owned, ...prepared.map((row) => row.id)])
          const report = await deps.host.extensionRows.apply([...others, ...prepared])
          assertHostPublication(report.publication)
        }
        const rowIds = Object.freeze(prepared.map((row) => row.id))
        owned = new Set(rowIds)
        publishable = rowIds.length > 0
        // Cold startup publishes the rows and returns. Named turns and live edits still wait.
        if (options?.settleCatalogs !== false) await settledWithin(started, cap)
        for (const { serverId, reason } of skipped) {
          const status = statusForSkip(serverId, reason)
          statuses.set(serverId, status)
          catalogs.delete(serverId)
          deps.onStatus?.(serverId, status)
          for (const notify of statusChanged) notify()
        }
        for (const entry of dropped) {
          statuses.set(entry.definition.serverId, statusForSignOut(entry.definition.serverId))
          catalogs.delete(entry.definition.serverId)
          for (const notify of statusChanged) notify()
        }
        const settled = new Map<string, McpStatus>()
        for (const serverId of present) {
          const status = statuses.get(serverId)
          if (status) settled.set(serverId, status)
        }
        return Object.freeze({ rowIds, skipped, statuses: settled })
      },
    ),
    async prepareTurn(signal, explicitTools, evidence) {
      // A composition can mount these factories after apply() has returned. Its first model
      // request joins those attempts inside the deadline they already started with.
      await initialCatalogs.settle(signal, explicitTools, evidence)
    },
    status: (serverId) => statuses.get(serverId),
    waitForStatus(serverId, timeoutMs = cap, signal) {
      if (signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'))
      const observed = statuses.get(serverId)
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
          const status = statuses.get(serverId)
          if (status?.connectionState !== 'connecting') finish(status)
        }
        const abort = () => finish(undefined, true)
        const timer = setTimeout(
          () =>
            finish({
              ...observed,
              connectionState: 'unavailable',
              observedAt: observedAt(),
              lastSafeError: {
                code: 'MCP_CONNECT_TIMEOUT',
                message: 'MCP connection did not become ready before the deadline',
              },
            }),
          Math.max(0, timeoutMs),
        )
        statusChanged.add(changed)
        signal?.addEventListener('abort', abort, { once: true })
        changed()
      })
    },
    tools(serverId, expectedRevision, cursor) {
      const catalog = catalogs.get(serverId)
      if (!catalog || catalog.revision !== expectedRevision) return undefined
      return catalogPage(serverId, catalog.catalogRevision, catalog.tools, cursor)
    },
    reconnect(serverId) {
      epochs.set(serverId, (epochs.get(serverId) ?? 0) + 1)
      signedOut.delete(serverId)
    },
    signOut(serverId) {
      const revision = revisions.get(serverId)
      if (revision !== undefined) signedOut.set(serverId, revision)
    },
    connecting() {
      return [...displayNames]
        .filter(([serverId]) => statuses.get(serverId)?.connectionState === 'connecting')
        .map(([serverId, displayName]) => Object.freeze({ serverId, displayName }))
    },
  })
}

/** How long a turn waits for a newly enabled server's first connection. A server still connecting
 * after this starts the turn without its tools, and the session shows a quiet notice instead; its
 * tools join the next turn once connected. Cold historical restore uses the same cap but does not
 * spend it on servers the turn did not name. */
export const FIRST_ATTEMPT_TIMEOUT_MS = 10_000
export { settledWithin }

/** Matches the protocol schema's `McpToolCatalogPage.items` cap. */
const PAGE_SIZE = 100

/** A decimal-offset cursor over an already-sorted tool list; same semantics as the retired
 *  management-plane manager's own (`resource-control-runtime/src/mcp.ts`'s `catalogPage`), kept here
 *  independently since row-based and manager-based catalogs are now different data. */
function catalogPage(
  serverId: string,
  catalogRevision: string,
  tools: Catalog['tools'],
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
