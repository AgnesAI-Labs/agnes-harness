import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Kernel, SeamImplementations } from '@agnes/core'
import type { ChannelRuntime, Logger, PersistenceMetadataPort } from '@agnes/extension-api'
import { pluginRowSource } from '@agnes/host-extensions/ext-host/row-extension-host'
import type { createChannelPairingApprovals } from '@agnes/host-extensions/profile/channel-pairing'
import { pluginSnapshotIdentity } from '@agnes/host-providers/runtime-plugin-catalogue'
import {
  capabilityHash,
  lockPath,
  parseAgnesPluginEntries,
  parseAgnesPluginProvides,
  type RuntimePluginSnapshot,
  readLock,
  summarizePackageIncludes,
} from '@agnes/package-manager'
import { grantKey } from '@agnes/plugin-runtime/host'
import {
  type AppServerMethods,
  type InstalledChannelSummary,
  type JsonValue,
  type PackageLock,
  rpcError,
} from '@agnes/protocol'
import type { AssemblyContext } from './context.js'
import type { ProcessServices } from './process-services.js'
import type { RowHosts } from './row-hosts.js'
import { createSessionChannels } from './session-channels.js'

/**
 * Scrubs persisted channel bindings for `sessionId` across all indexed channel packages in `profile`.
 * Preserves credential fingerprints (`bindings:cred:*`), checkpoints, targets, and other sessions' bindings.
 */
export function detachPersistedSessionChannels(
  metadata: PersistenceMetadataPort,
  profile: string,
  sessionId: string,
  options?: Readonly<{ excludeOwners?: ReadonlySet<string> }>,
): number {
  const index = metadata.namespace('host:channels', `profile:${profile}`)
  const seenOwners = new Set<string>()
  let removed = 0
  for (const { value } of index.entries()) {
    if (!Array.isArray(value)) continue
    for (const owner of value) {
      if (typeof owner !== 'string' || seenOwners.has(owner) || options?.excludeOwners?.has(owner)) continue
      seenOwners.add(owner)
      const store = metadata.namespace(owner, `profile:${profile}:managed:channel`)
      store.transaction(() => {
        for (const { key, value: entry } of store.entries()) {
          if (
            !key.startsWith('bindings:') ||
            key.startsWith('bindings:cred:') ||
            !entry ||
            typeof entry !== 'object' ||
            Array.isArray(entry)
          )
            continue
          const state = entry as { version?: unknown; bindings?: unknown }
          if (!Array.isArray(state.bindings)) continue
          const kept = state.bindings.filter(
            (binding) =>
              !(
                binding &&
                typeof binding === 'object' &&
                !Array.isArray(binding) &&
                (binding as { sessionId?: unknown }).sessionId === sessionId
              ),
          )
          if (kept.length === state.bindings.length) continue
          removed += state.bindings.length - kept.length
          const nextVersion =
            typeof state.version === 'number' && Number.isSafeInteger(state.version) ? state.version + 1 : 1
          store.set(key, {
            ...(state as Record<string, JsonValue>),
            version: nextVersion,
            bindings: kept as JsonValue[],
          })
        }
      })
    }
  }
  return removed
}

type ChannelStatusInstance = {
  id?: unknown
  version?: unknown
  bindings?: Array<{ sessionId?: unknown; targetId?: unknown; workspace?: unknown }>
}

function isVersionConflict(error: unknown): boolean {
  const code = (error as { data?: { code?: unknown } } | null)?.data?.code
  if (code === 'SEMANTIC_REJECTED' || code === 'VERSION_CONFLICT') return true
  return /changed; refresh|version|SEMANTIC_REJECTED/i.test(
    error instanceof Error ? error.message : String(error),
  )
}

async function refreshInstanceVersion(
  runtime: ChannelRuntime,
  instanceId: string,
  sessionId: string,
  targetId: string,
  workspace: string,
): Promise<{ version: number; present: boolean } | undefined> {
  const fromStatus = (runtime.status() as { instances?: ChannelStatusInstance[] })?.instances?.find(
    (row) => row?.id === instanceId,
  )
  if (fromStatus && typeof fromStatus.version === 'number' && Array.isArray(fromStatus.bindings)) {
    return {
      version: fromStatus.version,
      present: fromStatus.bindings.some((b) => b?.sessionId === sessionId && b?.targetId === targetId),
    }
  }
  if (typeof runtime.session !== 'function') return undefined
  try {
    const view = (await runtime.session({ id: sessionId, workspace })) as {
      instances?: ChannelStatusInstance[]
    }
    const fromSession = view?.instances?.find((row) => row?.id === instanceId)
    if (!fromSession || typeof fromSession.version !== 'number' || !Array.isArray(fromSession.bindings))
      return undefined
    return {
      version: fromSession.version,
      present: fromSession.bindings.some(
        (b) => b?.targetId === targetId && (b.sessionId === undefined || b.sessionId === sessionId),
      ),
    }
  } catch {
    return undefined
  }
}

export async function unbindLiveChannelTarget(
  runtime: ChannelRuntime,
  instanceId: string,
  targetId: string,
  initialVersion: number,
  session: { id: string; workspace: string },
): Promise<number> {
  let expectedVersion = initialVersion
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const next = await runtime.binding!('unbind', { instanceId, targetId, expectedVersion }, session)
      const nextVersion = (next as { version?: unknown } | null)?.version
      return typeof nextVersion === 'number' ? nextVersion : expectedVersion
    } catch (error) {
      if (attempt >= 3 || !isVersionConflict(error)) throw error
      const fresh = await refreshInstanceVersion(runtime, instanceId, session.id, targetId, session.workspace)
      if (!fresh) throw error
      if (!fresh.present) return fresh.version
      expectedVersion = fresh.version
    }
  }
  return expectedVersion
}

export async function detachLiveChannelResource(
  extension: string,
  active: { get(): Promise<ChannelRuntime> },
  sessionId: string,
  fallbackWorkspace: string,
  log: Logger,
  recordError: (error: unknown) => void,
): Promise<void> {
  try {
    const runtime = await active.get()
    if (!runtime.binding) return
    const status = runtime.status() as { instances?: ChannelStatusInstance[] }
    for (const instance of status?.instances ?? []) {
      if (
        typeof instance?.id !== 'string' ||
        typeof instance.version !== 'number' ||
        !Array.isArray(instance.bindings)
      )
        continue
      const matching = instance.bindings.filter(
        (binding) => binding?.sessionId === sessionId && typeof binding.targetId === 'string',
      )
      let expectedVersion = instance.version
      for (const binding of matching) {
        try {
          expectedVersion = await unbindLiveChannelTarget(
            runtime,
            instance.id,
            String(binding.targetId),
            expectedVersion,
            {
              id: sessionId,
              workspace: typeof binding.workspace === 'string' ? binding.workspace : fallbackWorkspace,
            },
          )
        } catch (error) {
          recordError(error)
          log.warn('Failed to detach channel binding on session archive', {
            sessionId,
            extension,
            instanceId: instance.id,
            error: String(error),
          })
        }
      }
    }
  } catch (error) {
    recordError(error)
    log.warn('Failed to inspect channel bindings on session archive', {
      sessionId,
      extension,
      error: String(error),
    })
  }
}

/** Host-owned index: package removal must not erase credentials or unrelated plugin stores. */
export function channelState(metadata: PersistenceMetadataPort, profile: string) {
  const index = metadata.namespace('host:channels', `profile:${profile}`)
  const remember = (packageId: string, owner: string) => {
    const owners = (index.get(packageId) ?? []) as string[]
    if (!owners.includes(owner)) index.set(packageId, [...owners, owner])
  }
  return {
    remember,
    rememberSources(sources: readonly Readonly<RuntimePluginSnapshot>[]) {
      for (const { snapshot, trusted } of sources) {
        if (!trusted) continue
        let manifest: { agnes?: { plugins?: unknown } }
        try {
          manifest = JSON.parse(readFileSync(join(snapshot.directory, 'package.json'), 'utf8'))
        } catch (error) {
          // A retired catalogue entry can outlive its collected snapshot directory.
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
        for (const row of parseAgnesPluginEntries(snapshot.packageId, manifest.agnes?.plugins))
          if (row.capabilities?.managedServices?.some((service) => service.id === 'channel'))
            remember(snapshot.packageId, pluginRowSource(row.id))
      }
    },
    clear(packageId: string) {
      const owners = (index.get(packageId) ?? []) as string[]
      for (const owner of owners) {
        const store = metadata.namespace(owner, `profile:${profile}:managed:channel`)
        store.transaction(() => {
          for (const { key } of store.entries())
            if (
              key === 'managed-config:channel' ||
              key.startsWith('bindings:') ||
              key.startsWith('checkpoint:')
            )
              store.delete(key)
        })
      }
      index.delete(packageId)
    },
  }
}

type PairingParams = AppServerMethods['_agnes/v1/channels.pairing']['params']

type ChannelRowRef = Readonly<{ plugin: string; disabled?: boolean }>

export type ChannelCatalogContext = Readonly<{
  profileDir: string
  agnesVersion: string
  currentSources: () => readonly Readonly<RuntimePluginSnapshot>[]
  currentRows: () => readonly ChannelRowRef[]
  profilePackages: () => readonly Readonly<{ id: string; enabled: boolean }>[]
}>

function safeDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 160 ? trimmed : undefined
}

function inspectChannelManifest(
  packageId: string,
  directory: string,
  log: Logger,
): { isChannel: boolean; displayName?: string } | undefined {
  let raw: {
    agnes?: { provides?: unknown; plugins?: unknown; metadata?: { displayName?: unknown } }
  }
  try {
    raw = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    log.warn('Channel manifest omitted from installed channel catalog', { packageId, error: String(error) })
    return undefined
  }
  try {
    const provides = parseAgnesPluginProvides(raw.agnes?.provides)
    const plugins = parseAgnesPluginEntries(packageId, raw.agnes?.plugins)
    const includes = summarizePackageIncludes({ provides, plugins })
    const isChannel = includes?.provides.includes('channel') === true
    const rowName = plugins.find(
      (row) =>
        row.metadata?.displayName &&
        row.capabilities?.managedServices?.some((s) => s.id === 'channel' && s.scope === 'profile'),
    )?.metadata?.displayName
    const displayName = safeDisplayName(raw.agnes?.metadata?.displayName) ?? safeDisplayName(rowName)
    return { isChannel, ...(displayName ? { displayName } : {}) }
  } catch (error) {
    log.warn('Invalid package manifest omitted from installed channel catalog', {
      packageId,
      error: String(error),
    })
    return undefined
  }
}

function isLockEntryTrusted(entry: PackageLock): boolean {
  return (
    entry.trust === 'builtin' ||
    (entry.state.trusted !== null &&
      entry.trustDecision?.integrity === entry.integrity &&
      entry.trustDecision.capabilityHash === capabilityHash(entry))
  )
}

function isLockEntryChannel(entry: PackageLock): boolean {
  return (
    entry.declaredProvides?.includes('channel') === true ||
    entry.declaredCapabilities?.managedServices?.some(
      (service) => service.id === 'channel' && service.scope === 'profile',
    ) === true
  )
}

function classifyChannelState(
  packageId: string,
  trusted: boolean,
  enabled: boolean,
  activeInDirectory: boolean,
  profileManaged: ProcessServices['profileManaged'],
): InstalledChannelSummary['state'] {
  if (!trusted) return 'untrusted'
  if (!enabled) return 'disabled'
  const statuses = profileManaged.statuses(packageId).filter((row) => row.id === 'channel')
  if (statuses.some((row) => row.state === 'failed')) return 'failed'
  if (activeInDirectory || statuses.some((row) => row.state === 'ready')) return 'active'
  return 'failed'
}

function collectInstalledChannels(
  proc: ProcessServices,
  profile: string,
  catalogCtx: ChannelCatalogContext,
  providers: readonly JsonValue[],
  log: Logger,
): InstalledChannelSummary[] {
  const activeByPackage = new Map<string, string | undefined>()
  for (const item of providers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as { packageId?: unknown; manifest?: { displayName?: unknown } }
    if (typeof row.packageId === 'string' && row.packageId.length > 0)
      activeByPackage.set(row.packageId, safeDisplayName(row.manifest?.displayName))
  }
  const sourceByPackage = new Map<string, Readonly<RuntimePluginSnapshot>>()
  for (const source of catalogCtx.currentSources()) sourceByPackage.set(source.snapshot.packageId, source)
  const byPackage = new Map<string, InstalledChannelSummary>()
  const lockFile = lockPath(catalogCtx.profileDir)
  let lockLoaded = false
  if (existsSync(lockFile)) {
    try {
      const lock = readLock(catalogCtx.profileDir, { profile, agnesVersion: catalogCtx.agnesVersion })
      lockLoaded = true
      for (const [packageId, entry] of Object.entries(lock.packages)) {
        let isChannel = isLockEntryChannel(entry)
        let manifestInfo: { isChannel: boolean; displayName?: string } | undefined
        const source = sourceByPackage.get(packageId)
        if (source && (!isChannel || !entry.metadata?.displayName)) {
          manifestInfo = inspectChannelManifest(packageId, source.snapshot.directory, log)
          if (manifestInfo?.isChannel) isChannel = true
        }
        if (activeByPackage.has(packageId)) isChannel = true
        if (!isChannel) continue
        const displayName =
          safeDisplayName(entry.metadata?.displayName) ??
          manifestInfo?.displayName ??
          activeByPackage.get(packageId)
        const state = classifyChannelState(
          packageId,
          isLockEntryTrusted(entry),
          entry.state.enabled,
          activeByPackage.has(packageId),
          proc.profileManaged,
        )
        byPackage.set(packageId, { packageId, state, ...(displayName ? { displayName } : {}) })
      }
    } catch (error) {
      log.warn('Channel catalog could not read profile lockfile', { error: String(error) })
    }
  }
  if (!lockLoaded) {
    const targetRows = catalogCtx.currentRows()
    const profilePackages = catalogCtx.profilePackages()
    for (const [packageId, source] of sourceByPackage) {
      const manifestInfo = inspectChannelManifest(packageId, source.snapshot.directory, log)
      const active = activeByPackage.has(packageId)
      if (!active && !manifestInfo?.isChannel) continue
      const rows = targetRows.filter((row) => pluginSnapshotIdentity(row.plugin)?.packageId === packageId)
      const enabled =
        rows.length > 0
          ? rows.some((row) => !row.disabled)
          : source.enabled !== undefined
            ? source.enabled
            : (profilePackages.find((pkg) => pkg.id === packageId)?.enabled ?? active)
      const displayName =
        safeDisplayName(source.snapshot.metadata?.displayName) ??
        manifestInfo?.displayName ??
        activeByPackage.get(packageId)
      const state = classifyChannelState(packageId, source.trusted, enabled, active, proc.profileManaged)
      byPackage.set(packageId, { packageId, state, ...(displayName ? { displayName } : {}) })
    }
  }
  for (const [packageId, displayName] of activeByPackage) {
    if (byPackage.has(packageId)) continue
    const state = classifyChannelState(packageId, true, true, true, proc.profileManaged)
    byPackage.set(packageId, { packageId, state, ...(displayName ? { displayName } : {}) })
  }
  return [...byPackage.values()].sort((a, b) => a.packageId.localeCompare(b.packageId))
}

type ChannelTreeContext = Readonly<{
  seams: SeamImplementations
  rowHosts: Pick<RowHosts, 'currentSources'>
  runtimeTarget: {
    publisher: {
      current(): { value: { current?: { target: { tree: { rows: readonly ChannelRowRef[] } } } } }
    }
  }
}>

export function channelControls(
  ctx: AssemblyContext,
  proc: ProcessServices,
  pairing: Pick<ReturnType<typeof createChannelPairingApprovals>, 'mint'>,
  kernel: Kernel,
  tree: ChannelTreeContext,
) {
  const profile = ctx.profile.name
  const log = ctx.deps.log
  const catalogCtx: ChannelCatalogContext = {
    profileDir: ctx.deps.profileDir,
    agnesVersion: ctx.deps.agnesVersion ?? '0.0.0',
    currentSources: tree.rowHosts.currentSources,
    currentRows: () => tree.runtimeTarget.publisher.current().value.current?.target.tree.rows ?? [],
    profilePackages: () => ctx.profile.packages,
  }
  return {
    ...createSessionChannels({ proc, kernel, seams: tree.seams, log, profile }),
    channelAuth: proc.channelAuth,
    channelCatalog: () => {
      const providers = [...proc.channelDirectory].flatMap(([extension, read]) => {
        try {
          return [read()]
        } catch (error) {
          log.warn('Channel provider omitted from the catalog', { extension, error: String(error) })
          return []
        }
      })
      return {
        providers,
        installedChannels: collectInstalledChannels(proc, profile, catalogCtx, providers, log),
      }
    },
    clearChannelState: (packageId: string) => {
      if (proc.profileManaged.statuses(packageId).some((row) => row.state !== 'stopped'))
        throw new Error('Channel package is not stopped')
      channelState(proc.adapters.storage.metadata, profile).clear(packageId)
      proc.channelTargets.releasePackage(packageId)
    },
    channelPairing: async (params: PairingParams): Promise<JsonValue> => {
      if (params.action === 'targets') return { targets: proc.channelTargets.targets() }
      if (params.action === 'revoke') {
        proc.channelTargets.revoke(params.pairingId)
        return {}
      }
      // The channel row comes from the live catalogue, never from the request.
      const provider = [...proc.channelDirectory.values()]
        .flatMap((read) => {
          try {
            return [read() as { extension?: unknown; packageId?: unknown }]
          } catch {
            return []
          }
        })
        .find((row) => row.extension === params.extension && typeof row.packageId === 'string')
      if (!provider) throw rpcError('CAPABILITY_DENIED')
      const instance = {
        channel: grantKey(String(provider.packageId), params.extension),
        instanceId: params.instanceId,
      }
      const target = { owner: params.target.owner, service: params.target.service }
      return (await pairing.mint({ instance, target }, params.operationId)) as unknown as JsonValue
    },
    channelReceipts: (params: Record<string, unknown>): JsonValue =>
      proc.channelTargets.receipts.command(params),
  }
}
