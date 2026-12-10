import { dirname } from 'node:path'
import { CoreError } from '@agnes/core'
import { HostError } from '@agnes/host-common/errors'
import { resolvePreset } from '@agnes/host-common/presets/resolve'
import {
  loopPatch,
  type ResolvedComposition,
  resolveComposition,
} from '@agnes/host-common/profile/composition'
import { modelProfileDeployment } from '@agnes/host-common/profile/model-compatibility'
import type { ResolvedProfile } from '@agnes/host-common/profile/types'
import { createConfigurationService } from '@agnes/host-infrastructure/configuration'
import { readAdminLoopDefault } from '@agnes/host-providers/assemble/loop-selection'
import {
  type CompositionBinding,
  CompositionSessionStore,
  createLiveCompositionWriter,
} from '@agnes/host-providers/profile/composition-state'
import { pluginSnapshotIdentity } from '@agnes/host-providers/runtime-plugin-catalogue'
import { buildCompleteRuntimeTarget } from '@agnes/host-providers/runtime-target-builder'
import {
  RuntimeGenerationSnapshotStore,
  sameGenerationSourceIdentity,
  withPackageVerification,
} from '@agnes/package-manager'
import type { PluginRow, RuntimeConvergenceRow, RuntimeTarget } from '@agnes/plugin-runtime/host'
import { createRuntimeGenerationHost, type PluginGenerationStatus } from '../generation/host.js'
import { generationPackages, selectGenerationSources } from '../generation/packages.js'
import { projectGenerationStatus } from '../generation/runtime-descriptor.js'
import { translateSessionFailure } from '../generation/seam-pins.js'
import { liveResourceRow, pluginWorkspaceLayers, targetRows } from '../generation/target-code.js'
import { assertGenerationTrust } from '../generation/trust.js'
import { combinedSecurityStatus } from '../lifecycle/admin-security-status.js'
import type { Host, HostOptions } from '../lifecycle/host.js'
import {
  assertHostPublication,
  createHostFacade,
  HostDependencyMissing,
  type HostPublicationReport,
} from '../lifecycle/host-facade.js'
import { createHostCallQueue, createIdleCollection, generationIdleMs } from '../lifecycle/host-idle.js'
import {
  createKernelFacade,
  createSessionMapFacade,
  type HostFacadeOverrides,
} from '../lifecycle/host-routing.js'
import { sessionHostRoutes } from '../lifecycle/session-host-routes.js'
import { sessionKey } from '../sessions/session.js'
import {
  activeAgentPackages,
  assertAgentRequest,
  createAgentResolver,
  sessionAdmission,
  verifyAgentPin,
} from './agent-plan.js'
import { createCompositionLiveStatus } from './composition-live-status.js'
import { compositionPresets } from './composition-presets.js'
import {
  type CompositionContainer as Container,
  effectiveCompositionTarget,
  profileForComposition,
  projectCompositionRows,
  retainedBundlePackage,
} from './composition-selection.js'
import { mergeCompositionStatuses } from './composition-status.js'
import { modelCatalogPublisher } from './model-catalog-publication.js'
import { createResolutionSources } from './resolution-sources.js'
import { lazyRoleChildren } from './role-children.js'
import { admitSessionBundlePresets } from './session-bundle-presets.js'
import { resolveSessionCapabilities } from './session-capabilities.js'

type Factory = (profile: ResolvedProfile, options: HostOptions) => Promise<Host>

/** Composition selects a container; runtime generation management continues to own generations, leases and durable pins. */
export async function createCompositionHost(
  profile: ResolvedProfile,
  hostOptions: HostOptions,
  factory: Factory,
): Promise<Host> {
  const resolution = createResolutionSources(hostOptions.runtimePluginSources)
  const options: HostOptions = resolution.read
    ? { ...hostOptions, runtimePluginSources: resolution.read }
    : hostOptions
  const legacyPublication =
    !profile.composition && !profile.bundlePresets && !Object.keys(profile.bundleCatalog ?? {}).length
  const store = new CompositionSessionStore(options.profileDir)
  const configuration = createConfigurationService({
    home: options.homeDir ?? dirname(dirname(options.profileDir)),
    profile: profile.name,
    profileDir: options.profileDir,
  })
  const generations = new RuntimeGenerationSnapshotStore(options.profileDir)
  store.sweepOrphans((digest) => generations.pinFileState(digest))
  const containers = new Map<string, Container>()
  const builtinRows = new WeakMap<Host, readonly PluginRow[]>()
  const opening = new Map<string, Promise<Container>>()
  const openingFailures = new Map<string, string>()
  const idleSince = new Map<Container, number>()
  const idleMs = generationIdleMs(profile.limits)
  const sessionOwners = new Map<string, Container>()
  let trustedPackages = new Set(
    (options.runtimePluginSnapshots ?? options.runtimePluginCatalogue ?? [])
      .filter((source) => source.trusted)
      .map((source) => source.snapshot.packageId),
  )
  const refreshTrust = async () => {
    const sources =
      (await options.runtimePluginSources?.()) ??
      options.runtimePluginSnapshots ??
      options.runtimePluginCatalogue ??
      []
    trustedPackages = new Set(
      sources.filter((source) => source.trusted).map((source) => source.snapshot.packageId),
    )
    return sources
  }
  const prepared = new Map<string, Parameters<Host['extensionRows']['prepare']>[0]>()
  let currentSkills = options.skillResources
  let modelProfile = profile
  let lastPublication: HostPublicationReport | undefined
  const presets = await compositionPresets(profile, options)
  let closed = false
  let closing: Promise<void> | undefined
  const calls = createHostCallQueue(() => closed)
  let bootTarget: Host['runtimeTargetSnapshot']
  let latestTarget: RuntimeTarget | undefined
  let latestRows: Parameters<Host['extensionRows']['apply']>[0] | undefined
  const writer = await createLiveCompositionWriter(options.profileDir)
  const liveStatus = createCompositionLiveStatus({
    containers: () => containers.values(),
    tree: (container: Container) => container.tree,
    writer,
    bundles: profile.bundleCatalog,
    log: options.log,
    sessionSeen: (container) => idleSince.delete(container),
    onSessionGone: () => collection.idleNow(),
  })
  const projectRows = <T extends RuntimeTarget['tree']['rows'][number]>(
    rows: readonly T[],
    tree: ResolvedComposition,
    host?: Host,
  ): T[] =>
    projectCompositionRows(
      rows,
      tree,
      host,
      host ? (builtinRows.get(host) ?? []) : [],
      [...containers.values()].flatMap((container) => builtinRows.get(container.host) ?? []),
    )
  const draining = (rows: readonly PluginRow[], tree: ResolvedComposition, host?: Host) => {
    const source = retainedBundlePackage(tree, trustedPackages, host)
    // Only a removed package-provided selected loop makes this composition dormant.
    // Bundles containing solely live resources need no retained code container.
    return (
      !!source &&
      !rows.some((row) => !row.disabled && pluginSnapshotIdentity(row.plugin)?.packageId === source)
    )
  }
  const project = (target: RuntimeTarget, tree: ResolvedComposition, host?: Host): RuntimeTarget => {
    const previous = host?.runtimeTargetSnapshot?.()
    // A disabled bundle has no new-session container. Retained sessions still need its exact
    // loop/provider code; publish only live resources until the bundle becomes eligible again.
    if (previous && draining(target.tree.rows, tree, host))
      return buildCompleteRuntimeTarget({
        rows: [
          ...previous.tree.rows.filter((row) => !liveResourceRow(row)),
          ...projectRows(
            [...target.tree.rows, ...Object.values(target.resource.rows).filter((row) => row !== null)],
            tree,
            host,
          ).filter(liveResourceRow),
        ],
        resources: target.resource.resources,
      }).target
    return buildCompleteRuntimeTarget({
      rows: projectRows(
        [...target.tree.rows, ...Object.values(target.resource.rows).filter((row) => row !== null)],
        tree,
        host,
      ),
      resources: target.resource.resources,
    }).target
  }
  const containerKey = (binding: CompositionBinding) => `${binding.tree.hash}:${binding.profile.hash}`
  const open = async (
    binding: CompositionBinding,
    // Agent/role review also opens containers without a session key; only boot owns profile resources.
    reason: 'boot' | 'session' | 'migration' = 'session',
  ): Promise<Container> => {
    const identity = containerKey(binding)
    const found = containers.get(identity)
    if (found) {
      idleSince.delete(found)
      return found
    }
    const pending = opening.get(identity)
    if (pending) return pending
    let attemptedGeneration: string | undefined
    const started = (async () => {
      const target = latestTarget ?? bootTarget?.()
      const pinned = generations.session(binding.sessionKey)
      attemptedGeneration = pinned?.generationId
      const skills = currentSkills
      const targetPackages = (
        binding.legacy ? binding.profile : profileForComposition(binding.profile, binding.tree)
      ).packages
      // A newly opened composition must not import boot-time pins retired by a later update.
      // Existing sessions bootstrap from their own durable code snapshot instead.
      const sources = pinned
        ? (await generations.readAsync(pinned.generationId)).sources
        : target
          ? selectGenerationSources(
              (await options.runtimePluginSources?.()) ??
                options.runtimePluginCatalogue ??
                options.runtimePluginSnapshots ??
                [],
              project(target, binding.tree),
              targetPackages,
            )
          : options.runtimePluginSnapshots
      if (sources)
        await assertGenerationTrust(
          sources,
          options.profileDir,
          profile.name,
          options.agnesVersion ?? '0.0.0',
          options.runtimePluginSources,
        )
      const deployment = {
        ...binding.profile,
        ...(sources ? { packages: generationPackages(binding.profile, sources) } : {}),
        provider: modelProfile.provider,
        adapters: { ...binding.profile.adapters, secrets: modelProfile.adapters.secrets },
      }
      const host = await createRuntimeGenerationHost(
        binding.legacy ? deployment : profileForComposition(deployment, binding.tree),
        {
          ...options,
          assemblyCause: {
            reason,
            composition: binding.tree.hash,
            ...(binding.sessionKey ? { session: binding.sessionKey } : {}),
          },
          compositionPin: binding.tree,
          ...(pinned && binding.sessionKey ? { retainedModelBootstrap: true } : {}),
          ...(reason !== 'boot' ? { profileAuthorityPublication: 'retained' as const } : {}),
          ...(target && !pinned
            ? {
                ordinaryPluginLayers: pluginWorkspaceLayers(
                  projectRows(target.tree.rows, binding.tree),
                  options.ordinaryPluginLayers,
                ),
              }
            : {}),
          ...(sources
            ? {
                runtimePluginSnapshots: sources,
                packageDirs: new Map([
                  ...(options.packageDirs ?? []),
                  ...sources.map(({ snapshot }) => [snapshot.packageId, snapshot.directory] as const),
                ]),
              }
            : {}),
          ...(skills ? { skillResources: skills } : {}),
        },
        (generationProfile, generationOptions) =>
          factory(generationProfile, {
            ...generationOptions,
            childRoles: lazyRoleChildren(() => ({
              host: () => host,
              configuration,
              admission,
              resolve: prepareAgent,
              containers,
              sessionOwners,
              read: (key) => store.readIfValid(key),
              pin: (binding) => store.pin(binding),
              open,
              opened: (key) => liveStatus.markDirty([key]),
            })),
            onGenerationSessionBinding: (key) => {
              // Includes children opened by Core directly, through the same generation callback.
              store.pin({ ...binding, sessionKey: key })
              generationOptions.onGenerationSessionBinding?.(key)
            },
            onCapabilityInputChanged: (key) => liveStatus.markDirty([key]),
          }),
        pinned?.generationId,
      )
      builtinRows.set(
        host,
        [...(host.runtimeTargetSnapshot?.()?.tree.rows ?? []), ...host.extensionRows.current()].filter(
          (row) => row.plugin.startsWith('builtin:'),
        ),
      )
      try {
        const rows = new Map(host.extensionRows.current().map((row) => [row.id, row]))
        for (const input of prepared.values()) {
          // A restored composition keeps its code pin, but must seed current resource factories.
          const dynamic =
            pinned && input.dynamic?.generation?.kind === 'mcp-server' && options.restoreGenerationExtension
              ? await options.restoreGenerationExtension(input.dynamic.generation)
              : input.dynamic
          const row = host.extensionRows.prepare({ ...input, ...(dynamic ? { dynamic } : {}) })
          rows.set(row.id, row)
        }
        let applied: Container['applied']
        if (target) {
          const projected = project(target, binding.tree, host)
          const report = await host.applyRuntimeTarget(projected)
          assertHostPublication(report.publication)
          if (!report.ok) throw new Error('E_COMPOSITION_PUBLICATION: new container did not converge')
          // Retained bootstrap sources attest the session pin, not the current target just applied.
          // Leave its shortcut unset; the next broadcast records freshly published sources.
          if (!pinned)
            applied = {
              target: effectiveCompositionTarget(projected),
              sources: structuredClone(selectGenerationSources(sources ?? [], projected, targetPackages)),
            }
        }
        const selectedRows = latestRows ?? (prepared.size ? [...rows.values()] : undefined)
        if (selectedRows) {
          const report = await host.extensionRows.apply(projectRows(selectedRows, binding.tree, host))
          assertHostPublication(report.publication)
          if (!report.ok) throw new Error('E_COMPOSITION_PUBLICATION: new container rows did not converge')
          applied = undefined
        }
        const container: Container = {
          host,
          tree: binding.tree,
          draining: target ? draining(target.tree.rows, binding.tree, host) : false,
          ...(applied === undefined ? {} : { applied }),
        }
        liveStatus.watch(container)
        containers.set(identity, container)
        if (attemptedGeneration) openingFailures.delete(attemptedGeneration)
        return container
      } catch (error) {
        await host.close()
        throw error
      }
    })()
    opening.set(identity, started)
    try {
      const container = await started
      // Review and migration open a container that never gets a session.
      if (reason !== 'boot') collection.idleNow()
      return container
    } catch (error) {
      // Direct cold bootstrap can fail before a generation Host exists to record its refusal.
      // Keep that failure visible without creating a throwaway container just for diagnostics.
      if (attemptedGeneration)
        openingFailures.set(
          attemptedGeneration,
          String(error).match(/E_[A-Z0-9_]+/)?.[0] ?? 'Plugin generation failed; inspect local logs.',
        )
      throw error
    } finally {
      opening.delete(identity)
    }
  }
  const { current: bootProfile } = await sessionAdmission(
    profile,
    modelProfile,
    { ...options, runtimePluginSources: async () => options.runtimePluginSnapshots ?? [] },
    undefined,
  )
  let displayedBundles = bootProfile.bundleCatalog
  const initialTree = resolveComposition(
    { ...profile, bundleCatalog: bootProfile.bundleCatalog },
    {
      preset: resolvePreset(profile.presets.default, presets, { limits: profile.limits }).doc,
      packageCatalog: bootProfile.packages,
    },
  )
  const initial = await open(
    {
      sessionKey: '',
      tree: initialTree,
      profile: profileForComposition(bootProfile, initialTree),
    },
    'boot',
  ).catch((error) => {
    writer.close()
    throw error
  })
  bootTarget = initial.host.runtimeTargetSnapshot
  const owner = (key: string, coldRead = true): Container => {
    const binding = store.readIfValid(key)
    const active = binding
      ? containers.get(containerKey(binding))
      : (sessionOwners.get(key) ??
        [...containers.values()].find((container) => container.host.kernel.get(key)))
    if (active) return active
    if (binding && !coldRead) throw new Error('E_COMPOSITION_NOT_LIVE: open the bound session first')
    // Shared storage and cold descriptors need no live container; deletion tolerates damaged pins.
    return initial
  }
  const convergence = (target = latestTarget) => {
    const reports = [...containers.values()].map(({ host, draining }) => {
      const report = host.ordinaryConvergence()
      return !draining
        ? report
        : {
            ...report,
            rows: report.rows.filter((row) =>
              host.extensionRows
                .current()
                .some(
                  (entry) => entry.id === row.id && (!!entry.liveResources?.length || liveResourceRow(entry)),
                ),
            ),
          }
    })
    const rows = new Map(reports.flatMap((report) => report.rows.map((row) => [row.id, row] as const)))
    for (const report of reports)
      for (const row of report.rows) if (row.state === 'failed') rows.set(row.id, row)
    // The deployment target is the input catalog. Each container reports its derived row tree;
    // acknowledge that input only when every composition has converged, retaining any row failure.
    return {
      hash: target?.tree.hash ?? reports[0]!.hash,
      ok: reports.every((report) => report.ok) && lastPublication?.ok !== false,
      ...(lastPublication ? { publication: lastPublication } : {}),
      rows: [...rows.values()],
    }
  }
  const collection = createIdleCollection({
    containers,
    keep: () => initial,
    idleSince,
    idleMs,
    enqueue: (run) => calls.enqueue(run),
    closed: () => closed,
    log: options.log,
    afterCollect: () => liveStatus.unwatchClosed(),
  })
  const collectIdle = collection.collect
  const broadcast = async (
    operation: HostPublicationReport['operation'],
    apply: (container: Container) => Promise<unknown>,
  ): Promise<HostPublicationReport> => {
    const results: HostPublicationReport['containers'][number][] = []
    let failure: unknown
    for (const container of containers.values()) {
      // Skills, models and extension rows change a container outside the runtime target, so the next
      // target is applied to it in full.
      if (operation !== 'runtime-target') delete container.applied
      try {
        const report = await apply(container)
        if (report && typeof report === 'object' && 'ok' in report && report.ok === false) {
          const rows =
            'rows' in report && Array.isArray(report.rows)
              ? (report.rows as readonly RuntimeConvergenceRow[])
              : []
          const waiting = rows.filter((row) => row.state !== 'active' && row.state !== 'disabled')
          if (
            waiting.length &&
            waiting.every(
              (row) => row.state === 'pending' && /^waiting for services?: /.test(row.reason ?? ''),
            )
          )
            throw new HostDependencyMissing()
          throw new Error('Container did not converge; inspect ordinaryConvergence for row failures')
        }
        results.push({ compositionHash: container.tree.hash, status: 'applied' })
      } catch (error) {
        if (!(error instanceof HostDependencyMissing)) {
          if (failure === undefined || failure instanceof HostDependencyMissing) failure = error
        } else failure ??= error
        results.push({ compositionHash: container.tree.hash, status: 'failed', error: String(error) })
      }
    }
    // Every session may read what changed, including a registry its next description subscribes to.
    liveStatus.markAll()
    lastPublication = Object.freeze({
      operation,
      ok: results.every((result) => result.status === 'applied'),
      recovery: 'retry-same-input',
      ...(failure instanceof HostDependencyMissing ? { failurePhase: 'dependency-missing' as const } : {}),
      containers: Object.freeze(results.map((result) => Object.freeze(result))),
    })
    // Live-source admission adds composition isolation without changing legacy publication errors.
    if (legacyPublication && failure) throw failure
    return lastPublication
  }
  const publishAdapters = modelCatalogPublisher(initial.host, options, () => modelProfile)
  await publishAdapters()
  const sessions = createSessionMapFacade(
    initial.host.kernel.sessions,
    (key) => owner(key).host.kernel.sessions,
    () => [...containers.values()].map(({ host }) => host.kernel.sessions),
  )
  const kernel = createKernelFacade(
    initial.host.kernel,
    () => initial.host.kernel,
    (key, coldRead = false) => owner(key, coldRead).host.kernel,
    sessions,
  )
  const admission = (
    rows = latestTarget?.tree.rows ?? initial.host.runtimeTargetSnapshot?.()?.tree.rows ?? [],
  ) => sessionAdmission(profile, modelProfile, options, activeAgentPackages(rows))
  const prepareAgent = resolution.scoped(
    createAgentResolver({
      admission,
      host: initial.host,
      packageDirs: options.packageDirs ?? new Map(),
      adminLoop: () => readAdminLoopDefault(configuration),
      open,
    }),
  )
  const mergeGenerationStatuses = (statuses: readonly PluginGenerationStatus[]) =>
    mergeCompositionStatuses(statuses, containers.values(), openingFailures)
  const overrides: HostFacadeOverrides = {
    resolveAgent: (ref) => calls.enqueue(async () => (await prepareAgent(ref)).plan),
    // The published catalog is descriptive. Actual session admission still verifies current sources.
    sessionBundleCatalog: async () => displayedBundles,
    ...sessionHostRoutes(
      (key, coldRead = false) => owner(key, coldRead).host,
      () => initial.host,
      () => initial.host,
    ),
    kernel,
    runtimeTargetSnapshot: () => latestTarget ?? initial.host.runtimeTargetSnapshot!(),
    ordinaryConvergence: () => convergence(),
    // A retained bundle package keeps serving its own sessions after disable, so its selections
    // there do not hold the package.
    providerCatalogs: () =>
      [...containers.values()].map(({ host, tree }) => {
        const retained = retainedBundlePackage(tree, trustedPackages, host)
        return host.providers.catalog().filter((entry) => entry.sourcePackage !== retained)
      }),
    compositionSessions: liveStatus.sessions,
    securityStatus: () => {
      const initialStatus = initial.host.securityStatus?.()
      if (!initialStatus) throw new Error('Security status is unavailable')
      return combinedSecurityStatus(
        initialStatus,
        [...containers.values()].flatMap(({ host }) => host.securityStatus?.() ?? []),
      )
    },
    compositionPublicationStatus: () => lastPublication,
    createSession: (input) =>
      calls.enqueue(() =>
        withPackageVerification(async () => {
          const key =
            input.key ??
            input.binding?.sessionKey ??
            sessionKey(
              profile,
              await initial.host.resolveActor(input.credential ?? { kind: 'local' }, 'session'),
              input.cwd ?? options.workspaceRoot,
            )
          try {
            const agent = input.agent !== undefined ? await prepareAgent(input.agent) : undefined
            let binding = store.read(key)
            assertAgentRequest(input, agent, binding)
            if (!binding && agent)
              binding = store.pin({ sessionKey: key, tree: agent.tree, profile: agent.profile })
            if (!binding) {
              const parent = input.parent ? store.read(input.parent.key) : undefined
              const { current: admissionProfile } = await admission()
              const adminLoop = parent ? undefined : await readAdminLoopDefault(configuration)
              const admitted = admitSessionBundlePresets(admissionProfile, initial.host, parent ? {} : input)
              const tree =
                parent?.tree ??
                resolveComposition(
                  { ...profile, ...admitted.scope },
                  {
                    packageCatalog: admissionProfile.packages,
                    preset: admitted.preset,
                    ...(adminLoop ? { admin: { composition: loopPatch(adminLoop) } } : {}),
                    ...(input.loop ? { session: loopPatch(input.loop) } : {}),
                    ...(input.bundles !== undefined ? { sessionBundles: input.bundles } : {}),
                  },
                )
              const selectedLoop = resolveSessionCapabilities({ composition: tree }).loop.value
              if (
                !parent &&
                selectedLoop &&
                !initial.host.kernel.loops
                  .catalog()
                  .some((entry) => entry.id === selectedLoop.id && entry.version === selectedLoop.version)
              )
                throw new CoreError('E_LOOP_MISSING', 'The selected loop is unavailable.', {
                  loop: selectedLoop,
                })
              binding = store.pin({
                sessionKey: key,
                tree,
                profile: parent?.profile ?? profileForComposition(admitted.profile, tree),
              })
            }
            if (
              input.bundles !== undefined &&
              JSON.stringify(input.bundles) !== JSON.stringify(binding.tree.sessionBundles)
            )
              throw new HostError('E_PRESET_UNSUPPORTED', 'session bundle selection is immutable')
            try {
              const container = await open(binding, 'session')
              if (closed) throw new HostError('E_HOST_CLOSED', 'host is closed')
              const loop = generations.session(key)?.loop ?? binding.tree.selection.loop
              if (input.loop && loop && (input.loop.id !== loop.id || input.loop.version !== loop.version))
                throw new Error(
                  'E_GENERATION_LOOP_INCOMPATIBLE: requested loop differs from the session composition',
                )
              const session = await container.host.createSession({
                ...input,
                ...(agent ? { strict: true } : {}),
                key,
                preset: binding.tree.preset,
                ...(binding.tree.selection.loop ? { loop: binding.tree.selection.loop } : {}),
              })
              if (agent) await verifyAgentPin(agent, session, binding.tree.hash, prepareAgent, container.host)
              sessionOwners.set(key, container)
              if (session.pluginGenerationId) openingFailures.delete(session.pluginGenerationId)
              const close = session.close.bind(session)
              session.close = async () => {
                try {
                  await close()
                } finally {
                  sessionOwners.delete(key)
                  liveStatus.markDirty([key])
                }
              }
              liveStatus.markDirty([key])
              return session
            } catch (error) {
              if (!generations.session(key)) store.release(key)
              throw error
            }
          } catch (error) {
            throw translateSessionFailure(error, key)
          }
        }),
      ),
    releaseSessionGeneration: (key) =>
      calls.enqueue(async () => {
        const container = owner(key)
        await container.host.releaseSessionGeneration?.(key)
        store.release(key)
        sessionOwners.delete(key)
        await collectIdle()
        liveStatus.markDirty([key])
      }),
    migrateSessionGeneration: (key, context) =>
      calls.enqueue(async () => {
        const binding = store.read(key)
        if (!binding) {
          // Pre-composition durable generation pins retain the generation owner's migration checks.
          if (!initial.host.migrateSessionGeneration) throw new Error('E_GENERATION_MIGRATION_UNAVAILABLE')
          return initial.host.migrateSessionGeneration(key, context)
        }
        const container = await open(binding, 'migration')
        if (container.draining) throw new Error('E_GENERATION_LOOP_INCOMPATIBLE: session bundle is disabled')
        if (!container.host.migrateSessionGeneration) throw new Error('E_GENERATION_MIGRATION_UNAVAILABLE')
        const result = await container.host.migrateSessionGeneration(key, context)
        liveStatus.markDirty([key])
        return result
      }),
    collectPluginGenerations: () =>
      calls.enqueue(async () => {
        for (const { host } of containers.values()) await host.collectPluginGenerations?.()
        await collectIdle()
      }),
    pluginGenerationStatus: () =>
      mergeGenerationStatuses(
        [...containers.values()].map((container) =>
          projectGenerationStatus(container.host.pluginGenerationStatus!(), container.draining),
        ),
      ),
    pluginGenerationStatusAsync: async () => {
      const statuses: PluginGenerationStatus[] = []
      // Bound each Host's historical reads before combining compositions.
      for (const container of containers.values()) {
        const status = container.host.pluginGenerationStatusAsync
          ? await container.host.pluginGenerationStatusAsync()
          : container.host.pluginGenerationStatus?.()
        if (!status) throw new Error('Plugin generation status is unavailable')
        statuses.push(projectGenerationStatus(status, container.draining))
      }
      return mergeGenerationStatuses(statuses)
    },
    // The session announces a completed switch itself (`onSettingsChanged`); one that fails after
    // assigning the preset and rebinding registries does not, so a failure marks the key.
    setSessionPreset: (key, name) =>
      calls.enqueue(async () => {
        try {
          return await owner(key, false).host.setSessionPreset(key, name)
        } catch (error) {
          liveStatus.markDirty([key])
          throw error
        }
      }),
    applyRuntimeTarget: (target) =>
      calls.enqueue(async () => {
        const sources = await refreshTrust()
        const { current: nextCatalog } = await admission(target.tree.rows)
        const publication = await broadcast('runtime-target', async (container) => {
          const projected = project(target, container.tree, container.host)
          const effective = effectiveCompositionTarget(projected)
          // Selected only after the trust check below: selection throws on a removed snapshot, and a
          // revoked grant must refuse as untrusted before anything is resolved from the new sources.
          let selected: ReturnType<typeof selectGenerationSources> | undefined
          const nextSources = () =>
            (selected ??= selectGenerationSources(sources, projected, container.host.profile.packages))
          container.draining = draining(target.tree.rows, container.tree, container.host)
          // A composition the change does not reach (say a plugin its sessions never enabled) runs the
          // same rows and resources as before; rebuilding its generation would change nothing.
          if (container.applied?.target === effective) {
            // Row equality cannot attest the current grant for the code already running here: a
            // revoked grant refuses before anything is rebuilt from the revoked sources.
            await assertGenerationTrust(
              container.applied.sources,
              options.profileDir,
              profile.name,
              options.agnesVersion ?? '0.0.0',
              options.runtimePluginSources,
            )
            // The same code under a relocated source still needs a fresh authority assembly.
            if (sameGenerationSourceIdentity(container.applied.sources, nextSources())) return undefined
          }
          delete container.applied
          const report = await container.host.applyRuntimeTarget(projected)
          if (report.ok) container.applied = { target: effective, sources: structuredClone(nextSources()) }
          return report
        })
        if (publication.ok) {
          latestTarget = target
          displayedBundles = nextCatalog.bundleCatalog
          latestRows = undefined
          await publishAdapters()
        }
        return convergence(target)
      }),
    refreshSkillRow: (fresh) =>
      calls.enqueue(async () => {
        currentSkills = fresh
        return broadcast('skills', (container) => container.host.refreshSkillRow(fresh))
      }),
    reloadEcosystemExtension: async (id, input) => {
      if (
        !initial.host.extensionRows
          .current()
          .some((row) => row.id === `ext:${id}` && row.liveResources?.includes('skills'))
      )
        return initial.host.reloadEcosystemExtension(id, input)
      assertHostPublication(await overrides.refreshSkillRow!(input.skillResources))
      const result = initial.host.extensions().find((entry) => entry.id === id)
      if (!result) throw new Error('E_COMPOSITION_RESOURCE: Live resource consumer has no status')
      return result
    },
    applyModelProfile: (next) =>
      calls.enqueue(async () => {
        const deployment = modelProfileDeployment(next)
        if (
          ![profile, modelProfile, ...[...containers.values()].map(({ host }) => host.profile)].some(
            (current) => modelProfileDeployment(current) === deployment,
          )
        )
          throw new HostError('E_SEAM_IMMUTABLE', 'non-model configuration requires restart')
        modelProfile = next
        const report = await broadcast('models', (container) =>
          container.host.applyModelProfile(
            profileForComposition(
              {
                ...container.host.profile,
                provider: next.provider,
                adapters: { ...container.host.profile.adapters, secrets: next.adapters.secrets },
              },
              container.tree,
            ),
          ),
        )
        if (report.ok) await publishAdapters()
        return report
      }),
    extensionRows: {
      ...initial.host.extensionRows,
      prepare: (input) => {
        prepared.set(input.extensionId, input)
        let result: ReturnType<Host['extensionRows']['prepare']> | undefined
        for (const container of containers.values()) {
          const row = container.host.extensionRows.prepare(input)
          if (container === initial) result = row
        }
        return result!
      },
      apply: (rows) =>
        calls.enqueue(async () => {
          await refreshTrust()
          const { current: nextCatalog } = await admission(rows)
          latestRows = rows
          const selected = new Set(rows.map((row) => row.id))
          for (const id of prepared.keys()) if (!selected.has(`ext:${id}`)) prepared.delete(id)
          const publication = await broadcast('extension-rows', async (container) => {
            const projected = projectRows(rows, container.tree, container.host)
            const inactive = draining(rows, container.tree, container.host)
            const report = await container.host.extensionRows.apply(
              inactive
                ? [
                    ...container.host.extensionRows.current().filter((row) => !liveResourceRow(row)),
                    ...projected.filter(liveResourceRow),
                  ]
                : projected,
            )
            container.draining = inactive
            return report
          })
          if (publication.ok) displayedBundles = nextCatalog.bundleCatalog
          return convergence()
        }),
    },
    close() {
      if (closing) return closing
      closed = true
      liveStatus.close()
      collection.stop()
      idleSince.clear()
      const hosts = new Map([...containers.values()].map(({ host }) => [host, host.close()]))
      // The allSettled owner below reports these errors; this only prevents early unhandled rejections.
      for (const close of hosts.values()) void close.catch(() => undefined)
      closing = (async () => {
        await calls.drain()
        for (const { host } of containers.values()) if (!hosts.has(host)) hosts.set(host, host.close())
        const results = await Promise.allSettled(hosts.values())
        writer.close()
        const failed = results.find((result) => result.status === 'rejected')
        if (failed?.status === 'rejected') throw failed.reason
      })()
      return closing
    },
  }
  return createHostFacade(initial.host, overrides)
}
