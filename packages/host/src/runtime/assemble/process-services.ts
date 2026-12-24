import { basename, dirname } from 'node:path'
import { hasChildControl, recoverCreatingChildAttempts } from '@agnes/core'
import type { BillingSeam } from '@agnes/extension-api/seams'
import { ownHomes, ownStateRoots, privateStateRoots } from '@agnes/host-common/paths'
import {
  createHostLockedPackageMutationRuntime,
  type HostLockedPackageMutationRuntime,
} from '@agnes/host-computer-use/computer-use/locked-package-mutation-runtime'
import { ProfileActivations } from '@agnes/host-extensions/profile/activation'
import {
  type ChannelAuthManager,
  type ChannelAuthProviderEntry,
  createChannelAuthManager,
} from '@agnes/host-extensions/profile/channel-auth'
import { ChannelTargets } from '@agnes/host-extensions/profile/channel-targets'
import { ProfileManagedResources } from '@agnes/host-extensions/profile/managed'
import { managedProcessGone, managedProcessOwner } from '@agnes/host-extensions/profile/managed-owner'
import type { SessionChannelHub } from '@agnes/host-extensions/profile/session-channel-hub'
import { ProfileStreams } from '@agnes/host-extensions/profile/streams'
import { ProfileWakeBindings } from '@agnes/host-extensions/profile/wakes'
import { createCredentialStore } from '@agnes/host-infrastructure/adapters/credential-store'
import { resolveFileSecretsDirectory } from '@agnes/host-infrastructure/adapters/file-secrets-dir'
import { createPlatform } from '@agnes/host-infrastructure/adapters/platform'
import { createSessionGitWorktreeService } from '@agnes/host-infrastructure/git-worktrees'
import type { WindowsAclExecution } from '@agnes/host-infrastructure/windows-acl/execution'
import { createWindowsAclExecution } from '@agnes/host-infrastructure/windows-acl/host-platform'
import type { SandboxProviderSlot } from '@agnes/host-providers/adapters/sandbox-providers'
import { SessionEnvironmentStore } from '@agnes/host-providers/profile/session-environment'
import { RELEASE_DEFAULTS } from '@agnes/package-manager'
import { type JsonValue, sha256Hex } from '@agnes/protocol'
import { type AdapterBundle, openAdapters } from '../adapters/index.js'
import { packageStillTrusted } from '../packages-authority.js'
import { channelAuthCredentialStages } from './channel-auth-credentials.js'
import { type AssemblyContext, Late } from './context.js'
import type { PackageSet } from './packages.js'
import { PluginModelUsage } from './plugin-model-usage.js'
import { createPluginModels, type PluginModels } from './plugin-models.js'
import { createProcessSessionChannelHub } from './session-channel-hub.js'

/**
 * Process scope: what is opened against the host's own storage, platform and secrets, and is
 * therefore the same for every generation of one deployment (generation compatibility pins the
 * adapter configuration). A generation container still opens its own today, because the sandbox
 * dispatch slot below is filled from that container's plugin tree; see the HOSTX report.
 */
export type ProcessServices = Readonly<{
  channelDirectory: Map<string, () => import('@agnes/protocol').JsonValue>
  channelAuthProviders: Map<string, () => ChannelAuthProviderEntry>
  channelAuth: ChannelAuthManager
  /** Background model calls of managed services; bound once the models are assembled. */
  pluginModels: PluginModels
  /** The deployment's billing, for calls that belong to no session. */
  billing: Late<BillingSeam>
  /** Pairings of channel chats to managed services; one per profile in this process. */
  channelTargets: ChannelTargets
  /** Host-owned session channel tool hub exposing opt-in read/post tools per session. */
  sessionChannelHub: SessionChannelHub
  profileManaged: ProfileManagedResources
  profileStreams: ProfileStreams
  profileWakes: ProfileWakeBindings
  profileActivations: ProfileActivations
  adapters: AdapterBundle
  /** The sandbox provider registry of the tree that is current, filled in by the runtime-target stage. */
  sandboxProviderSlot: SandboxProviderSlot
  /** Set once the Skill generation exists; the fs fence asks through it on every read. */
  skillReadRoots: { current: (sessionKey?: string) => readonly string[] }
  gitWorktrees: ReturnType<typeof createSessionGitWorktreeService>
  lockedPackageMutations: HostLockedPackageMutationRuntime
  secrets(ref: string): string
  /** The OS this process runs on, which a remote adapter's platform may differ from. */
  nativePlatform: ReturnType<typeof createPlatform>['os']
  /** Trusted Windows write-restriction facade; only a local Windows Host with the Job runner has one. */
  windowsAcl?: WindowsAclExecution
}>

/**
 * The Windows execution authority of a local Windows Host that runs commands under owned Jobs.
 * Without it, a Windows policy that opted into the partial contract is refused, never run raw.
 */
async function openWindowsAcl(
  ctx: AssemblyContext,
  adapters: AdapterBundle,
): Promise<WindowsAclExecution | undefined> {
  const localAppData = ctx.env.LOCALAPPDATA
  if (
    adapters.platform.os !== 'win32' ||
    adapters.transport ||
    !adapters.windowsNodeExecutable ||
    !localAppData
  )
    return undefined
  return createWindowsAclExecution({
    localAppData,
    privateRoots: privateStateRoots({
      home: dirname(dirname(ctx.deps.profileDir)),
      dataDir: ctx.dataDir,
      profileDir: ctx.deps.profileDir,
      ...(ctx.profile.adapters?.secrets.path ? { secretsDir: ctx.profile.adapters.secrets.path } : {}),
    }),
    localProviderId: RELEASE_DEFAULTS.sandboxProvider,
    pid: process.pid,
    nodeExecutable: adapters.windowsNodeExecutable,
  })
}

function openChannelAuth(
  ctx: AssemblyContext,
  adapters: AdapterBundle,
  providers: ReadonlyMap<string, () => ChannelAuthProviderEntry>,
): ChannelAuthManager {
  const secretsConfig = ctx.profile.adapters.secrets
  const secretsDir =
    secretsConfig.kind === 'file'
      ? resolveFileSecretsDirectory({ path: secretsConfig.path, dataDir: ctx.dataDir })
      : undefined
  const store =
    secretsDir && basename(secretsDir) === 'secrets'
      ? createCredentialStore({ root: dirname(secretsDir) })
      : undefined
  return createChannelAuthManager({
    providers,
    ...(store && secretsDir
      ? {
          writeSecret: (ref, value) => store.putApiKey(ref, value),
          removeSecret: (ref) => store.remove(ref),
          credentialStages: channelAuthCredentialStages({
            metadata: adapters.storage.metadata,
            profile: ctx.profile.name,
            storeIdentity: sha256Hex(secretsDir),
            remove: (ref, admission) => store.remove(ref, admission),
            log: ctx.deps.log,
            clock: Date.now,
          }),
        }
      : {}),
    log: ctx.deps.log,
  })
}

/**
 * Step `adapters` - the fs fence opens on the bootstrap policy (workspace allow plus the
 * host-integrity hard denies), which is what trusted seam factories run against. The sandbox
 * seam's full policy replaces it after step 5, in one binding, before anything else is built.
 */
export async function openProcessServices(ctx: AssemblyContext, pkgs: PackageSet): Promise<ProcessServices> {
  const { deps, dataDir, workspaceRoot, rollback, clock, workspaceInvocationFor } = ctx
  const { modules } = pkgs
  const backend = deps.platform ? { platform: deps.platform } : {}
  const sandboxProviderSlot: SandboxProviderSlot = {}
  const skillReadRoots = { current: (_sessionKey?: string): readonly string[] => [] }
  const sessionEnvironments = new SessionEnvironmentStore(deps.profileDir)
  const adapters = await openAdapters(ctx.profile, {
    dataDir,
    skillReadRoots: (sessionKey) => skillReadRoots.current(sessionKey),
    fullAccessReadOnlyRoots: () =>
      ownStateRoots({
        profileDir: deps.profileDir,
        dataDir,
        secretsDir: ctx.profile.adapters.secrets.path,
      }),
    configHomes: () => ownHomes({ profileDir: deps.profileDir, dataDir }),
    sessionEnvironment: (sessionKey) => sessionEnvironments.read(sessionKey),
    modules,
    signal: ctx.abort.signal,
    workspaceRoot,
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.windowsNodeExecutable !== undefined
      ? { windowsNodeExecutable: deps.windowsNodeExecutable }
      : {}),
    sandboxDispatch: sandboxProviderSlot,
    ...backend,
  })
  let windowsAcl: WindowsAclExecution | undefined
  rollback.push('adapters', async () => {
    try {
      await adapters.close()
    } finally {
      // The Windows leases close only once the processes they launched are gone, which closing the
      // adapters ensures; the runtimes released theirs already when the workspace table closed.
      await windowsAcl?.dispose()
    }
  })
  const gitWorktrees = createSessionGitWorktreeService({
    workspaceInvocationFor,
    dataDir,
    remote: adapters.transport !== undefined,
    signal: ctx.abort.signal,
  })
  if (hasChildControl(adapters.storage)) {
    const now = clock()
    await recoverCreatingChildAttempts(adapters.storage, { staleBefore: now, now })
  }
  const lockedPackageMutations = await createHostLockedPackageMutationRuntime(
    adapters.storage,
    deps.lockedPackageMutations,
  )
  rollback.push('computer-use-locked-package-mutations', () => lockedPackageMutations.close())
  const secrets = (ref: string): string => adapters.secrets.resolve(ref)
  const nativePlatform = createPlatform().os
  windowsAcl = await openWindowsAcl(ctx, adapters)
  const profileActivations = new ProfileActivations(
    adapters.storage.metadata.namespace('@agnes/host', `activation:${ctx.profile.name}`),
    `${dataDir}/profile:${ctx.profile.name}`,
  )
  const channelTargets = ChannelTargets.retain(`${dataDir}/profile:${ctx.profile.name}`, () =>
    adapters.storage.metadata.namespace('host:channel-targets', `profile:${ctx.profile.name}`),
  )
  rollback.push('channel-targets', () => channelTargets.release())
  const billing = new Late<BillingSeam>('billing')
  const pluginModels = createPluginModels({
    usage: new PluginModelUsage({
      store: adapters.storage.metadata.namespace('@agnes/host', `plugin-models:${ctx.profile.name}`),
      clock,
      processOwner: async (): Promise<JsonValue> => managedProcessOwner(process.pid),
      processGone: (owner) => managedProcessGone(owner),
      bill: (row) => billing.get().record(row),
      warn: (message, error) => deps.log.warn(message, { error: String(error) }),
    }),
    trusted: (packageId, integrity) =>
      packageStillTrusted({
        packageId,
        integrity,
        profileDir: deps.profileDir,
        profile: ctx.profile.name,
        agnesVersion: deps.agnesVersion ?? '0.0.0',
      }),
    clock,
  })
  const profileManaged = new ProfileManagedResources(
    `${dataDir}/profile:${ctx.profile.name}`,
    deps.boundWakes ??
      (() => ({
        async enqueue() {
          throw new Error('Bound wakes unavailable')
        },
        async read() {
          throw new Error('Bound wakes unavailable')
        },
      })),
    (owner, integrity, revision) => {
      try {
        return profileActivations.require(owner, integrity, undefined, revision)
      } catch {
        return false
      }
    },
    undefined,
    deps.managedSessions,
    channelTargets.targets,
    pluginModels.factory,
  )
  rollback.push('profile-managed', () => profileManaged.close())
  const channelDirectory = new Map<string, () => import('@agnes/protocol').JsonValue>()
  const sessionChannelHub = createProcessSessionChannelHub(profileManaged)
  const channelAuthProviders = new Map<string, () => ChannelAuthProviderEntry>()
  const channelAuth = openChannelAuth(ctx, adapters, channelAuthProviders)
  rollback.push('channel-auth', () => channelAuth.close())
  return {
    channelDirectory,
    channelAuthProviders,
    channelAuth,
    channelTargets: channelTargets.targets,
    sessionChannelHub,
    profileManaged,
    pluginModels,
    billing,
    profileStreams: new ProfileStreams(ctx.profile.name, profileActivations),
    profileActivations,
    profileWakes: new ProfileWakeBindings(
      adapters.storage.metadata.namespace('@agnes/host', `wake:${ctx.profile.name}`),
      profileActivations,
    ),
    adapters,
    sandboxProviderSlot,
    skillReadRoots,
    gitWorktrees,
    lockedPackageMutations,
    secrets,
    nativePlatform,
    ...(windowsAcl ? { windowsAcl } : {}),
  }
}
