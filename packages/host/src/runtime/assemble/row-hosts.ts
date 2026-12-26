import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { API_VERSION, type AvailableSessionModel, type SideModelEntry } from '@agnes/extension-api'
import { pinOptionalBundledRowGrants } from '@agnes/host-extensions/assemble/host-grants'
import { ExtensionOwners } from '@agnes/host-extensions/ext-host/extension-owners'
import { createExtensionOrder } from '@agnes/host-extensions/ext-host/extension-status-book'
import { createRowExtensionHost, pluginRowSource } from '@agnes/host-extensions/ext-host/row-extension-host'
import { createRowServiceHost } from '@agnes/host-extensions/ext-host/row-services'
import { BundledAppChannelHub } from '@agnes/host-extensions/profile/bundled-app-channels'
import { ownedStore } from '@agnes/host-extensions/profile/owned-store'
import type { modelRuntime } from '@agnes/host-providers/assemble/model-runtime'
import { RuntimePluginCatalogue } from '@agnes/host-providers/runtime-plugin-catalogue'
import {
  type HostCapabilityGrant,
  parseAgnesPluginEntries,
  readPluginCapabilities,
} from '@agnes/package-manager'
import type { RowOrigin } from '@agnes/plugin-runtime/host'
import { nativeDispatchCurrent } from '../sessions/native-action-dispatch.js'
import { createSessionWorkAuthority } from '../sessions/session-work-authority.js'
import { createSideCallAuthority } from '../sessions/side-call-authority.js'
import { channelState } from './channel-state.js'
import { companionModelHost } from './companion-models.js'
import type { AssemblyContext } from './context.js'
import type { PackageSet } from './packages.js'
import type { ProcessServices } from './process-services.js'
import { bindSessionWake } from './wake-binding.js'
import type { WorkspaceRuntimeFactory } from './workspace-runtime.js'

/**
 * The hosts for what third-party plugin rows register (`ctx.extension()`, row services) and the
 * catalogue of immutable plugin snapshots those rows come from. They exist before the first tree
 * so that tree can hand rows the services; they stay dormant until the kernel is up.
 */
export function createRowHosts(
  ctx: AssemblyContext,
  pkgs: PackageSet,
  workspaceRuntime: WorkspaceRuntimeFactory,
  proc: ProcessServices,
) {
  const { deps, say } = ctx
  const { activeRuntimeSources } = pkgs
  const bootCatalogue = deps.runtimePluginCatalogue ?? activeRuntimeSources
  let latestSources = bootCatalogue
  const channels = channelState(proc.adapters.storage.metadata, ctx.profile.name)
  channels.rememberSources(bootCatalogue)
  const pluginCatalogue = new RuntimePluginCatalogue(bootCatalogue)
  const companionModels = companionModelHost()
  let sideModels: () => readonly SideModelEntry[] = () => []
  const { subscribeSideModels, notifySideModels } = modelSubscriptions()
  const hostGrants = optionalRowGrants(ctx, pluginCatalogue)
  const nativeAction = nativeRow(ctx, hostGrants, pluginCatalogue)
  const extensionInfo = {
    agnesVersion: deps.agnesVersion ?? '0.0.0',
    apiVersion: API_VERSION,
    profileName: ctx.profile.name,
  }
  const extensionOrder = createExtensionOrder()
  // Which supplier holds an `ext:` row id: shared by builtin rows and plugin rows that replace them.
  const extensionOwners = new ExtensionOwners()
  // Registrations made by third-party plugin rows through ctx.extension(). It exists before the
  // first tree so that tree can hand rows the service; it stays dormant until the kernel is up.
  const requestSkillInstall = deps.skillInstall
  const rowExtensions = createRowExtensionHost({
    hostGrants,
    nativeReview: (origin) => nativeAction(origin)?.review,
    sessionWorkAuthority: (origin, integrity) =>
      createSessionWorkAuthority({
        activations: proc.profileActivations,
        owner: pluginRowSource(origin.rowId),
        packageId: origin.packageId,
        integrity,
        mountIdentity: origin.mountIdentity ?? '',
        profileDir: deps.profileDir,
        profile: ctx.profile.name,
        agnesVersion: deps.agnesVersion ?? '0.0.0',
      }),
    sideCallAuthority: (origin, integrity) =>
      createSideCallAuthority({
        activations: proc.profileActivations,
        packageId: origin.packageId,
        integrity,
        profileDir: deps.profileDir,
        profile: ctx.profile.name,
        agnesVersion: deps.agnesVersion ?? '0.0.0',
      }),
    sideModels: () => sideModels(),
    subscribeSideModels,
    projectionNames: (origin) => rowServices.projectionNames(origin),
    store: ({ owner, integrity, revision, alive }) =>
      ownedStore(
        proc.adapters.storage.metadata.namespace(owner, `profile:${ctx.profile.name}`),
        () => {
          alive()
          proc.profileActivations.require(owner, integrity, undefined, revision)
        },
        true,
      ),
    bindWake: async ({ session, ...producer }) =>
      bindSessionWake(ctx, proc, { ...producer, session, operationId: session.toolUseId }),
    ...(deps.mcpManage ? { mcpManage: deps.mcpManage } : {}),
    ...(deps.pluginManage ? { pluginManage: deps.pluginManage } : {}),
    ...(requestSkillInstall
      ? {
          skillInstall: async (invocation, signal) => {
            const session = ctx.live.kernel.get().get(invocation.sessionKey)
            if (!session) throw new Error('Skill installation session unavailable')
            const digest = deps.workspacePolicyDigestFor?.(invocation.sessionKey)
            const plan = [...workspaceRuntime.workspacePlans.values()].find(
              (plan) => plan.policy.digest === digest,
            )
            if (!plan) throw new Error('Skill installation workspace policy unavailable')
            return requestSkillInstall(
              {
                ...invocation,
                pathPolicy: { policy: plan.policy, caseSensitive: plan.semantics.caseSensitive },
                deniedPaths: plan.policy.rules
                  .filter((rule) => rule.effect === 'deny')
                  .map((rule) => rule.path),
              },
              signal,
            )
          },
        }
      : {}),
    info: extensionInfo,
    pluginStateRoot: join(deps.dataDir, 'plugin-state'),
    log: deps.log,
    audit: say,
    order: extensionOrder,
    owners: extensionOwners,
    describePackage: (packageId, snapshotId, exportName, rowId) =>
      describePluginRow(pluginCatalogue, packageId, snapshotId, exportName, rowId),
  })
  const describeServices = (packageId: string, snapshotId: string, exportName?: string) => {
    const description = pluginCatalogue.describe(packageId, snapshotId)
    const source = pluginCatalogue.get(packageId, snapshotId)
    const declaredCapabilities = source
      ? readPluginCapabilities(source.snapshot.directory, exportName)
      : undefined
    return description && { ...description, ...(declaredCapabilities ? { declaredCapabilities } : {}) }
  }
  const scope = backendScope(ctx)
  const rowServices = createRowServiceHost(describeServices, {
    ...(deps.channelInteractions ? { channelInteractions: deps.channelInteractions } : {}),
    ...(deps.channelRuntime ? { channelRuntime: deps.channelRuntime } : {}),
    channelStateDirectory: join(deps.dataDir, 'channels'),
    channelScope: scope,
    resolveSecret: proc.secrets,
    channelLog: deps.log,
    channelDirectory: proc.channelDirectory,
    ...channelAuthBackend(proc),
    channelRemember: channels.remember,
    channelTargets: proc.channelTargets,
    channelCurrent: (owner, integrity, revision) =>
      proc.profileActivations.require(owner, integrity, undefined, revision),
    managed: proc.profileManaged,
    streams: proc.profileStreams,
    hostGrants,
    nativeLifecycle: (origin) => nativeAction(origin)?.lifecycle,
    companion: {
      stateRoot: join(deps.dataDir, 'companions'),
      profile: ctx.profile.name,
      models: companionModels.grant,
    },
    ...bundledAppBackend(ctx, scope),
    namespace: (owner, name) =>
      proc.adapters.storage.metadata.namespace(owner, `profile:${ctx.profile.name}:${name}`),
    describe: describeServices,
  })
  // Like a loader importing by name at update time: each target sees what is installed now.
  const refreshPluginCatalogue = async () => {
    if (!deps.runtimePluginSources) return
    const latest = await deps.runtimePluginSources()
    latestSources = latest
    const sources = new Map(
      bootCatalogue.map((source) => [`${source.snapshot.packageId}\0${source.snapshot.snapshotId}`, source]),
    )
    // The refreshed record wins: it carries the current trust decision for that snapshot.
    for (const source of latest) {
      sources.set(`${source.snapshot.packageId}\0${source.snapshot.snapshotId}`, source)
    }
    const refreshed = [...sources.values()]
    channels.rememberSources(refreshed)
    pluginCatalogue.replace(refreshed)
  }
  return {
    sideModels: () => sideModels(),
    subscribeSideModels,
    setSideModels(
      read: () => readonly SideModelEntry[],
      models: ReturnType<typeof modelRuntime>,
      catalog: () => readonly AvailableSessionModel[],
    ) {
      companionModels.publish(models, catalog, ctx.profile.provider.routes)
      sideModels = read
      notifySideModels()
    },
    bootCatalogue,
    currentSources: () => latestSources,
    pluginCatalogue,
    extensionInfo,
    extensionOrder,
    extensionOwners,
    rowExtensions,
    rowServices,
    refreshPluginCatalogue,
  }
}

/** What Host inventory knows about an installed row: its description, capabilities and in-process opt-ins. */
function describePluginRow(
  pluginCatalogue: RuntimePluginCatalogue,
  packageId: string,
  snapshotId: string,
  exportName?: string,
  rowId?: string,
) {
  const description = pluginCatalogue.describe(packageId, snapshotId)
  const source = pluginCatalogue.get(packageId, snapshotId)
  const declaredCapabilities = source
    ? readPluginCapabilities(source.snapshot.directory, exportName)
    : undefined
  const row = source
    ? parseAgnesPluginEntries(
        packageId,
        JSON.parse(readFileSync(join(source.snapshot.directory, 'package.json'), 'utf8')).agnes?.plugins,
      ).find((entry) => entry.id === rowId && entry.export === exportName)
    : undefined
  return (
    description && {
      ...description,
      ...(row?.inject?.includes('sessionWork') &&
      row.runtime === 'in-process' &&
      declaredCapabilities?.sessionWork === true
        ? { sessionWorkDeclared: true }
        : {}),
      ...(row?.inject?.includes('sideCall') && row.runtime === 'in-process'
        ? { sideCallDeclared: true }
        : {}),
      ...(declaredCapabilities === undefined ? {} : { declaredCapabilities }),
    }
  )
}

/**
 * Optional host grants for installed rows. The package list this container was built with misses
 * a package that an in-place publication enabled or updated later, so a generation host supplies
 * the verified entry of the generation that selected the row's snapshot, as a fresh container has.
 *
 * A release grant names its package. Any other installed row may call the owner's models once it
 * both injects `sideCall` and declares `model`, which the owner accepted by trusting the package.
 * Its hooks may then ask for the time a model needs: the default of about a second ends most calls.
 */
function optionalRowGrants(ctx: AssemblyContext, catalogue: RuntimePluginCatalogue) {
  const { generationPackage } = ctx.deps
  const released = pinOptionalBundledRowGrants(
    generationPackage
      ? (origin) => generationPackage(origin.packageId, origin.snapshotId)
      : ctx.profile.packages,
    (packageId, snapshotId) => catalogue.get(packageId, snapshotId),
  )
  return (origin: Readonly<RowOrigin>): HostCapabilityGrant => {
    const grant = released(origin)
    if (grant.sideCall || origin.trustTier !== 'third-party') return grant
    const { packageId, snapshotId, exportName, rowId } = origin
    const source = catalogue.get(packageId, snapshotId)
    if (!source?.trusted || source.enabled === false) return grant
    const row = describePluginRow(catalogue, packageId, snapshotId, exportName, rowId)
    return row?.sideCallDeclared && row.declaredCapabilities?.model === true
      ? Object.freeze({ ...grant, sideCall: true, sideCallByTrust: true, hookTimeoutMs: 15_000 })
      : grant
  }
}

/** Where row backends keep their state; channel rows and the bundled app's grant share it. */
function backendScope(ctx: AssemblyContext) {
  const { deps } = ctx
  return {
    home: dirname(dirname(deps.profileDir)),
    profile: ctx.profile.name,
    dataDir: deps.dataDir,
    workspace: deps.workspaceRoot,
  }
}

/** The bundled app's grant inputs, present only when the daemon wired an owner client. */
function bundledAppBackend(ctx: AssemblyContext, scope: ReturnType<typeof backendScope>) {
  const client = ctx.deps.bundledAppClient
  if (!client) return {}
  // One hub per assembly: its channel rows attach here and the bundled app's grant reads it.
  const channels = new BundledAppChannelHub()
  return { bundledApp: { stateRoot: join(ctx.deps.dataDir, 'bundled-apps'), scope, client, channels } }
}

/** Channel auth provider registry and unload cleanup bound to the profile's Host-held auth manager. */
function channelAuthBackend(proc: ProcessServices) {
  return {
    channelAuthProviders: proc.channelAuthProviders,
    onChannelUnloaded: (extension: string) => {
      void proc.channelAuth.cancelExtension(extension)
    },
  }
}

export type RowHosts = ReturnType<typeof createRowHosts>

function modelSubscriptions() {
  const modelListeners = new Set<() => void>()
  const subscribeSideModels = (listener: () => void) => {
    modelListeners.add(listener)
    return () => {
      modelListeners.delete(listener)
    }
  }
  let pendingModels = false
  const notifySideModels = () => {
    if (pendingModels) return
    pendingModels = true
    queueMicrotask(() => {
      pendingModels = false
      for (const listener of modelListeners) listener()
    })
  }
  return { subscribeSideModels, notifySideModels }
}

function nativeRow(
  ctx: AssemblyContext,
  grants: ReturnType<typeof optionalRowGrants>,
  catalogue: RuntimePluginCatalogue,
) {
  return (origin: import('@agnes/plugin-runtime/host').RowOrigin) => {
    if (!ctx.deps.nativeAction || !origin.mountIdentity || !origin.rowRevision) return
    const integrity = catalogue.get(origin.packageId, origin.snapshotId)?.snapshot.integrity
    const current = () =>
      nativeDispatchCurrent() &&
      !ctx.profile.computerUse.enabled &&
      !ctx.profile.explicitComputerUsePolicy &&
      catalogue.get(origin.packageId, origin.snapshotId)?.snapshot.integrity === integrity &&
      grants(origin).nativeAction === true
    if (integrity && current()) return ctx.deps.nativeAction(origin, { integrity, current })
  }
}
