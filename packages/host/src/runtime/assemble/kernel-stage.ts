import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import {
  type ApprovalGrantsPort,
  type CurrentRuntimeLookup,
  type HookEngine,
  type HookPort,
  Kernel,
  type SessionImpl,
} from '@agnes/core'
import {
  type LeaseView,
  type MemorySession,
  memoryKind,
  type ResourceEntry,
  systemPromptKind,
  toolPolicyKind,
  toolRuntimeKind,
} from '@agnes/extension-api'
import { isMcpServerRowId } from '@agnes/extension-api/mcp-naming'
import { createProductionImageInputTokenFallback } from '@agnes/host-artifacts/request-media-runtime'
import { resolvePreset } from '@agnes/host-common/presets/resolve'
import type { HostPluginTreeBase } from '@agnes/host-extensions/assemble/seams-cordis'
import { leaseFor, ROW_BOUND_LEASE_TTL_MS } from '@agnes/host-extensions/ext-host/lease'
import { ExtensionSessions } from '@agnes/host-extensions/ext-host/session-bindings'
import { SESSION_CHANNEL_SOURCE } from '@agnes/host-extensions/profile/session-channel-hub'
import { createPublicFetch } from '@agnes/host-infrastructure/adapters/public-fetch/index'
import { SystemPromptSettingsStore } from '@agnes/host-infrastructure/system-prompt-settings'
import { assembleCompaction } from '@agnes/host-providers/assemble/compaction'
import { correlatedLogger } from '@agnes/observability'
import { RELEASE_DEFAULTS } from '@agnes/package-manager'
import { createNetFetch } from '../adapters/index.js'
import type { ComputerUseHost } from '../computer-use/index.js'
import { capabilityEnabled } from '../profile/session-capabilities.js'
import { createSessionHookPort, hookSessionRef, readTelemetryConsent } from '../sessions/session-hooks.js'
import { createSessionPrincipal, type SessionPrincipal } from '../sessions/session-principal.js'
import { scopeWithGeneration } from './child-agents.js'
import { hostCommandPathScope } from './command-path-scope.js'
import type { AssemblyContext } from './context.js'
import type { PackageSet } from './packages.js'
import type { PresetCatalog } from './presets.js'
import type { ProcessServices } from './process-services.js'
import type { ProviderStage } from './provider-stage.js'
import type { RefinementHost } from './refinement.js'
import type { RuntimeTargetHost } from './runtime-target.js'
import type { SeamSet } from './seam-set.js'
import type { SkillState } from './skills.js'

/** Hook leases an extension host registers once it exists; the kernel asks them per hook source. */
export type ExtensionLeases = { current?: (source: string) => LeaseView | undefined }

/**
 * Selects what the Kernel runs on from the published tree: the compaction engine, the loop
 * (a profile choice becomes part of the profile), the tool runtime and policy, and the system prompt.
 */
async function selectCoreProviders(
  ctx: AssemblyContext,
  pluginTree: HostPluginTreeBase,
  view: ProviderStage['view'],
) {
  const { providerSelections } = ctx
  const compaction =
    ctx.profile.composition?.providers?.compaction === null
      ? undefined
      : await assembleCompaction(pluginTree.root.compactionEngines, ctx.profile.compaction)
  const selectedLoop = providerSelections.loop
  const loopFactory = selectedLoop
    ? pluginTree.root.loops.resolve({
        id: selectedLoop.provider,
        version: selectedLoop.version ?? pluginTree.root.providers.select('loop', selectedLoop).version,
      })
    : undefined
  const loop = loopFactory ? { id: loopFactory.id, version: loopFactory.version } : undefined
  if (loop) ctx.profile = { ...ctx.profile, loop }
  const effectiveLoop = loop ?? view.loop ?? RELEASE_DEFAULTS.loop
  pluginTree.root.providers.select(
    'loop',
    { provider: effectiveLoop.id, version: effectiveLoop.version },
    loop ? 'profile' : 'preset',
  )
  pluginTree.root.providers.select('tool-runtime', view.tools.runtime ?? 'default', 'preset')
  if (
    view.approval.policy ||
    pluginTree.root.providers
      .catalog()
      .some((entry) => entry.kind === 'tool-policy' && entry.id === 'default')
  )
    pluginTree.root.providers.select('tool-policy', view.approval.policy ?? 'default', 'preset')
  const promptSelection = view.model.systemPrompt?.provider
    ? { provider: view.model.systemPrompt.provider.id, version: view.model.systemPrompt.provider.version }
    : RELEASE_DEFAULTS.systemPrompt
  const systemPromptProvider = pluginTree.root.providers
    .catalog()
    .some((entry) => entry.kind === 'system-prompt')
    ? (selection?: { id: string; version: string }) =>
        pluginTree.root.providers.resolve(
          systemPromptKind,
          selection ? { provider: selection.id, version: selection.version } : promptSelection,
        )
    : undefined
  if (
    systemPromptProvider &&
    pluginTree.root.providers
      .catalog()
      .some((entry) => entry.kind === 'system-prompt' && entry.id === promptSelection.provider)
  )
    pluginTree.root.providers.select('system-prompt', promptSelection, 'preset')
  return { compaction, loop, systemPromptProvider }
}

/** An enabled trusted MCP row is mounted on this assembly. Connection state is not the fact. */
function mountedTrustedMcpCatalog(rows: AssemblyContext['live']['extensionRows']): boolean {
  return (
    rows
      .peek()
      ?.current()
      .some((row) => isMcpServerRowId(row.id) && !row.disabled) === true
  )
}

/**
 * The published generation, plus whether this assembly's mounted rows can publish a catalog.
 * The fact is read live here and frozen by the turn snapshot. A missing session view still answers,
 * so a fallback registry freezes the same fact without replacing its tools.
 */
function sessionRuntimeLookup(
  override: CurrentRuntimeLookup | undefined,
  publisher: RuntimeTargetHost['publisher'],
  rows: AssemblyContext['live']['extensionRows'],
): CurrentRuntimeLookup {
  const delegate = override ?? {
    current: (sessionKey: string) => publisher.current().value.sessionScopes.get(sessionKey)?.runtime,
  }
  return {
    mcpCatalogCanPublish: () => mountedTrustedMcpCatalog(rows),
    current(sessionKey) {
      const runtime = delegate.current(sessionKey)
      if (!runtime || !mountedTrustedMcpCatalog(rows)) return runtime
      return { ...runtime, mcpCatalogCanPublish: true }
    },
  }
}

/**
 * Pin memory to the selected provider while keeping its settings live per workspace. Every open gets the
 * workspace's validity view for saved task experience, and the one for sections of user memory, with
 * refinement on or off (a provider that does not know the fields ignores them); the same opener serves
 * background work on workspace and user memory.
 */
function sessionMemory(
  ctx: AssemblyContext,
  pluginTree: HostPluginTreeBase,
  refinement: RefinementHost,
  grants: PackageSet['grants'],
) {
  const { providerSelections, deps } = ctx
  const proof = grants.memoryPreEffectProof()
  const trustedSessions = new WeakSet<MemorySession>()
  const open = (workspaceRoot: string, sessionKey: string, child = false): MemorySession | undefined => {
    const selection = providerSelections.memory ?? { provider: 'file', version: '1.0.0' }
    if (
      !providerSelections.memory &&
      !pluginTree.root.providers.catalog().some((entry) => entry.kind === 'memory')
    )
      return undefined
    const providers = pluginTree.root.providers
    const provider = providers.resolve(memoryKind, selection)
    const trusted =
      selection.provider === 'file' &&
      provider.id === selection.provider &&
      providers
        .catalog()
        .some(
          (entry) =>
            entry.kind === 'memory' &&
            entry.id === provider.id &&
            entry.version === provider.version &&
            entry.sourcePackage === proof?.sourcePackage &&
            providers.resolve(memoryKind, { provider: entry.id, version: entry.version }) === provider,
        )
    const session = provider.open({
      home: dirname(dirname(deps.profileDir)),
      workspaceRoot,
      sessionKey,
      validity: refinement.workspace.validity(workspaceRoot, sessionKey, child),
      userValidity: refinement.workspace.userValidity(sessionKey, child),
    })
    if (trusted) trustedSessions.add(session)
    return session
  }
  refinement.workspace.bindMemory(open)
  return {
    open,
    options: {
      trustedMemorySession: (session: MemorySession) => trustedSessions.has(session),
      ...(proof ? { memoryPreEffectProof: proof.verify } : {}),
      memoryFor: ({ key, workspaceRoot, child }: { key: string; workspaceRoot: string; child?: boolean }) =>
        refinement.workspace.opened(workspaceRoot, open(workspaceRoot, key, child === true)),
    },
  }
}

function createSessionChannelLease() {
  return leaseFor(
    {
      id: SESSION_CHANNEL_SOURCE,
      version: '1.0.0',
      apiRange: '^5.0.0',
      entry: './session-channels',
      capabilities: { hooks: ['tool_call', 'approval_request'] },
    },
    { ttlMs: ROW_BOUND_LEASE_TTL_MS, now: Date.now() },
  )
}

function createKernelHooksFactory(
  ctx: AssemblyContext,
  presets: PresetCatalog,
  extensionSessions: ExtensionSessions<HookPort>,
  discoveredResources: WeakMap<SessionImpl, readonly ResourceEntry[]>,
  sessionPrincipal: SessionPrincipal,
) {
  const { deps } = ctx
  const { publicationDispatch } = ctx.gates
  return extensionSessions.factory(
    (session: SessionImpl) =>
      hookSessionRef(session, {
        telemetryConsent: readTelemetryConsent(
          resolvePreset(session.preset.name, presets.presets, { limits: ctx.profile.limits }).doc,
        ),
        telemetryConsentPendingAudit: presets.profileConsent !== undefined,
        principal: sessionPrincipal(session.key),
      }),
    (session: SessionImpl, sessionRef, engine: HookEngine) =>
      createSessionHookPort(
        session,
        engine,
        () => session.currentResources().snapshot(),
        sessionRef.telemetryConsent,
        sessionRef,
        publicationDispatch,
        (resources) => {
          discoveredResources.set(session, resources)
          deps.onCapabilityInputChanged?.(session.key)
          const capabilities = ctx.live.sessionCapabilities.get()(session.key, undefined, {
            session,
            resources,
          })
          return resources.filter((entry) =>
            entry.kind === 'mcp'
              ? capabilityEnabled(capabilities.mcp, entry.id)
              : entry.kind === 'skill'
                ? capabilityEnabled(capabilities.skills, entry.id)
                : true,
          )
        },
      ),
  )
}

/**
 * Step `kernel` - the repository's single Kernel.create call site. The seams, session
 * capabilities and extension leases are read through `ctx.live` / `extensionLeases` because the
 * kernel is created before the stages that build them.
 */
export async function createKernel(
  ctx: AssemblyContext,
  input: Readonly<{
    pkgs: PackageSet
    proc: ProcessServices
    presets: PresetCatalog
    providerStage: ProviderStage
    operations: import('@agnes/core').Operation[]
    runtimeTarget: RuntimeTargetHost
    skillState: SkillState
    computerUse: ComputerUseHost
    approvalGrants: ApprovalGrantsPort
    seamSet: SeamSet
    discoveredResources: WeakMap<SessionImpl, readonly ResourceEntry[]>
    extensionLeases: ExtensionLeases
    refinement: RefinementHost
  }>,
) {
  const { deps, rollback, clock, activationBarrier } = ctx
  const { publicationDispatch, quietState } = ctx.gates
  const { proc, presets, providerStage, operations, runtimeTarget, skillState, computerUse } = input
  const { discoveredResources, extensionLeases } = input
  const { adapters } = proc
  const platform = adapters.platform.snapshot()
  const { models, view } = providerStage
  const { pluginTree, bindRuntimeSession } = runtimeTarget
  const runtimeTargetPublisher = runtimeTarget.publisher
  // 8 kernel - the repository's single Kernel.create call site
  const observabilityLease = leaseFor(
    {
      id: 'agnes/observability',
      version: '1.0.0',
      apiRange: '^5.0.0',
      entry: './observability',
      capabilities: { hooks: ['session_start', 'shutdown', 'subagent_start', 'subagent_end'] },
    },
    { ttlMs: ROW_BOUND_LEASE_TTL_MS, now: Date.now() },
  )
  rollback.push('observability-lease', () => observabilityLease.revoke('host closed'))
  const compositionLease = ctx.profile.composition
    ? leaseFor(
        {
          id: 'agnes/composition',
          version: '0.1.0',
          apiRange: '^5.0.0',
          entry: './composition',
          capabilities: { hooks: ['tool_call'] },
        },
        { ttlMs: ROW_BOUND_LEASE_TTL_MS, now: Date.now() },
      )
    : undefined
  const sessionChannelLease = createSessionChannelLease()
  const extensionSessions = new ExtensionSessions<HookPort>()
  // One owner lookup per profile: hooks read it once as the session opens, tools on every call.
  const sessionPrincipal = createSessionPrincipal(ctx.profile.dataDir)
  const { compaction, loop, systemPromptProvider } = await selectCoreProviders(ctx, pluginTree, view)
  const memory = sessionMemory(ctx, pluginTree, input.refinement, input.pkgs.grants)
  const toolProviderCatalog = (kind: 'tool-runtime' | 'tool-policy') =>
    Object.freeze(
      pluginTree.root.providers
        .catalog()
        .filter((entry) => entry.kind === kind)
        .map(({ id, version, sourcePackage }) => Object.freeze({ id, version, sourcePackage })),
    )
  const kernel = Kernel.create({
    ...(deps.childRoles ? { childRoles: deps.childRoles } : {}),
    ...input.refinement.kernelOptions,
    ...(systemPromptProvider
      ? {
          systemPrompt: {
            config: async () => ({
              ...view.model.systemPrompt,
              ...(await new SystemPromptSettingsStore(ctx.profile.dataDir, ctx.profile.name).read()),
            }),
            resolve: systemPromptProvider,
          },
        }
      : {}),
    loopChildren: (parent) => {
      const generation = deps.sessionGeneration?.(parent.sessionKey)
      return pluginTree.root.childAgents.forSession(scopeWithGeneration(parent, generation))
    },
    storage: adapters.storage,
    ...(loop ? { loop } : {}),
    loops: {
      resolve: (selection) => pluginTree.root.loops.resolve(selection),
      catalog: () => pluginTree.root.loops.catalog(),
    },
    toolRuntimes: {
      register: (source, provider) =>
        pluginTree.root.providers.registerHost(toolRuntimeKind, source, provider),
      resolve: (id) => pluginTree.root.providers.resolve(toolRuntimeKind, id),
      catalog: () => toolProviderCatalog('tool-runtime'),
    },
    toolPolicies: {
      register: (source, provider) =>
        pluginTree.root.providers.registerHost(toolPolicyKind, source, provider),
      resolve: (id) => pluginTree.root.providers.resolve(toolPolicyKind, id),
      catalog: () => toolProviderCatalog('tool-policy'),
    },
    loopEvents: {
      hasHandlers: (event) => pluginTree.root.loopEvents.hasHandlers?.(event) ?? true,
      on: (event, handler) => pluginTree.root.loopEvents.on(event, handler),
      dispatch: (...args) => pluginTree.root.loopEvents.dispatch(...args),
    },
    seams: input.seamSet.seams,
    provider: models.provider,
    withModelSnapshot: (operation) => models.run(operation),
    operations,
    currentRuntime: sessionRuntimeLookup(deps.currentRuntime, runtimeTargetPublisher, ctx.live.extensionRows),
    sessionOverlay: {
      apply: (sessionKey, overlay) => bindRuntimeSession(sessionKey, overlay.preset),
    },
    contract: { contract_id: null, parser_version: '1' },
    contractForModel: models.contractForModel,
    preset: view,
    fsOps: {
      ...adapters.fs,
      read: (path, opts) => adapters.fs.read(path, { ...opts, unit: 'bytes' }),
    },
    ...memory.options,
    commandPathScopeFor: hostCommandPathScope,
    netFetch: deps.netFetch ?? createNetFetch(),
    publicFetch: deps.publicFetch ?? createPublicFetch(deps.env),
    approvalMode: ctx.profile.approvals.mode,
    toolPolicySettings: async (basePolicy, signal) =>
      pluginTree.root.providers.resolve(toolPolicyKind, basePolicy).settings?.(
        {
          policy: basePolicy,
          dataDir: ctx.profile.dataDir,
          profile: ctx.profile.name,
          approvalMode: ctx.profile.approvals.mode,
        },
        signal,
      ) ?? {},
    ...(computerUse.hostToolDispatch ? { hostToolDispatch: computerUse.hostToolDispatch } : {}),
    ...(ctx.profile.reconcile.point === 'immediate' ? {} : { quiet: quietState }),
    ...(deps.log ? { logger: correlatedLogger(deps.log) } : {}),
    onRunFailure: ({ session, ...failure }) =>
      deps.audit.write({
        kind: 'session.run_failed',
        detail: { session: `sha256-${createHash('sha256').update(session).digest('hex')}`, ...failure },
      }),
    clock,
    agnesVersion: deps.agnesVersion ?? '0.0.0',
    build: {
      ...(deps.buildCommit ? { commit: deps.buildCommit } : {}),
      platform: { os: platform.os, arch: platform.arch },
    },
    sessionPrincipal,
    hookLeaseFor: (source) =>
      source === 'agnes/observability'
        ? observabilityLease.view()
        : source === 'agnes/composition'
          ? compositionLease?.view()
          : source === SESSION_CHANNEL_SOURCE
            ? sessionChannelLease.view()
            : extensionLeases.current?.(source),
    retainSessionRefIdentity: (sessionRef) => extensionSessions.owns(sessionRef),
    ...(deps.requestMedia !== undefined ? { requestMedia: deps.requestMedia } : {}),
    ...(deps.requestMedia !== undefined
      ? { imageInputTokenFallback: createProductionImageInputTokenFallback() }
      : {}),
    ...(skillState.promptPreloader ? { runtimePromptPreloader: skillState.promptPreloader } : {}),
    workspacePublication: publicationDispatch,
    approvalGrants: input.approvalGrants,
    // A spawned child's run is its own turn: activation waits for it, and one started while an
    // activation holds the gate queues behind it.
    detachedChildRun: async (run) => (await activationBarrier.enqueue('turn').start()).run(run),
    hooksFactory: createKernelHooksFactory(
      ctx,
      presets,
      extensionSessions,
      discoveredResources,
      sessionPrincipal,
    ),
    ...(compaction ? { compaction } : {}),
    ...(ctx.profile.limits['lease.ttl_ms'] !== undefined
      ? { leaseTtlMs: ctx.profile.limits['lease.ttl_ms'] }
      : {}),
    // `children` is omitted on purpose: core's default factory refuses with a message saying
    // subagents are assembled later, which is more informative than a host-side stub.
  })
  ctx.live.kernel.set(kernel)
  rollback.push('kernel', () => kernel.close())
  input.refinement.bindKernel(kernel)
  return {
    kernel,
    extensionSessions,
    compositionLease,
    sessionChannelLease,
    sessionChannelHub: proc.sessionChannelHub,
    systemPromptProvider,
    memory: memory.open,
  }
}
