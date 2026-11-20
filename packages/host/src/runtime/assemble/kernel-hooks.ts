import { dirname, join } from 'node:path'
import type { Kernel } from '@agnes/core'
import { assertCompositionCompatible } from '@agnes/host-common/profile/composition'
import { jcs } from '@agnes/protocol'
import { createObserverPolicyCurrent } from '@agnes/system-node/observer-policy-current'
import { capabilityEnabled } from '../profile/session-capabilities.js'
import { startObservabilityFeed } from '../services/observability-feed.js'
import { assembleObserverAuthority } from '../services/observer-assembly.js'
import { createObserverBackend } from '../services/observer-backend.js'
import { createObserverOriginState } from '../services/observer-origin-state.js'
import {
  createHostObserverAdmission,
  createHostObserverPolicyCurrent,
} from '../services/observer-policy-current.js'
import { createObserverSourceCurrent } from '../services/observer-source-current.js'
import { createSessionTasks } from '../sessions/session-tasks.js'
import type { createCapabilities } from './capabilities.js'
import type { AssemblyContext } from './context.js'
import type { createEcosystemContexts } from './ecosystem-context.js'
import type { createKernel } from './kernel-stage.js'
import type { RuntimeTargetHost } from './runtime-target.js'

/**
 * Once the kernel exists: the observability feed and the composition tool-call policy.
 */
export async function startKernelHooks(
  ctx: AssemblyContext,
  input: Readonly<{
    kernel: Kernel
    kernelStage: Awaited<ReturnType<typeof createKernel>>
    capabilities: ReturnType<typeof createCapabilities>
    ecosystem: ReturnType<typeof createEcosystemContexts>
    runtimeTarget: RuntimeTargetHost
  }>,
) {
  const { deps, rollback, env } = ctx
  const { kernel, kernelStage, capabilities, ecosystem, runtimeTarget } = input
  const { extensionSessions, compositionLease } = kernelStage
  const { compositionForPreset, sessionCapabilities } = capabilities
  const dataDir = ctx.dataDir
  const home = deps.homeDir ?? dirname(dirname(deps.profileDir))
  const originState = createObserverOriginState()
  const sourceCurrent = createObserverSourceCurrent(kernel, ctx.abort.signal, originState)
  // The owner binds Observer policy to the canonical store; a named selection counts only when the
  // trusted composer says it is that store (a runtime generation names the default explicitly).
  const persistence = ctx.profile.persistence
  const physicalPolicy =
    deps.observer && (persistence === undefined || deps.observer.canonicalPersistence?.(persistence) === true)
      ? createObserverPolicyCurrent({
          home,
          profile: ctx.profile.name,
          persistence: join(dataDir, 'sessions.db'),
          privateRoot: deps.observer.privateRoot,
          canonical: jcs,
        })
      : undefined
  const policyCurrent = physicalPolicy ? createHostObserverPolicyCurrent(physicalPolicy) : undefined
  // Off by default: a new session is admitted only while the owner has a channel enabled.
  const admission = createHostObserverAdmission(physicalPolicy)
  const notify = deps.observer?.notify
  const observerNotify = notify && ((key: string) => admission.observing() && notify(key))
  const observabilityHost = runtimeTarget.extensionServices.current
  const observabilityFeed = observabilityHost
    ? await startObservabilityFeed({
        providers: runtimeTarget.pluginTree.root.providers,
        sourceCurrent,
        ...(policyCurrent ? { policyCurrent } : {}),
        host: observabilityHost,
        home,
        kernel,
        profileHash: ctx.profile.hash,
        ...(observerNotify ? { notify: observerNotify } : {}),
        ...(deps.observer?.canonicalExport ? { canonicalExport: deps.observer.canonicalExport } : {}),
        ...(deps.observer?.finishCanonicalExport
          ? { finishCanonicalExport: deps.observer.finishCanonicalExport }
          : {}),
        dataDir,
        profileDir: deps.profileDir,
        ...(ctx.profile.adapters.secrets.path ? { secretsDir: ctx.profile.adapters.secrets.path } : {}),
        ...(deps.observer ? { privateRoots: [deps.observer.privateRoot] } : {}),
        ...(deps.sessionGeneration ? { sessionGeneration: deps.sessionGeneration } : {}),
      })
    : undefined
  const deliver: Parameters<typeof createObserverBackend>[0]['deliver'] | undefined =
    observabilityFeed?.deliver
  const backend = createObserverBackend({
    signal: ctx.abort.signal,
    raw: input.kernelStage.rawObserver,
    root: input.kernelStage.observerRoot,
    child: input.kernelStage.observerChild,
    originChild: input.kernelStage.observerOriginChild,
    sourceCurrent,
    ...(observabilityFeed
      ? { prepareOtlp: observabilityFeed.prepare, prepareLocalOtlp: observabilityFeed.prepareLocal }
      : {}),
    kernel,
    home,
    dataDir,
    profileDir: deps.profileDir,
    options: deps.observer,
    ...(ctx.profile.adapters.secrets.path ? { secretsDir: ctx.profile.adapters.secrets.path } : {}),
    deliver: (id, events, privacy, signal, metadata) =>
      deliver?.(id, events, privacy, signal, metadata) ?? Promise.resolve(),
  })
  const observability = undefined
  const observeSession = observabilityFeed?.observeSession ?? (() => () => undefined)
  if (observabilityFeed?.stop) rollback.push('observability-hooks', observabilityFeed.stop)
  if (ctx.profile.composition) {
    assertCompositionCompatible(compositionForPreset(), compositionForPreset(ctx.profile.presets.default))
    const stopPolicy = kernel.hooks.on(
      'tool_call',
      (payload, context) => {
        const session = kernel.sessions.get(context.session.key)
        if (!session) return { allow: false, reason: 'Composition session is unavailable.' }
        const args =
          payload.args && typeof payload.args === 'object' && !Array.isArray(payload.args) ? payload.args : {}
        const mcpServer =
          ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'].includes(payload.name) &&
          typeof args.server === 'string'
            ? args.server
            : undefined
        const capabilities = sessionCapabilities(session.key, undefined, {
          name: payload.name,
          readOnly: payload.meta.isReadOnly === true,
          ...(mcpServer ? { mcpServer } : {}),
        })
        return capabilityEnabled(capabilities.tools, payload.name) &&
          capabilities.resourceRequest?.enabled !== false
          ? { allow: true }
          : { allow: false, reason: 'Tool denied by the selected composition policy.' }
      },
      { source: 'agnes/composition', trust: 'builtin', hookRank: 0 },
    )
    rollback.push('composition-policy', () => {
      stopPolicy()
      compositionLease?.revoke('host closed')
    })
  }
  ecosystem.sessionTasks.current = createSessionTasks((ref) => extensionSessions.resolve(ref))
  const observerCommand = assembleObserverAuthority(
    kernel,
    deps.observer
      ? {
          ...deps.observer,
          originState,
          source: backend.source,
          integrityAt: backend.source.integrityAt,
          localSourceSupported: !!input.kernelStage.rawObserver,
          localAdmission: admission.observing,
        }
      : undefined,
    ctx.abort.signal,
    env,
  )
  kernelStage.observerAdmission.current = observerCommand.initializeLocal
  // Each open decides once from a fresh read; its local admission follows that same answer.
  kernelStage.observerOrigin.admits = admission.admits
  kernelStage.observerOrigin.current = observerCommand.origin
  return {
    /** What this stage publishes on Assembled: session observation, then the Observer ports. */
    published: {
      observeSession,
      observerBackend: backend.command,
      observerCommand,
      ...(observability ? { observability } : {}),
    },
  }
}
