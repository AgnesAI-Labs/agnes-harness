import {
  MetadataToolIndex,
  type ToolIndex,
  type ToolIndexHit,
  type ToolIndexRow,
} from '../../../src/mcp/index-table.js'
import { mcpPublicToolName, mcpStablePrefix } from '../../../src/mcp/naming.js'
import type { McpRenamedTool, McpSkippedTool } from '../../../src/mcp/register.js'
import type { SeamAdaptersView } from '../../../src/seam-init.js'

/**
 * Host-private handle over the shared cross-server tool index (stage 2b, D110′). Created once at
 * Host assembly and handed to `agnes/mcp-search` and every MCP server row through
 * `buildEcosystemContext`, so `tool_search`/`tool_describe` stay a single cross-server surface even
 * though each server's tools are now registered by its own independent row.
 *
 * `upsert`/`remove`/`clear` are the cross-server duplicate-name guard the old single-extension loop
 * got for free by registering every server through one shared `claimedNames` set (register.ts's
 * `registerRemoteToolsStrict`); split across independent rows, nothing else would notice two
 * servers exposing the same tool name until the second one silently overwrote the first row's index
 * entry.
 *
 * `search`/`get` delegate straight to the wrapped index with no ownership check -- they exist so
 * `agnes/mcp-search` can depend on this one handle instead of also reaching for the raw `ToolIndex`,
 * matching the design's "one handle, handed to mcp-search and every MCP row alike". Read access
 * needs no per-server authority; only the write side does.
 */
/** A mounted MCP row that tool discovery can join without opening a second connection. */
export type McpDiscoverySource = Readonly<{
  id: string
  label: string
  state(): 'connecting' | 'ready' | 'failed'
  /** Joins this row's existing first attempt within its original deadline. */
  waitForCatalog?(signal: AbortSignal): Promise<void>
}>

export type McpCatalogHub = Readonly<{
  /**
   * Registers `serverId`'s current tool catalog. Rejects (and writes nothing) if any row's name is
   * already claimed by a different server; the caller's own registration must not proceed either --
   * see `registerRemoteToolsStrict`'s own `claimedNames` check for the equivalent single-extension
   * behavior this preserves per-server.
   */
  upsert(serverId: string, rows: readonly ToolIndexRow[], claimant?: object): void
  /**
   * Releases every name `serverId` currently owns. A `serverId` with no rows is a no-op.
   *
   * With `claimant`, releases only if `serverId`'s current claim was made by that same claimant.
   * An MCP server update replaces its row under the same row id (MCP-ROWS step 3: one row, not the
   * tree), so the outgoing and incoming row instances share a `serverId`; the outgoing instance's
   * disposal is asynchronous and can land after the incoming instance already upserted. Without the
   * claimant check that late `remove` would wipe the new instance's rows.
   */
  remove(serverId: string, claimant?: object): void
  /** Releases every claim and clears the underlying index. Called once at Host assembly, mirroring
   * the single-extension loop's own boot-time `deps.index.clear()`. */
  clear(): void
  /**
   * Records how a mounted server row's connection stands, as its supervisor last reported it, so the
   * model can be told which servers' tools are missing. `undefined` drops the server; only the row
   * instance (`claimant`) that reported last may drop it, so a replaced row's late disposal cannot
   * erase its successor's state.
   */
  readiness(serverId: string, claimant: object, value?: McpServerReadiness): void
  /** Mounted servers that are not ready, ordered by name. */
  unready(visible?: (server: string) => boolean): readonly McpServerReadiness[]
  /**
   * Records catalog adjustments and withheld review states for the model's note.
   * An empty adjustment drops the server; the same claimant rule applies.
   */
  adjusted(serverId: string, claimant: object, value?: McpCatalogAdjustment): void
  /** Servers whose catalog skipped or renamed tools, ordered by name. */
  adjustments(visible?: (server: string, name?: string) => boolean): readonly McpCatalogAdjustment[]
  /** Recently withdrawn public names. A live registration always clears its tombstone. */
  retiredBy?(name: string): string | undefined
  retirements?(): readonly { name: string; server: string }[]
  ownerOf?(name: string): string | undefined
  /** Read-through to the wrapped index; see `ToolIndex.search`. */
  search(query: string, limit: number): ToolIndexHit[]
  /** Read-through to the wrapped index; see `ToolIndex.get`. */
  get(name: string): ToolIndexRow | undefined
  /** Optional so existing hub fakes stay valid. The real hub always provides both. */
  discoverySources?(): readonly McpDiscoverySource[]
  trackDiscoverySource?(source: McpDiscoverySource): () => void
}>

export class McpCatalogNameConflictError extends Error {
  constructor(
    readonly toolName: string,
    readonly claimedBy: string,
  ) {
    super(`MCP tool name already claimed by another server: ${toolName} (owned by ${claimedBy})`)
    this.name = 'McpCatalogNameConflictError'
  }
}

/** A mounted MCP server's connection as the model is told about it: its tools are missing unless `ready`. */
export type McpServerReadiness = Readonly<{ name: string; state: 'connecting' | 'failed' | 'ready' }>

/** Tools of one mounted server the model is not shown as listed: skipped with a reason, or renamed. */
export type McpCatalogAdjustment = Readonly<{
  name: string
  skipped: readonly McpSkippedTool[]
  renamed: readonly McpRenamedTool[]
  withheld?: Readonly<{ pending: boolean; rejected: boolean }>
}>

type Claimed<T> = Map<string, { claimant: object; value: T }>

function claim<T>(map: Claimed<T>, serverId: string, claimant: object, value: T | undefined): void {
  if (value) map.set(serverId, { claimant, value })
  else if (map.get(serverId)?.claimant === claimant) map.delete(serverId)
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)

export function createMcpCatalogHub(index: ToolIndex): McpCatalogHub {
  const readiness: Claimed<McpServerReadiness> = new Map()
  const adjustments: Claimed<McpCatalogAdjustment> = new Map()
  /** Tool name -> the one serverId that currently owns it. */
  const owners = new Map<string, string>()
  const retired = new Map<string, string>()
  function withdraw(names: readonly string[], server: string) {
    if (!names.length) return
    index.delete(names)
    for (const name of names) {
      owners.delete(name)
      retired.set(name, server)
    }
    while (retired.size > 1000) retired.delete(retired.keys().next().value!)
  }
  /** serverId -> whoever made its latest upsert (only when the caller passed a claimant). */
  const claimants = new Map<string, object>()
  const sources = new Set<McpDiscoverySource>()

  return Object.freeze({
    upsert(serverId, rows, claimant) {
      const conflict = rows.find((row) => {
        const owner = owners.get(row.name)
        return owner !== undefined && owner !== serverId
      })
      if (conflict) throw new McpCatalogNameConflictError(conflict.name, owners.get(conflict.name) as string)
      // Replace this server's prior claim set atomically: a name it owned before but no longer
      // contributes (a tool the server removed) must leave both the index and `owners`, not linger
      // as a stale claim that blocks every other server from ever using that name again.
      const stale = [...owners].filter(([, owner]) => owner === serverId).map(([name]) => name)
      const keep = new Set(rows.map((row) => row.name))
      const toRemove = stale.filter((name) => !keep.has(name))
      withdraw(toRemove, serverId)
      index.upsert([...rows])
      for (const row of rows) {
        owners.set(row.name, serverId)
        retired.delete(row.name)
      }
      if (claimant) claimants.set(serverId, claimant)
      else claimants.delete(serverId)
    },
    remove(serverId, claimant) {
      if (claimant && claimants.has(serverId) && claimants.get(serverId) !== claimant) return
      claimants.delete(serverId)
      const owned = [...owners].filter(([, owner]) => owner === serverId).map(([name]) => name)
      withdraw(owned, serverId)
    },
    clear() {
      index.clear()
      owners.clear()
      retired.clear()
      claimants.clear()
      readiness.clear()
      adjustments.clear()
      sources.clear()
    },
    readiness(serverId, claimant, value) {
      claim(readiness, serverId, claimant, value)
    },
    unready(visible) {
      return [...readiness]
        .filter(([id, { value }]) => value.state !== 'ready' && (!visible || visible(id)))
        .map(([, { value }]) => value)
        .sort(byName)
    },
    adjusted(serverId, claimant, value) {
      const some = value && (value.skipped.length > 0 || value.renamed.length > 0 || value.withheld)
      if (some) claim(adjustments, serverId, claimant, value)
      else if (adjustments.get(serverId)?.claimant === claimant) adjustments.delete(serverId)
    },
    adjustments(visible) {
      const prefixes = visible
        ? [
            ...new Set([...readiness.keys(), ...adjustments.keys(), ...owners.values(), ...retired.values()]),
          ].map((id) => ({ id, prefix: mcpStablePrefix(id) }))
        : []
      return [...adjustments]
        .flatMap(([id, { value }]) => {
          if (!visible) return [value]
          if (!visible(id)) return []
          const allowed = (name: string) => {
            const owner = owners.get(name) ?? retired.get(name)
            if (
              owner !== undefined
                ? owner !== id
                : prefixes.some((other) => other.id !== id && name.startsWith(other.prefix))
            )
              return false
            return visible(id, name)
          }
          const aliases = new Map(value.renamed.map((row) => [row.name, row.as]))
          const renamed = value.renamed.filter((row) => allowed(row.as))
          const skipped = value.skipped.filter(
            (row) =>
              row.name !== undefined && allowed(aliases.get(row.name) ?? mcpPublicToolName(id, row.name)),
          )
          return skipped.length || renamed.length || value.withheld ? [{ ...value, renamed, skipped }] : []
        })
        .sort(byName)
    },
    retiredBy: (name) => retired.get(name),
    retirements: () => [...retired].map(([name, server]) => ({ name, server })),
    ownerOf: (name) => owners.get(name),
    search(query, limit) {
      return index.search(query, limit)
    },
    get(name) {
      return index.get(name)
    },
    discoverySources: () => [...new Map([...sources].map((source) => [source.id, source])).values()],
    trackDiscoverySource(source) {
      sources.add(source)
      return () => {
        sources.delete(source)
      }
    },
  })
}

/** Just what `mcpCatalogHubFor` reads from a `SeamInitContext`. */
export type McpCatalogHubContext = Readonly<{
  signal: AbortSignal
  adapters: Readonly<{ storage: SeamAdaptersView['storage'] }>
}>

/** One hub per Host, keyed by that Host's abort signal. */
const hubsByHost = new WeakMap<AbortSignal, McpCatalogHub>()

/**
 * The one `McpCatalogHub` for the Host a context came from (stage 2b, D110'): created -- and its
 * index cleared -- on the first call in that Host, the same instance on every later call, including
 * across extension reloads. This is how the design's "created once at Host assembly, handed to
 * agnes/mcp-search and every MCP row" holds without Host core importing @agnes/base, which
 * host/test/boundary.test.ts forbids: Host only passes each consumer its `SeamInitContext` (bundled
 * factories and dynamic rows alike, see host's `DynamicExtension`), and every consumer asks here.
 *
 * Keyed by `ctx.signal` because Host creates exactly one AbortController per `assemble()` and hands
 * its signal to every context it builds, reloads included -- stable within a Host, distinct across
 * Hosts. A module-level singleton would instead be shared by every Host in the process (several
 * test hosts in one worker would see each other's catalogs). The WeakMap entry goes away with the
 * Host.
 *
 * Invariants a caller must keep:
 * - `ctx.adapters.storage` is owner-scoped, and the first call binds the hub to its caller's scope.
 *   Every consumer must therefore be owned by `@agnes/base` (mcp-search is; step 3's MCP rows must
 *   use `spec.package: '@agnes/base'`), or the hub would land in whichever package asked first.
 * - The metadata namespace is `tool_index`; catalog data is rebuilt.
 *   The first call clears it, and nothing else writes that namespace any more.
 */
export function mcpCatalogHubFor(ctx: McpCatalogHubContext): McpCatalogHub {
  const existing = hubsByHost.get(ctx.signal)
  if (existing) return existing
  const hub = createMcpCatalogHub(new MetadataToolIndex(ctx.adapters.storage.namespace('tool_index')))
  // The index namespace outlives the process; a killed Host's rows are stale. Cleared once per Host.
  hub.clear()
  hubsByHost.set(ctx.signal, hub)
  return hub
}
