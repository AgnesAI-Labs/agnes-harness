import type { KernelOptions, Provider, SandboxSeam } from '@agnes/core'
import type { Logger } from '@agnes/extension-api'
import type { TrajectoryAssemblyOptions } from '@agnes/host-artifacts/trajectory-contract'
import type { ResolvedComposition } from '@agnes/host-common/profile/composition'
import type { ResolvedPackage, ResolvedProfile } from '@agnes/host-common/profile/types'
import type { PackageLoader } from '@agnes/host-extensions/assemble/packages'
import type { ExtensionActivationBarrier } from '@agnes/host-extensions/ext-host/activation-barrier'
import type { ExtensionIsolationServices } from '@agnes/host-extensions/ext-host/extension-isolation-selector'
import type { ExtensionIsolationOptions } from '@agnes/host-extensions/ext-host/hooks-isolation-assembly'
import type { ServiceAuthority } from '@agnes/host-extensions/ext-host/service-invocation'
import type { SkillRuntimeInput } from '@agnes/host-extensions/resources/skills'
import type { AuditSink } from '@agnes/host-infrastructure/audit'
import type { WorkspaceInvocationResolver } from '@agnes/host-infrastructure/workspace-invocation-resolver'
import type { OrdinaryPluginLayers } from '@agnes/host-providers/assemble/ordinary-rows'
import type { ProviderBuildOptions } from '@agnes/host-providers/assemble/provider'
import type { RuntimePluginSnapshot } from '@agnes/package-manager'
import type { EntryRow, HostPluginImporterFactory, PackageSnapshotVerifier } from '@agnes/plugin-runtime/host'
import type { SkillCordisService } from '@agnes/resource-control-runtime'
import type { PlatformBackend, Prompter } from '../adapters/index.js'

export type HostPaths = { dataDir: string; profileDir: string; workspaceRoot: string; hostRoot: string }

/** boot: the worker's base Host; session/migration: a session's own composition; generation: a new
 * plugin generation replacing a running one. */
export type AssemblyCause = Readonly<{
  reason: 'boot' | 'session' | 'migration' | 'generation'
  /** The session whose composition this Host serves, when one asked for it. */
  session?: string
  /** The composition hash this Host serves. */
  composition?: string
}>

export type AssembleDeps = HostPaths &
  TrajectoryAssemblyOptions & {
    nativeAction?: (
      origin: import('@agnes/plugin-runtime/host').RowOrigin,
      authority: { integrity: string; current(): boolean },
    ) =>
      | {
          review: import('@agnes/core').ActionReviewPort
          lifecycle: NonNullable<import('@agnes/extension-api').ProfileManagedInit['nativeActionLifecycle']>
        }
      | undefined
    childRoles?: KernelOptions['childRoles']
    referenceLimits?: Partial<import('@agnes/extension-api').ReferenceLimits>
    homeDir?: string
    /** Commit the running build was made from, recorded in each session's first row. */
    buildCommit?: string
    /** Daemon-owned channel bridge; absent embedders refuse channel activation. */
    channelInteractions?: import('@agnes/host-extensions/profile/channel-runtime').ChannelInteractionsFactory
    channelRuntime?: import('@agnes/host-extensions/profile/channel-runtime').ChannelRuntimeFactory
    /** Daemon-owned owner client for release-granted bundled applications; absent embedders refuse it. */
    bundledAppClient?: import('@agnes/host-extensions/profile/bundled-app').BundledAppClientFactory
    loader: PackageLoader
    packageDirs?: Map<string, string>
    extensionLoader?: { import(file: string): Promise<Record<string, unknown>> }
    audit: AuditSink
    log: Logger
    prompter?: Prompter
    /**
     * Whoever started this Host wants its background jobs to go on without it: closing a session
     * lets go of every job that can outlive the Host instead of stopping it.
     */
    keepJobsOnClose?: boolean
    /** Core's `allowBulkDelete`: with nobody to ask, a bulk deletion under full access runs. */
    allowBulkDelete?: boolean
    signal?: AbortSignal
    clock?: () => number
    /** Advisory invalidation after a durable profile decision change. */
    decisionsChanged?: (detail: { profile: string; principal: { id: string; org: string } }) => void
    netFetch?: KernelOptions['netFetch']
    /** Host-owned lookup of the currently published runtime for already-open Core sessions. */
    currentRuntime?: KernelOptions['currentRuntime']
    /** Host-private builtin row identities to fit before a restored generation starts. */
    generationBuiltinRows?: readonly Readonly<EntryRow>[]
    searchProvider?: import('@agnes/extension-api').SearchProvider
    /** One publication shared by the deployment's composition and generation assemblies. */
    mediaPublication?: import('../media/media-tools.js').MediaPublication
    mediaProvider?: import('@agnes/extension-api').MediaGenerationPort
    publicFetch?: KernelOptions['publicFetch']
    seamTimeoutMs?: number
    /** Test override for the Host-built sandbox shell, so fixtures do not spawn real commands. */
    sandboxSeam?: SandboxSeam
    platform?: PlatformBackend
    /** Trusted Node runtime for Windows process brokers when the host runs inside SEA. */
    windowsNodeExecutable?: string
    crashAt?: string
    /**
     * Why this Host is being assembled. Written only to the host.assembling and host.ready audit
     * rows, so a diagnostics bundle shows what keeps rebuilding Hosts; it changes no behaviour.
     */
    assemblyCause?: AssemblyCause
    providerFactory?: (p: ResolvedProfile, opts: ProviderBuildOptions) => Provider
    /**
     * Session workers may assemble without provider.routes so plugin apply can boot. CLI print/TUI
     * omit this and still fail closed at materializeRoutes.
     */
    allowUnresolvedProvider?: boolean
    /** Host-only cold recovery: fit current models before the ledger restores its recorded selection. */
    retainedModelBootstrap?: boolean
    /** Worker boot gate only: archive the first accepted target, not the temporary assembly tree. */
    deferInitialGeneration?: boolean
    /** Package-backed ordinary plugin importer; receives only a restricted third-party factory. */
    pluginImporter?: HostPluginImporterFactory
    /** Host-owned authority for installed immutable package snapshots. */
    pluginSnapshots?: PackageSnapshotVerifier
    /** PackageManager-owned immutable snapshots selected for this Host generation. */
    runtimePluginSnapshots?: readonly Readonly<RuntimePluginSnapshot>[]
    /**
     * Generation-owned verified package entry for a selected snapshot, read when a row asks for an
     * optional host grant. It follows in-place publications, so a package enabled or updated after
     * this container was built is checked as a fresh container would check it. Absent: boot profile.
     */
    generationPackage?: (packageId: string, snapshotId: string) => ResolvedPackage | undefined
    /** Maximum simultaneous independent prepares, from 1 to 4. Does not parallelize activation. */
    runtimePrepareConcurrency?: number
    /**
     * Host-reviewed immutable snapshots whose module evaluation has no shared side effects.
     * Package manifests cannot grant this eligibility. Unknown or interconnected sources stay serial.
     */
    runtimePrepareIndependent?: readonly Readonly<{ packageId: string; snapshotId: string }>[]
    /** Complete immutable snapshot catalogue available to later RuntimeTarget candidates. */
    runtimePluginCatalogue?: readonly Readonly<RuntimePluginSnapshot>[]
    /** Installed snapshots re-read before each target is applied, so a package trusted after boot can load. */
    runtimePluginSources?: () => Promise<readonly Readonly<RuntimePluginSnapshot>[]>
    /** Compiled durable selection; runtime reads never re-apply admission defaults. */
    compositionPin?: ResolvedComposition
    /** Identity of the composition binding's profile, before a generation fits its deployment. */
    compositionProfileHash?: string | undefined
    /** Host-private immutable code generation inherited by loop-created children. */
    sessionGeneration?: (sessionKey: string) => string | undefined
    /** Host-private durable generation binding, also reached by Core-created children. */
    onGenerationSessionBinding?: (sessionKey: string) => void
    /** Host-private notice that a session's capability inputs changed outside its registries (discovered resources). */
    onCapabilityInputChanged?: (sessionKey: string) => void
    onGenerationBasePackages?: (packageIds: readonly string[]) => void
    developmentPluginDirectories?: ReadonlyMap<string, string>
    restoreGenerationExtension?: (
      input: NonNullable<import('@agnes/host-extensions/assemble/ext-rows').DynamicExtension['generation']>,
    ) =>
      | Promise<import('@agnes/host-extensions/assemble/ext-rows').DynamicExtension>
      | import('@agnes/host-extensions/assemble/ext-rows').DynamicExtension
    /** How long one row may take to mount before the delivery is failed. Defaults to 30 seconds. */
    ordinaryStartTimeoutMs?: number
    /** Packages whose legacy extensions are restored by the worker activation pipeline. */
    managedExtensionPackageIds?: readonly string[]
    /** Static deployment/user/workspace config layers compiled by the sole ordinary-row builder. */
    ordinaryPluginLayers?: OrdinaryPluginLayers
    env?: NodeJS.ProcessEnv
    extensionIsolation?: ExtensionIsolationOptions
    extensionIsolationServices?: ExtensionIsolationServices
    profileAuthorityPublication?: 'current' | 'retained'
    serviceAuthority?: ServiceAuthority
    /** Trusted deployment coordinator boundary; never exposed to extension code. */
    activationBarrier?: ExtensionActivationBarrier
    /** Host-private per-session workspace invocation lookup. Direct assemble() tests may omit it. */
    workspaceInvocationFor?: WorkspaceInvocationResolver
    /** Exact active session policy; installation fails closed when unavailable. */
    workspacePolicyDigestFor?: (sessionKey: string) => string | undefined
    /** Host-local resolved Skill snapshot. The daemon supplies it; PackageManager never does. */
    skillResources?: SkillRuntimeInput
    /** Request-only daemon bridge. Never a resource-admin client or authority. */
    scheduling?: import('@agnes/extension-api').SchedulingBridge
    boundWakes?: (owner: string, integrity: string) => import('@agnes/extension-api').BoundWakes
    /** Plugin-managed sessions; the daemon rechecks the row and owns every session fact. */
    managedSessions?: import('@agnes/host-extensions/profile/managed-sessions').ManagedSessionsFactory
    mcpManage?: import('@agnes/host-extensions/resources/mcp-manage-port').McpManageBridge
    pluginManage?: import('@agnes/host-extensions/resources/plugin-manage-port').PluginManageBridge
    skillInstall?: import('@agnes/host-extensions/resources/skill-install-port').SkillInstallBridge
    /**
     * Request-only daemon bridge for saved skills: one installer request for a session, answered by
     * the process that holds resource control. Absent: skill entries are not saved to the workspace.
     */
    refinementSave?: import('../refinement/skill-sender.js').RefinementSaveTransport
    /**
     * Cordis contribution port for the same registry that produced `skillResources`.
     * Plugins call it during apply; consumers keep using `skillResources`.
     */
    skillContribution?: SkillCordisService
    /**
     * Trusted Host-owned media composition. The caller must supply explicit, reviewed byte/pixel
     * limits; Host deliberately has no product defaults until production evidence freezes them. Omission
     * preserves the legacy text-only path, and cannot mint auxiliary-vision admission.
     */
    requestMedia?: KernelOptions['requestMedia']
  }
