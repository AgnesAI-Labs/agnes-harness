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
import { mcpRowObservers, type ObserveMcpRowMount } from './mcp-row-installations.js'

/** One snapshot entry -- structurally `@agnes/resource-control-runtime`'s `McpManagedInput`
 * (`worker-runtime.ts`'s `mcp: readonly McpManagedInput[]`), so the snapshot's own entries are
 * assignable here without this package taking on that (layer-6) dependency itself. */
export type McpServerSnapshotEntry = Readonly<{
  definition: McpServerDefinitionInput
  /** Daemon-assigned definition revision. Host uses it to replace only the edited server's row. */
  revision: string
  desired: DesiredState
  trust: TrustState
}>

type ObservationSource = Readonly<{ revision: string; observe: ObserveMcpRowMount }>
// Host recreates live MCP factories for retained code from the very same generation data object.
// Carry the local observer through that handoff without serializing it or matching a stale revision.
const observationSources = new WeakMap<McpServerSnapshotEntry, ObservationSource>()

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

function withLiveReview(
  config: ReturnType<typeof mcpServerConfigFromDefinition>,
  snapshotPath: string,
): McpServerConfig {
  const review = config.toolReview
  return {
    ...config,
    toolReview: {
      ...review,
      isCurrent(digest, readOnly) {
        const row = currentMcpServer(snapshotPath, config.id)
        if (!row) return false
        const decision = mcpServerConfigFromDefinition(row.definition).toolReview
        return (
          decision.source === review.source &&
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
 * Derives one Host-owned `ext:` row per MCP server. Equivalent definitions derive the same
 * Host row specifications. The factory values are fresh and run only when Host installs a row.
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
 * `entryRevision` -> mount identity (plugin-runtime's `buildMountIdentity`). In
 * `host-providers/src/runtime-target-publisher.ts`, `canReuseRowImporter` lets an identity change
 * through the live-tree transaction, so only that server's row is swapped. Changing `config`
 * under an unchanged identity triggers the `builtin:` config-equality check and a full rebuild.
 * The caller must `prepare()` these rows without a `config`. Both cases are covered in
 * `host/test/assemble/ext-rows-dynamic.test.ts`. The extension id stays stable per server
 * (`hash8(serverId)`), so an edit replaces the existing row.
 */
export function mcpServerRowsFromDefinitions(
  entries: readonly McpServerSnapshotEntry[],
  opener: McpServerOpener,
  options: Readonly<{
    /** Called when a row's extension starts, with its first connection attempt's outcome. Only a row
     *  Host actually (re)mounts starts; an unchanged row keeps its running instance. */
    onFirstAttempt?(serverId: string, ready: Promise<unknown>): void
    /** This row's live connection status as it changes over its whole lifetime. */
    onStatus?(serverId: string, event: ConnectionStatusEvent): void
    /** When set, tool discovery can join this row's already-started catalog attempt. */
    startupCatalogWaitMs?: number
    env?: Readonly<Record<string, string | undefined>>
  }> = {},
): McpServerRowsResult {
  const observe = mcpRowObservers.get(options)
  const rows: DynamicExtension[] = []
  const skipped: { serverId: string; reason: string }[] = []
  for (const entry of entries) {
    const { definition } = entry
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
    const observer = observe?.(entry)
    const generationEntry = observer
      ? Object.freeze({
          ...entry,
          revision: observer.epoch === undefined ? entry.revision : `${entry.revision}#${observer.epoch}`,
        })
      : entry
    const source = observer
      ? { revision: entry.revision, observe: observer.mount }
      : observationSources.get(entry)
    if (source) observationSources.set(generationEntry, source)
    const revision = generationEntry.revision
    const displayName = definition.displayName
    const bindingKind = definition.transport.kind === 'stdio' ? undefined : definition.secretBinding.kind
    const extensionId = mcpServerExtensionId(serverId)
    const config = mcpServerConfigFromDefinition(definition)
    const snapshotPath = (options.env ?? process.env).AGNES_RESOURCE_SNAPSHOT
    const cfg = snapshotPath ? withLiveReview(config, snapshotPath) : config
    rows.push(
      Object.freeze({
        generation: {
          kind: 'mcp-server',
          data: generationEntry as unknown as import('@agnes/protocol').JsonValue,
        },
        spec: Object.freeze({
          id: extensionId,
          package: RELEASE_DEFAULTS.extensionOwner,
          packageVersion: '0.0.0',
          dir: '',
          // The bundled adapter has Host trust. The remote definitions use per-tool review.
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
        factory:
          (ctx: Parameters<typeof mcpCatalogHubFor>[0]): ReturnType<typeof extensionFactoryOf> =>
          (api) => {
            // The Host's API signal belongs to this installation. The outer context's signal
            // belongs to the whole Host. Capture the owner before the supervisor reports connecting.
            const reporter = source?.observe(
              Object.freeze({
                serverId,
                revision: source.revision,
                displayName,
                bindingKind,
                signal: api.ctx.signal,
              }),
            )
            const firstAttempt = options.onFirstAttempt
              ? (ready: Promise<unknown>) => options.onFirstAttempt?.(serverId, ready)
              : undefined
            return extensionFactoryOf(
              mcpServerExtension(cfg, {
                catalogHub: mcpCatalogHubFor({ signal: ctx.signal, adapters: ctx.adapters }),
                displayName,
                connect: (_cfg: McpServerConfig, signal: AbortSignal) =>
                  leaseMcpConnection(opener, `${serverId}\0${revision}`, definition, signal),
                ...(options.startupCatalogWaitMs === undefined
                  ? {}
                  : {
                      discovery: {
                        label: displayName.replace(/\s+/gu, ' ').trim().slice(0, 120),
                        startupWaitMs: options.startupCatalogWaitMs,
                      },
                    }),
                ...(reporter || firstAttempt
                  ? {
                      onFirstAttempt(ready: Promise<unknown>) {
                        if (reporter) reporter.onFirstAttempt(ready, firstAttempt)
                        else firstAttempt?.(ready)
                      },
                    }
                  : {}),
                ...(reporter || options.onStatus
                  ? {
                      onStatus(event: ConnectionStatusEvent) {
                        reporter?.onStatus(event)
                        options.onStatus?.(serverId, event)
                      },
                    }
                  : {}),
              }),
            )(api)
          },
      }),
    )
  }
  return Object.freeze({ rows: Object.freeze(rows), skipped: Object.freeze(skipped) })
}
