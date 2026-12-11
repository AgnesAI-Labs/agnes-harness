import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  type ConnectionStatusEvent,
  type McpServerConfig,
  type McpServerOpener,
  mcpCatalogHubFor,
  mcpServerConfigFromDefinition,
  mcpServerExtension,
  mcpServerExtensionId,
  mcpStablePrefix,
} from '@agnes/base'
import type { DynamicExtension } from '@agnes/host'
import { RELEASE_DEFAULTS } from '@agnes/package-manager'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import {
  type DesiredState,
  type McpServerDefinitionInput,
  type TrustState,
  validateResourceControlData,
} from '@agnes/protocol'

import { leaseMcpConnection } from './mcp-connection-pool.js'

/** One snapshot entry -- structurally `@agnes/resource-control-runtime`'s `McpManagedInput`
 * (`worker-runtime.ts`'s `mcp: readonly McpManagedInput[]`), so the snapshot's own entries are
 * assignable here without this package taking on that (layer-6) dependency itself. */
export type McpServerSnapshotEntry = Readonly<{
  definition: McpServerDefinitionInput
  /** Changes whenever anything about this definition changes (daemon-assigned). It becomes the row's
   * `spec.revision`, hence its `entryRevision`, hence its mount identity -- which is exactly what lets
   * an edited server replace only its own row (see the doc comment on mcpServerRowsFromDefinitions). */
  revision: string
  desired: DesiredState
  trust: TrustState
}>

export type McpServerRowsResult = Readonly<{
  rows: readonly Readonly<DynamicExtension>[]
  /**
   * A definition this snapshot carries but that will not become a row, with why. Never a reason to
   * fail the whole derivation: a failure excludes only this server, never the entire tree.
   */
  skipped: readonly Readonly<{ serverId: string; reason: string }>[]
}>

function hash8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 8)
}

function currentMcpServer(snapshotPath: string, serverId: string): McpServerSnapshotEntry | undefined {
  // Management commits the snapshot before waiting for running turns to release their Host rows.
  try {
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      version: number
      mcpAuthority: string
      mcp: McpServerSnapshotEntry[]
    }
    if (snapshot.version !== 1 || snapshot.mcpAuthority !== 'resource-control') return undefined
    const row = snapshot.mcp.find((entry) => entry.definition.serverId === serverId)
    return row?.desired === 'enabled' && row.trust === 'trusted' ? row : undefined
  } catch {
    return undefined
  }
}

function withLiveReview(config: McpServerConfig, snapshotPath: string): McpServerConfig {
  const current = () => currentMcpServer(snapshotPath, config.id)
  const review = config.toolReview
  if (!review)
    return {
      ...config,
      allowUnreviewedCall: () => {
        const row = current()
        return row !== undefined && row.definition.toolReviews === undefined
      },
    }
  return {
    ...config,
    toolReview: {
      ...review,
      isCurrent(digest, readOnly) {
        const row = current()
        if (!row) return false
        const decision = mcpServerConfigFromDefinition(row.definition, true).toolReview
        return (
          decision?.source === review.source &&
          decision.decisions.some(
            (entry) =>
              entry.digest === digest &&
              entry.decision === 'approved' &&
              (entry.readOnly === true) === readOnly,
          )
        )
      },
    },
  }
}

/**
 * Derives one Host-owned `ext:` row per MCP server in a snapshot. Pure: the same `entries`
 * (by value) always derives the same `rows`/`skipped` -- every
 * field of the returned `DynamicExtension`s is computed from `entries` and `opener` alone, and
 * `opener` is definition-agnostic (one instance serves every row, see `McpServerOpener`'s own doc
 * comment), so it never makes two calls with the same input diverge. A row's `factory` closure is a
 * fresh function value each call (functions cannot be identity-compared for "did this derive the
 * same row"), but its own behavior is fully determined by the same inputs.
 *
 * Which servers become rows is exactly which servers the resource manager would connect
 * (`resource-control-runtime/src/mcp.ts` `connectManaged`): `desired === 'enabled'` and
 * `trust === 'trusted'`. An OAuth server is a row like any other; its opener asks the stored
 * sign-in for a token on every request.
 *
 * Per-server precheck: each definition is re-validated against the
 * protocol schema; one that fails is skipped with a reason and never turns the rest of the batch --
 * let alone the tree -- into a failure. (`assertPublishableRows`, the other half of that precheck,
 * inspects row `config`; these rows never carry one, see below.)
 *
 * **Update one row, never the whole tree.** A row never carries a `config`: the definition lives only
 * in the factory's closure, and an edit surfaces as a new `revision` -> `spec.revision` ->
 * `entryRevision` -> mount identity (plugin-runtime's `buildMountIdentity`). `canReuseRowImporter`
 * (host/src/runtime-target-publisher.ts) lets an identity change through the live-tree transaction,
 * so only that server's row is swapped. A row that instead changed its `config` under an unchanged
 * identity would hit the `builtin:` config-equality check there and fall back to a full rebuild --
 * which is why the caller must `prepare()` these rows without a `config` (host/test/assemble/
 * ext-rows-dynamic.test.ts pins both shapes). The extension id itself stays stable per server
 * (`hash8(serverId)`), so an edit is a replace of the same row id, not a remove plus an add.
 */
export function mcpServerRowsFromDefinitions(
  entries: readonly McpServerSnapshotEntry[],
  opener: McpServerOpener,
  options: Readonly<{
    /** Called when a row's extension starts, with its first connection attempt's outcome. Only a row
     *  Host actually (re)mounts starts; an unchanged row keeps its running instance. */
    onFirstAttempt?(serverId: string, ready: Promise<unknown>): void
    /** This row's live connection status as it changes over its whole lifetime, not just the first
     *  attempt (design §3.2). Same "only a (re)mounted row starts" caveat as `onFirstAttempt`. */
    onStatus?(serverId: string, event: ConnectionStatusEvent): void
    /** When set, tool discovery can join this row's already-started catalog attempt. */
    startupCatalogWaitMs?: number
  }> = {},
): McpServerRowsResult {
  const rows: DynamicExtension[] = []
  const skipped: { serverId: string; reason: string }[] = []
  for (const entry of entries) {
    const { definition, revision } = entry
    const serverId = typeof definition?.serverId === 'string' ? definition.serverId : '(unknown)'
    if (!validateResourceControlData('McpServerDefinitionInput', definition).ok) {
      skipped.push({ serverId, reason: 'definition failed protocol schema re-validation' })
      continue
    }
    if (entry.desired !== 'enabled') {
      skipped.push({ serverId, reason: 'disabled' })
      continue
    }
    if (entry.trust !== 'trusted') {
      skipped.push({ serverId, reason: `trust is ${entry.trust}` })
      continue
    }
    const extensionId = mcpServerExtensionId(definition.serverId)
    const config = mcpServerConfigFromDefinition(
      definition,
      process.env.AGNES_MCP_REQUIRE_TOOL_REVIEW === '1',
    )
    const snapshotPath = process.env.AGNES_RESOURCE_SNAPSHOT
    const cfg = snapshotPath ? withLiveReview(config, snapshotPath) : config
    rows.push(
      Object.freeze({
        generation: { kind: 'mcp-server', data: entry as unknown as import('@agnes/protocol').JsonValue },
        spec: Object.freeze({
          id: extensionId,
          package: RELEASE_DEFAULTS.extensionOwner,
          packageVersion: '0.0.0',
          dir: '',
          trust: 'builtin' as const,
          enabled: true,
          revision: hash8(`${definition.serverId}\0${revision}`),
        }),
        manifest: Object.freeze({
          id: extensionId,
          version: '0.1.0',
          apiRange: '^5.0.0',
          entry: './index.mjs',
          // Each server can register only its own stable tool names. Shared resource tools
          // live on `agnes/mcp-resources`, which owns their separate grant.
          capabilities: Object.freeze({
            tools: Object.freeze({ prefix: mcpStablePrefix(serverId) }),
            resources: ['mcp' as const],
            artifacts: true as const,
          }),
        }),
        factory: (ctx: Parameters<typeof mcpCatalogHubFor>[0]) =>
          extensionFactoryOf(
            mcpServerExtension(cfg, {
              catalogHub: mcpCatalogHubFor({ signal: ctx.signal, adapters: ctx.adapters }),
              displayName: definition.displayName,
              connect: (_cfg: McpServerConfig, signal: AbortSignal) =>
                leaseMcpConnection(opener, `${serverId}\0${revision}`, definition, signal),
              ...(options.startupCatalogWaitMs === undefined
                ? {}
                : {
                    discovery: {
                      label: definition.displayName.replace(/\s+/gu, ' ').trim().slice(0, 120),
                      startupWaitMs: options.startupCatalogWaitMs,
                    },
                  }),
              ...(options.onFirstAttempt
                ? { onFirstAttempt: (ready) => options.onFirstAttempt?.(definition.serverId, ready) }
                : {}),
              ...(options.onStatus
                ? { onStatus: (event) => options.onStatus?.(definition.serverId, event) }
                : {}),
            }),
          ),
      }),
    )
  }
  return Object.freeze({ rows: Object.freeze(rows), skipped: Object.freeze(skipped) })
}
