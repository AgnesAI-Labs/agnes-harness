import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import type { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { CompositeTargetStore } from '@agnes/daemon-foundation/storage/composite-target-store'
import { safeAuthoringDiagnostics } from '@agnes/error-sanitization'
import { parseSemver, type Semver } from '@agnes/extension-api'
import type { AdditiveServiceAdmission } from '@agnes/host'
import type {
  AuthoringTestRunner,
  CatalogRead,
  InstalledInventory,
  InstalledPackage,
  PackageManager,
  PackageSource,
} from '@agnes/package-manager'
import { AuthoringCandidates, parseSource, publicPluginFailureReason } from '@agnes/package-manager'
import { decodeRuntimeTargetArtifact, type RuntimeTargetArtifact } from '@agnes/plugin-runtime/host'
import {
  type AuthoringCandidate,
  type AuthoringFile,
  type AuthoringWriteParams,
  automaticPermissionDecision,
  type ClientModuleEffectCallParams,
  type ClientModuleHandoffParams,
  type ClientModuleReadParams,
  type ClientModuleServiceCallParams,
  type FrontendPublicationOwnerResult,
  jcs,
  PACKAGE_ADMIN_METHODS,
  PACKAGE_DOCS_FEATURE,
  type PackageAdminError,
  type PackageAdminMethodName,
  type PackageCatalogDescriptor,
  type PackageCatalogListParams,
  type PackageCatalogPage,
  type PackageDocsGetParams,
  type PackageInstalledDescriptor,
  type PackageListResult,
  type PackageOperation,
  type PackageOperationReceipt,
  type PackagePreview,
  type PluginGenerationStatus,
  pluginFailureHelp,
  type RuntimePinDescriptor,
  type RuntimePinReleaseResult,
  rpcError,
  type SkinReadParams,
  type SkinSelectParams,
  validatePackageAdminCall,
  validatePackageAdminData,
} from '@agnes/protocol'
import { activeWebSnapshotLocator } from '../package-actual-identity.js'
import { classifyPackageContributions } from '../package-readiness.js'
import { pluginTreeActual, pluginTreeList } from '../plugin-tree-surface.js'
import { AdditiveUi } from './additive-ui.js'
import { type Applications, createApplications } from './applications.js'
import { createAuthoringTestRunner, runAuthoringTests } from './authoring-tests.js'
import { queryCatalog, sortCatalog } from './catalog-query.js'
import {
  type ClientModuleRegistry,
  type ClientModulesChanged,
  type ClientModuleRegistryOptions,
  createClientModuleRegistry,
  defaultClientModuleSnapshotDirectory,
} from './client-modules.js'
import {
  type CommunitySnapshot,
  projectCatalogCollections,
  projectCommunitySnapshot,
} from './community-catalog.js'
import {
  assertDependentBaselines,
  dependentUpdatesApplied,
  reviewedUpdateOptions,
} from './dependent-updates.js'
import { frontendPublicationOwner } from './frontend-publication-owner.js'
import {
  type AdminMcpReader,
  type ConfiguredMcpReader,
  readMcpFacts,
  withAdminLayer,
  withMcpRequirements,
} from './mcp-requirements.js'
import { metadataView } from './metadata-view.js'
import { failureHelp, operationError, removalRefusal } from './operation-error.js'
import {
  type PackageOperationKind,
  type PackageOperationRecovery,
  legacyPackageContributions,
  type PackageOperationStore,
  packageOperationTerminal,
  type StoredPackageOperation,
  withOperationState,
} from './operations.js'
import { optionalBundled, packageOrigin } from './package-origin.js'
import {
  type PackageAdminAuthority,
  type PackageAdminAuthorityResolver,
  requirePackageAdmin,
  requirePackageAdminPermissions,
} from './permissions.js'
import {
  type AdditiveClientServiceProof, type ClientEffectDispatch, type ClientServiceDispatch, PackageClientModules,
  type AdditiveStreamProjection, type AdditiveStreamSelector,
  type ClientModuleHandoffAdmission, type ClientModuleHandoffDispatch, type ClientModuleHandoffRequest,
} from './package-client-modules.js'
import { PluginConfiguration } from './plugin-config.js'
import { projectPluginUiEntries } from './plugin-ui-entries.js'
import { projectPluginPrimaryStatus, projectPluginReadStatus } from './primary-status.js'
import type { PackageProfileDirectory } from './project.js'
import { publicationAdmission, publicationMetadata } from './publication-admission.js'
import { packageReadOperation, readPackageDocs } from './read-operation.js'
import { Skins } from './skins.js'
import { packageSourceFailure } from './source-failure.js'
import { type TrustParams, trustAndRefresh } from './trust-workspace.js'

export type PackageActivationActual = PackageInstalledDescriptor['actual']
export type PackageActivationObservation = Readonly<{
  actual: PackageActivationActual
  actualVersion?: string
  actualIntegrity?: string
  actualReason?: string
  cleanupPending?: boolean
  /** True only when the host reports sessions still bound to an older generation. */
  draining?: boolean
}>

/**
 * CompositeTargetStore owns runtime reconciliation. PackageAdmin invokes this narrow hook only
 * after PackageManager has committed desired state; the adapter cannot write locks or bypass the
 * package manager's lifecycle checks.
 */
export type PackageActivationAdapter = Readonly<{
  /** Whether nothing of the package runs or is about to. Absent means the adapter cannot tell. */
  generations?(profile: string): Promise<PluginGenerationStatus>
  publicationStatus?(profile: string): Promise<import('@agnes/protocol').PluginPublicationStatusResult>
  /** Coordinator checks authenticated ownership and excludes admission before changing the pin. */
  migrateSession?(
    profile: string,
    sessionId: string,
    principalId: string,
    options?: { repin?: readonly string[] },
  ): Promise<import('@agnes/protocol').SessionGenerationMigrationResult>
  stopped?(profile: string, packageId: string): Promise<boolean>
  actual(
    profile: string,
    packageId: string,
  ): Promise<PackageActivationActual | PackageActivationObservation | undefined>
  /** Remove dormant target references and active pins before PackageManager's hard removal gate. */
  prepareRemoval?(profile: string, packageId: string): Promise<void>
  reconcile(input: {
    profile: string
    packageId: string
    packageIds?: readonly string[]
    operationId: string
    operation: 'enable' | 'disable' | 'update' | 'rollback' | 'remove'
    signal: AbortSignal
    admission?: import('@agnes/protocol').PermissionEffectAdmission
  }): Promise<PackageActivationObservation & { error?: PackageAdminError }>
}>

export type RuntimePinReleaseOutcome = RuntimePinReleaseResult['outcome']

/**
 * Orphan-pin recovery lane, parallel to PackageActivationAdapter: read-only inspect plus an
 * explicit, re-verified release. Never auto-triggered; every call is an operator action.
 */
export type RuntimePinsAdapter = Readonly<{
  inspect(
    profile: string,
  ): Promise<{ orphans: readonly RuntimePinDescriptor[] } | { error: PackageAdminError }>
  release(
    profile: string,
    pinIds: readonly string[],
  ): Promise<{ results: readonly RuntimePinReleaseResult[] } | { error: PackageAdminError }>
}>

export type PackageAdminService = Readonly<{
  features?: readonly string[]
  candidateForCommand?(
    profile: string,
    commandId: string,
    authority: PackageAdminAuthority | undefined,
  ): Promise<AuthoringCandidate | null>
  candidateEvidence?(
    profile: string,
    candidateId: string,
    authority: PackageAdminAuthority | undefined,
  ): Promise<AuthoringCandidate>
  call(
    method: PackageAdminMethodName,
    params: unknown,
    authority: PackageAdminAuthority | undefined,
    signal?: AbortSignal,
  ): Promise<unknown>
  recover(): Promise<void>
  rebuildClientModules(profile: string): Promise<void>
  subscribe(listener: (operation: PackageOperation) => void): () => void
  authorizeAdditiveClient?(input: AdditiveClientServiceProof): Promise<AdditiveServiceAdmission>
  authorizeClientModuleHandoff?(request: ClientModuleHandoffRequest): Promise<ClientModuleHandoffAdmission>
  authorizeAdditiveStream?(
    input: AdditiveStreamSelector,
  ): Promise<AdditiveStreamProjection>
  subscribeClientModules(listener: (event: ClientModulesChanged) => void): () => void
  closeClientModules(): void
}>

type Catalog = Readonly<{
  read(input?: { offline?: boolean; signal?: AbortSignal }): Promise<CatalogRead>
}>
type EffectParams = Record<string, unknown> & { profile: string; clientId: string; commandId: string }
type OperationProgress = Readonly<{
  phase: 'fetching' | 'inspecting' | 'committing' | 'completed'
  percent: number
}>
type Applied = 'yes' | 'no' | 'unknown'

const kindByMethod: Partial<Record<PackageAdminMethodName, PackageOperationKind>> = {
  '_agnes/v1/packages.inspect': 'inspect',
  '_agnes/v1/packages.install': 'install',
  '_agnes/v1/packages.trust': 'trust',
  '_agnes/v1/packages.untrust': 'untrust',
  '_agnes/v1/packages.enable': 'enable',
  '_agnes/v1/packages.disable': 'disable',
  '_agnes/v1/packages.update': 'update',
  '_agnes/v1/packages.rollback': 'rollback',
  '_agnes/v1/packages.remove': 'remove',
}
const actuals = new Set<PackageActivationActual>([
  'not-running',
  'starting',
  'running',
  'failed',
  'restart-required',
  'unavailable',
])
const safeMessage: Record<PackageAdminError['code'], string> = {
  E_PACKAGE_PROVENANCE: 'Package provenance verification failed. Reinstall from a verified source.',
  E_PACKAGE_SOURCE_POLICY: 'The administrator policy does not allow this package source.',

  E_PACKAGE_SOURCE: 'The package source could not be accepted.',
  E_PACKAGE_INTEGRITY: 'Package data could not be verified.',
  E_PACKAGE_TRUST: 'The package does not meet the required trust policy.',
  E_PACKAGE_STATE: 'The package operation cannot run in the current state.',
  E_PACKAGE_BLOCKED: 'The package operation is blocked by active references or policy.',
  E_PACKAGE_PREVIEW_STALE: 'The preview no longer matches the package source.',
  E_PACKAGE_CANCELLED: 'The package operation was cancelled.',
  E_PACKAGE_BUSY: 'Another package operation is using this profile. Try again shortly.',
}
const safeWarningMessage = {
  'unverified-provenance': 'Package provenance has not been independently verified.',
  unlicensed: 'Package license information is unavailable.',
  'capability-change': 'The package requests capabilities that require review.',
  'runtime-support-change': 'The package runtime support changed.',
  'dependency-change': 'The package dependency set changed.',
  'service-grant-change': 'The package service grants changed.',
} as const

function effectPayload(method: PackageAdminMethodName, params: EffectParams): string {
  const { clientId: _clientId, commandId: _commandId, ...payload } = params
  return createHash('sha256').update(jcs({ method, payload }), 'utf8').digest('hex')
}

function receipt(operation: PackageOperation): PackageOperationReceipt {
  return { operationId: operation.operationId, profile: operation.profile }
}

function safeBlockers(input: unknown): PackageAdminError['blockers'] {
  const safeReference = (value: string): string =>
    /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/.test(value) && !/[A-Za-z0-9_-]{40,}/.test(value)
      ? value
      : 'redacted'
  if (!Array.isArray(input)) return []
  return input
    .filter((value) => validatePackageAdminData('PackageBlocker', value).ok)
    .map((value) => ({
      code: (value as { code: PackageAdminError['blockers'][number]['code'] }).code,
      references: (value as { references: string[] }).references.map(safeReference),
    }))
}

function safeWarnings(input: unknown): PackagePreview['warnings'] {
  if (!Array.isArray(input)) return []
  return input
    .filter((value) => validatePackageAdminData('PackageWarning', value).ok)
    .map((value) => {
      const code = (value as { code: keyof typeof safeWarningMessage }).code
      return { code, safeMessage: safeWarningMessage[code] }
    })
}

function packageError(error: unknown): PackageAdminError {
  const raw = error && typeof error === 'object' ? (error as Record<string, unknown>) : {}
  const code: PackageAdminError['code'] =
    typeof raw.code === 'string' && Object.hasOwn(safeMessage, raw.code)
      ? (raw.code as PackageAdminError['code'])
      : 'E_PACKAGE_STATE'
  const detail =
    raw.detail && typeof raw.detail === 'object' ? (raw.detail as Record<string, unknown>) : undefined
  const blockers = safeBlockers(
    detail?.blockers ??
      (detail?.reason === 'residue'
        ? [{ code: 'generation', references: ['live-extension-resources'] }]
        : []),
  )
  const sourceFailure = packageSourceFailure(code, detail?.reason)
  return {
    code,
    ...(sourceFailure ? { sourceFailure } : {}),
    safeMessage: safeMessage[code],
    blockers,
    diagnostics: safeAuthoringDiagnostics(detail?.diagnostics),
    ...failureHelp(blockers, detail, raw.message ?? code),
  }
}

function operationWithHelp(operation: PackageOperation): PackageOperation {
  const value = structuredClone(operation)
  if (value.error && !value.error.fixHint) {
    const help =
      value.installed?.failureHint && value.installed.failureDocs
        ? { fixHint: value.installed.failureHint, docsUrl: value.installed.failureDocs }
        : pluginFailureHelp(value.error.code)
    value.error = { ...value.error, ...help }
  }
  return value
}

function projectSource(value: unknown): PackageInstalledDescriptor['source'] {
  const checked = validatePackageAdminData('PackageSource', value)
  if (!checked.ok) throw rpcError('SEMANTIC_REJECTED', { reason: 'E_PACKAGE_STATE' })
  const source = checked.value as PackageInstalledDescriptor['source']
  try {
    const parsed = parseSource(source.ref)
    if (parsed.type !== source.type || parsed.ref !== source.ref) throw new Error('source changed')
  } catch {
    throw rpcError('SEMANTIC_REJECTED', { reason: 'E_PACKAGE_SOURCE' })
  }
  return structuredClone(source)
}

function normalizeObservation(
  value: PackageActivationActual | PackageActivationObservation | undefined,
): PackageActivationObservation | undefined {
  if (typeof value === 'string') return actuals.has(value) ? { actual: value } : undefined
  if (!value || !actuals.has(value.actual)) return undefined
  const reason =
    value.actualReason === undefined
      ? undefined
      : value.actual === 'failed'
        ? publicPluginFailureReason(value.actualReason)
        : 'Runtime state detail is available.'
  return {
    actual: value.actual,
    ...(value.actualVersion === undefined ? {} : { actualVersion: value.actualVersion }),
    ...(value.actualIntegrity === undefined ? {} : { actualIntegrity: value.actualIntegrity }),
    ...(reason === undefined ? {} : { actualReason: reason }),
    ...(value.cleanupPending === undefined ? {} : { cleanupPending: value.cleanupPending }),
    ...(value.draining === undefined ? {} : { draining: value.draining }),
  }
}

function projectPackage(
  row: InstalledPackage,
  observation: PackageActivationObservation,
): PackageInstalledDescriptor {
  const value: PackageInstalledDescriptor = {
    id: row.id,
    version: row.entry.version,
    source: projectSource(row.entry.source),
    integrity: row.entry.integrity,
    trusted: row.trusted,
    ...(row.entry.provenance ? { provenance: row.entry.provenance } : {}),
    ...(row.entry.agents ? { agents: row.entry.agents } : {}),
    ...(row.entry.application ? { application: row.entry.application } : {}),
    ...(row.provides === undefined ? {} : { provides: [...row.provides] }),
    desired: row.enabled ? 'enabled' : 'installed-disabled',
    // A pending local scan is not a restart requirement. The generation owner decides
    // whether the replacement is running, activating, failed, or genuinely needs a restart.
    actual: row.localFailure ? 'failed' : observation.actual,
    ...(observation.actualVersion === undefined ? {} : { actualVersion: observation.actualVersion }),
    ...(observation.actualIntegrity === undefined ? {} : { actualIntegrity: observation.actualIntegrity }),
    ...(row.localFailure
      ? { actualReason: row.localFailure }
      : observation.actualReason === undefined
        ? {}
        : { actualReason: observation.actualReason }),
    ...(observation.cleanupPending === undefined ? {} : { cleanupPending: observation.cleanupPending }),
    ...(observation.draining === undefined ? {} : { draining: observation.draining }),
    rollbackTarget: row.verifiedRollbackTarget
      ? {
          version: row.verifiedRollbackTarget.version,
          integrity: row.verifiedRollbackTarget.integrity,
          capabilityHash: row.verifiedRollbackTarget.capabilityHash,
        }
      : null,
    contributions: legacyPackageContributions(structuredClone([...row.contributions])),
    presentation: {
      ...structuredClone({ rows: [], ...row.presentation }),
      origin: packageOrigin(row.entry.source, row.entry.provenance, row.entry.trust === 'builtin'),
      ...optionalBundled(row.entry.source),
    },
    ...(row.entry.metadata ? { metadata: metadataView(row.entry.metadata) } : {}),
    blockers: safeBlockers(row.blockers),
    ...(row.localFailure || observation.actual === 'failed' || row.blockers.length
      ? {
          failureHint: pluginFailureHelp(
            row.blockers.some((b) => b.references.includes('capability-blocked'))
              ? 'capability blocked'
              : (row.localFailure ?? observation.actualReason ?? ''),
          ).fixHint,
          failureDocs: pluginFailureHelp(
            row.blockers.some((b) => b.references.includes('capability-blocked'))
              ? 'capability blocked'
              : (row.localFailure ?? observation.actualReason ?? ''),
          ).docsUrl,
        }
      : {}),
    capabilityHash: row.capabilityHash,
    ...(row.entry.declaredCapabilities === undefined
      ? {}
      : { declaredCapabilities: row.entry.declaredCapabilities }),
    ...(row.bundledOrigin ? { bundledOrigin: row.bundledOrigin } : {}),
  }
  value.primaryStatus = projectPluginPrimaryStatus(value)
  if (!validatePackageAdminData('PackageInstalledDescriptor', value).ok)
    throw rpcError('SEMANTIC_REJECTED', { reason: 'E_PACKAGE_STATE' })
  return value
}

function projectPreview(preview: PackagePreview): PackagePreview {
  const value: PackagePreview = {
    ...preview,
    contributions: legacyPackageContributions(preview.contributions),
    source: projectSource(preview.source),
    provenance: { ...preview.provenance, source: projectSource(preview.provenance.source) },
    blockers: safeBlockers(preview.blockers),
    warnings: safeWarnings(preview.warnings),
  }
  if (!validatePackageAdminData('PackagePreview', value).ok)
    throw rpcError('SEMANTIC_REJECTED', { reason: 'E_PACKAGE_STATE' })
  return value
}

function projectCatalogDescriptor(value: unknown): PackageCatalogDescriptor {
  const checked = validatePackageAdminData('PackageCatalogDescriptor', value)
  if (!checked.ok) throw rpcError('SEMANTIC_REJECTED', { reason: 'E_PACKAGE_STATE' })
  const entry = checked.value as PackageCatalogDescriptor
  // Keep the canonical package source. It is the inspect/install input, and its grammar already rejects
  // credentials and absolute file paths; replacing it with a display label would break the digest
  // confirmation binding.
  const projected: PackageCatalogDescriptor = {
    ...entry,
    source: projectSource(entry.source),
    contributions: legacyPackageContributions(structuredClone(entry.contributions)),
    presentation: {
      ...structuredClone({ rows: [], ...entry.presentation }),
      origin:
        entry.sourceId === 'official-examples' || entry.sourceId === 'local-examples'
          ? 'example'
          : entry.sourceId === 'builtin-plugins'
            ? 'official'
            : packageOrigin(entry.source),
      ...optionalBundled(entry.source),
    },
    ...(entry.metadata ? { metadata: structuredClone(entry.metadata) } : {}),
  }
  if (!validatePackageAdminData('PackageCatalogDescriptor', projected).ok)
    throw rpcError('SEMANTIC_REJECTED', { reason: 'E_PACKAGE_STATE' })
  return projected
}

type PackageAdminServiceOptions = {
  manager: PackageManager
  skillImport?: ReturnType<typeof import('./skill-import.js').createSkillImportService>
  authoringTestRunner?: AuthoringTestRunner
  resolveAgent?(profile: string, ref: string): Promise<import('@agnes/protocol').AgentPlan>
  authoringHome?: string
  profileDirectory: PackageProfileDirectory
  operations: PackageOperationStore
  catalog?: Catalog
  community?: (profile: string) => CommunitySnapshot | undefined
  agnesVersion?: string
  activation?: PackageActivationAdapter
  runtimePins?: RuntimePinsAdapter
  /** Which MCP connections are configured and enabled, to show what a package's bundles still need. */
  configuredMcp?: ConfiguredMcpReader
  /** The admin layer's MCP list for each profile; it can replace the list an agent's preset writes. */
  adminMcp?: AdminMcpReader
  clientModules?: ClientModuleRegistry
  pluginTree?: CompositeTargetStore | (() => CompositeTargetStore | undefined)
  revokeRuntimePackage?: (packageId: string) => Promise<void>
  /** Production publisher: validates in an isolated probe before changing desired state. */
  pluginTreePublisher?: (artifact: RuntimeTargetArtifact, liveConfig?: boolean) => Promise<void>
  workerGeneration?: () => number | undefined
  activeProfileBackendRows?: ClientModuleRegistryOptions['activeProfileBackendRows']
  /** Private launcher BFF dispatch. The registry performs row/snapshot authority checks first. */
  clientServiceCall?: ClientServiceDispatch
  /** Explicitly authorized effect dispatch; row authority is rechecked immediately before it. */
  clientEffectCall?: ClientEffectDispatch
  executeClientModuleHandoff?: ClientModuleHandoffDispatch
  clock?: () => string
}

class Service implements PackageAdminService {
  get features(): readonly string[] {
    return [
      PACKAGE_DOCS_FEATURE,
      ...(this.options.activation ? ['packages.additive-ui.v1'] : []),
      ...(this.options.community
        ? ['packages.community-discovery.v2', 'packages.community-discovery.v3']
        : []),
      ...(this.options.skillImport ? ['packages.skill-import.v1'] : []),
    ]
  }
  private readonly applications: Applications
  private readonly additiveUi: AdditiveUi
  private readonly admissions = new Map<string, Promise<unknown>>()
  private readonly skins: Skins
  private readonly presentationListeners = new Set<(event: ClientModulesChanged) => void>()
  private readonly configuration: PluginConfiguration
  private readonly candidates: AuthoringCandidates
  private readonly tails = new Map<string, Promise<void>>()
  private readonly active = new Map<string, AbortController>()
  private readonly listeners = new Set<(operation: PackageOperation) => void>()
  private readonly clientModules: PackageClientModules
  private readonly boot: Promise<void>
  private readonly daemonVersion: Semver | null
  private recoveryError: PackageAdminError | undefined

  constructor(private readonly options: PackageAdminServiceOptions & { clock: () => string }) {
    const version = options.agnesVersion
    this.daemonVersion =
      version && version === version.trim() && version !== '0.0.0' ? parseSemver(version) : null
    this.applications = createApplications(options)
    this.additiveUi = new AdditiveUi({
      manager: options.manager,
      clock: options.clock,
      actual: async (profile, packageId) =>
        normalizeObservation(await options.activation?.actual(profile, packageId)),
      activeTarget: async (profile, candidate) => {
        if (!options.pluginTree) return true
        const store = this.pluginTreeStore()
        const lastGood = store?.lastGood()
        if (!store || !lastGood || !pluginTreeActual(store, options.workerGeneration?.())?.actual) return false
        const { rows } = decodeRuntimeTargetArtifact(lastGood).tree
        const webRow = rows.find((row) => row.id === candidate.rowId)
        const locator = webRow && activeWebSnapshotLocator(webRow)
        if (locator?.packageId !== candidate.packageId || locator.snapshotId !== candidate.integrity) return false
        if (!rows.some((row) => row.id === candidate.backendRowId && !row.disabled &&
            row.entryRevision === candidate.integrity && row.plugin.startsWith(`${candidate.packageId}@`))) return false
        const active = await options.activeProfileBackendRows?.(profile, lastGood.digest)
        return !!active && active.has(candidate.backendRowId) && candidate.requiredBackendRows.every((id) => active.has(id))
      },
    })
    this.skins = new Skins({
      manager: options.manager,
      home: options.authoringHome,
      profileDirectory: options.profileDirectory,
      store: () => this.pluginTreeStore(),
      workerGeneration: () => options.workerGeneration?.(),
      application: (profile) => this.applications.get(profile),
    })
    this.configuration = new PluginConfiguration({
      manager: options.manager,
      profileDirectory: options.profileDirectory,
      store: () => this.pluginTreeStore(),
      clock: options.clock,
      publish: async (artifact, liveConfig) => {
        if (!options.pluginTreePublisher) throw new Error('E_PACKAGE_STATE')
        await options.pluginTreePublisher(artifact, liveConfig)
      },
    })
    this.candidates = new AuthoringCandidates(
      options.manager,
      options.authoringTestRunner ?? runAuthoringTests,
    )
    this.clientModules = new PackageClientModules(
      options.clientModules ??
        createClientModuleRegistry({
          snapshotDirectory: defaultClientModuleSnapshotDirectory,
          clock: () => new Date(options.clock()),
        }),
      {
        manager: options.manager,
        profileDirectory: options.profileDirectory,
        actual: async (profile, packageId) =>
          normalizeObservation(await options.activation?.actual(profile, packageId)),
        presentation: (profile, inventory) => this.applications.observePresentation(profile, inventory),
        additive: (profile, directory, inventory) => this.additiveUi.observe(profile, directory, inventory),
        callService: options.clientServiceCall,
        callEffect: options.clientEffectCall,
        executeHandoff: options.executeClientModuleHandoff,
        workerGeneration: options.workerGeneration,
      },
    )
    // A malformed journal must never become an unhandled rejection during daemon startup. Hold the
    // service in a durable-unhealthy state instead: catalog remains available, while profile list,
    // operation history and all work get one deterministic refusal so callers enter recovery mode.
    this.boot = this.recoverPending().catch(() => {
      this.recoveryError = {
        code: 'E_PACKAGE_INTEGRITY',
        safeMessage: safeMessage.E_PACKAGE_INTEGRITY,
        blockers: [],
      }
    })
  }

  subscribe(listener: (operation: PackageOperation) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  subscribeClientModules(listener: (event: ClientModulesChanged) => void): () => void {
    this.presentationListeners.add(listener)
    const stop = this.clientModules.registry.subscribe(listener)
    return () => {
      this.presentationListeners.delete(listener)
      stop()
    }
  }

  closeClientModules(): void {
    this.clientModules.registry.close()
    this.presentationListeners.clear()
  }

  async recover(): Promise<void> {
    await this.boot
  }

  async rebuildClientModules(profile: string): Promise<void> {
    const directory = await this.options.profileDirectory(profile)
    await this.clientModules.refresh(profile, directory, 'rebuilt')
  }

  private async recoverPending(): Promise<void> {
    // The journal lives in the daemon home and is shared by every profile there. Recover only this
    // daemon's scope: another profile's record stays pending for the daemon that owns it.
    for (const { operation } of await this.options.operations.pending())
      await Promise.resolve(operation.profile)
        .then((profile) => this.options.profileDirectory(profile))
        .then(
          () => this.schedule(operation.operationId, operation.profile),
          () => undefined,
        )
  }

  async candidateForCommand(
    profile: string,
    commandId: string,
    authority: PackageAdminAuthority | undefined,
  ): Promise<AuthoringCandidate | null> {
    const granted = requirePackageAdmin('_agnes/v1/plugins.candidates.show', authority)
    if (
      !validatePackageAdminCall('_agnes/v1/plugins.candidates.list', 'params', { profile }).ok ||
      typeof commandId !== 'string' ||
      !commandId ||
      commandId.length > 128
    )
      throw rpcError('INVALID_PARAMS')
    return this.candidates.forCommand(
      await this.options.profileDirectory(profile),
      jcs([granted.principalId, granted.clientId, commandId]),
      granted.principalId,
    )
  }
  async candidateEvidence(
    profile: string,
    candidateId: string,
    authority: PackageAdminAuthority | undefined,
  ): Promise<AuthoringCandidate> {
    const granted = requirePackageAdmin('_agnes/v1/plugins.candidates.show', authority)
    if (!validatePackageAdminCall('_agnes/v1/plugins.candidates.show', 'params', { profile, candidateId }).ok)
      throw rpcError('INVALID_PARAMS')
    return this.candidates.evidence(
      await this.options.profileDirectory(profile),
      candidateId,
      granted.principalId,
    )
  }
  async call(
    method: PackageAdminMethodName,
    params: unknown,
    authority: PackageAdminAuthority | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return packageReadOperation(method, async () => {
      const granted = requirePackageAdmin(method, authority)
      const checked = validatePackageAdminCall(method, 'params', params)
      if (!checked.ok) throw rpcError('INVALID_PARAMS', { code: 'INVALID' })
      const data = checked.value as Record<string, unknown>
      if (method === '_agnes/v1/packages.skillImport') {
        if (!this.options.skillImport || granted.installer === 'agent') throw rpcError('CAPABILITY_DENIED')
        return this.options.skillImport.call(data as import('@agnes/protocol').SkillImportParams, granted)
      }
      if (method === '_agnes/v1/packages.update' && ('activation' in data || 'dependents' in data))
        requirePackageAdminPermissions(method, granted, [
          'packages.install',
          'packages.trust',
          'packages.activate',
        ])
      if (method === '_agnes/v1/packages.rollback' && 'activation' in data)
        requirePackageAdminPermissions(method, granted, [
          'packages.remove',
          'packages.trust',
          'packages.activate',
        ])
      if ('additiveUiReviewId' in data) {
        if (granted.installer === 'agent') throw rpcError('CAPABILITY_DENIED')
        requirePackageAdminPermissions(method, granted, ['packages.install', 'packages.trust', 'packages.activate'])
      }
      if (method.startsWith('_agnes/v1/applications.')) {
        if (method !== '_agnes/v1/applications.get' && method !== '_agnes/v1/applications.clear') {
          await this.boot
          if (this.recoveryError) operationError(this.recoveryError)
        }
        const result = await this.applications.call(method, data, granted)
        if (method === '_agnes/v1/applications.adopt' || method === '_agnes/v1/applications.clear') {
          const profile = data.profile as string
          await this.clientModules.refresh(profile, await this.options.profileDirectory(profile), 'inventory')
        }
        return result
      }
      await this.boot
      // `recoveryError` is set only when recoverPending() -- reading the *operations store*'s pending
      // ledger -- fails on boot. `pins.inspect`/`pins.release` never read or write that store (no
      // `operations.admit()`, not in `kindByMethod`, see below): they read CompositeTargetStore pins
      // through `options.runtimePins`. Deliberately NOT gating pins.* on `this.recoveryError` here: a
      // corrupt operations ledger does not make the pin set untrustworthy, and gating on it would refuse
      // a separately-verified read/effect for an unrelated failure.
      if (this.recoveryError && method === '_agnes/v1/clientModules.read') return { found: false }
      if (
        this.recoveryError &&
        (method === '_agnes/v1/packages.list' ||
          method === '_agnes/v1/packages.docs.get' ||
          // skins.list reads the same profile lockfile packages.list does, so a corrupt operations
          // ledger makes its answer equally untrustworthy.
          method === '_agnes/v1/skins.list' ||
          method === '_agnes/v1/skins.read' ||
          method === '_agnes/v1/skins.select' ||
          method === '_agnes/v1/clientModules.list' ||
          method === '_agnes/v1/clientModules.listAdditive' ||
          method === '_agnes/v1/clientModules.uiEntries' ||
          method === '_agnes/v1/clientModules.frontendPublication' ||
          // callService/callEffect rebuild the identical roster via clientModules.list(...) before
          // dispatching into extension backend code, so they share its exact untrustworthy-during-
          // recovery risk.
          method === '_agnes/v1/clientModules.callService' ||
          method === '_agnes/v1/clientModules.callEffect' ||
          method === '_agnes/v1/clientModules.handoff' ||
          method === '_agnes/v1/packages.operation.get' ||
          method === '_agnes/v1/packages.operation.cancel' ||
          // packages.trustWorkspace: unlike pins.*, this destructively rewrites the profile lock
          // (dropping every workspace-sourced entry), so it must not run while pending operations are
          // unknown -- gated here even though it never reads the operations store itself.
          method === '_agnes/v1/packages.trustWorkspace' ||
          kindByMethod[method] !== undefined)
      )
        operationError(this.recoveryError)
      try {
        if (method.startsWith('_agnes/v1/additiveUi.')) {
          if (this.recoveryError || granted.installer === 'agent') throw rpcError('CAPABILITY_DENIED')
          return await this.additiveUiAction(method, data as EffectParams, granted)
        }
        if (method.startsWith('_agnes/v1/plugins.config.')) {
          if (this.recoveryError) operationError(this.recoveryError)
          if (method === '_agnes/v1/plugins.config.get')
            return await this.configuration.get(data as import('@agnes/protocol').PluginConfigGetParams)
          if (method === '_agnes/v1/plugins.config.validate')
            return await this.configuration.validate(
              data as import('@agnes/protocol').PluginConfigValidateParams,
            )
          if (data.clientId !== granted.clientId) throw rpcError('CAPABILITY_DENIED')
          return await this.configuration.save(
            data as import('@agnes/protocol').PluginConfigSaveParams,
            granted,
          )
        }
        if (method.startsWith('_agnes/v1/plugins.candidates.')) {
          if (this.recoveryError) operationError(this.recoveryError)
          return await this.authoring(method, data, granted)
        }
        if (method === '_agnes/v1/packages.catalog.list')
          return await this.catalogList(data as PackageCatalogListParams)
        if (method === '_agnes/v1/packages.catalog.get')
          return await this.catalogGet(data as { profile: string; id: string; version?: string })
        if (method === '_agnes/v1/plugins.publicationStatus') {
          await this.options.profileDirectory(data.profile as string)
          if (!this.options.activation?.publicationStatus)
            throw new Error('E_PACKAGE_STATE: publication status unavailable')
          const result = await this.options.activation.publicationStatus(data.profile as string)
          // Exceptions from plugin code can include private configuration; only expose a safe projection.
          const projected = {
            publication: result.publication && {
              operation: result.publication.operation,
              ok: result.publication.ok,
              recovery: result.publication.recovery,
              containers: result.publication.containers.map((row) => ({
                compositionHash: row.compositionHash,
                status: row.status,
                ...(row.error ? { error: 'Publication failed; retry the same input.' } : {}),
              })),
            },
          }
          if (!validatePackageAdminCall(method, 'result', projected).ok)
            throw new Error('E_PACKAGE_STATE: invalid publication status')
          return projected
        }
        if (method === '_agnes/v1/sessions.migrate') {
          const params = data as import('@agnes/protocol').SessionGenerationMigrationParams
          this.requireBoundClient(method, params, granted)
          await this.options.profileDirectory(params.profile)
          if (!this.options.activation?.migrateSession)
            throw new Error('E_PACKAGE_STATE: session migration unavailable')
          try {
            const result = await this.options.activation.migrateSession(
              params.profile,
              params.sessionId,
              granted.principalId,
              params.repin ? { repin: params.repin } : undefined,
            )
            if (!validatePackageAdminCall(method, 'result', result).ok)
              throw new Error('E_PACKAGE_STATE: invalid session migration')
            return result
          } catch (error) {
            const message =
              error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
                ? error.message
                : ''
            const reason = message.match(
              /E_GENERATION_[A-Z_]+|E_COMPOSITION_BINDING_MISSING|E_SEAM_PIN_CHANGE/,
            )?.[0]
            if (
              reason &&
              [
                'E_GENERATION_SESSION_OPEN',
                'E_GENERATION_PIN_MISSING',
                'E_GENERATION_SNAPSHOT_MISSING',
                'E_GENERATION_INCOMPATIBLE',
                'E_GENERATION_LOOP_INCOMPATIBLE',
                'E_COMPOSITION_BINDING_MISSING',
                'E_SEAM_PIN_CHANGE',
              ].includes(reason)
            )
              throw rpcError('SEMANTIC_REJECTED', { reason })
            throw error
          }
        }
        if (method === '_agnes/v1/plugins.generations') {
          await this.options.profileDirectory(data.profile as string)
          if (!this.options.activation?.generations)
            throw new Error('E_PACKAGE_STATE: generation status unavailable')
          const status = await this.options.activation.generations(data.profile as string)
          if (!validatePackageAdminCall(method, 'result', status).ok)
            throw new Error('E_PACKAGE_STATE: invalid generation status')
          return status
        }
        if (method === '_agnes/v1/packages.docs.get')
          return await readPackageDocs(this.options, data as PackageDocsGetParams, signal)
        if (method === '_agnes/v1/packages.provenance')
          return await this.options.manager.provenance(
            await this.options.profileDirectory(data.profile as string),
            data.id as string,
          )
        if (method === '_agnes/v1/packages.sourcePolicy')
          return this.options.manager.sourcePolicy(
            await this.options.profileDirectory(data.profile as string),
          )
        if (method === '_agnes/v1/packages.list')
          return await this.list(data as { profile: string; includeAdditiveUi?: true }, granted)
        if (method === '_agnes/v1/plugins.tree.get')
          return this.pluginTreeView(data as { profile: string }, true)
        if (method === '_agnes/v1/plugins.tree.list')
          return this.pluginTreeView(data as { profile: string }, false)
        if (method === '_agnes/v1/plugins.tree.apply')
          return this.pluginTreeApplyCall(data as { artifact: RuntimeTargetArtifact })
        if (method === '_agnes/v1/plugins.tree.rollback') return this.pluginTreeRollbackCall()
        if (method === '_agnes/v1/skins.list') return await this.skins.list(data.profile as string)
        if (method === '_agnes/v1/skins.read') {
          const { profile, path } = data as SkinReadParams
          return await this.skins.read(profile, path)
        }
        if (method === '_agnes/v1/skins.select') {
          if (granted.installer === 'agent' || data.clientId !== granted.clientId)
            throw rpcError('CAPABILITY_DENIED')
          const result = await this.skins.select(data as SkinSelectParams)
          for (const listener of this.presentationListeners) {
            try {
              listener({
                profile: data.profile as string,
                revision: String(result.revision),
                reason: 'resources',
              })
            } catch {
              // Notification failure cannot change the result of a committed selection.
            }
          }
          return result
        }
        if (method === '_agnes/v1/clientModules.list' || method === '_agnes/v1/clientModules.listAdditive')
          return await this.clientModules.list(
            data as { profile: string; sessionId?: string },
            method === '_agnes/v1/clientModules.listAdditive',
          )
        if (method === '_agnes/v1/clientModules.uiEntries') {
          const profile = data.profile as string
          const directory = await this.options.profileDirectory(profile)
          return projectPluginUiEntries(
            profile,
            await this.options.manager.inventory(directory, { settled: true }),
          )
        }
        if (method === '_agnes/v1/clientModules.read')
          return await this.clientModules.read(data as ClientModuleReadParams)
        if (method === '_agnes/v1/clientModules.frontendPublication')
          return await this.frontendPublicationOwner(data.profile as string)
        if (method === '_agnes/v1/clientModules.callService')
          return await this.clientModules.callService(data as ClientModuleServiceCallParams)
        if (method === '_agnes/v1/clientModules.callEffect')
          return await this.clientModules.callEffect(data as ClientModuleEffectCallParams, granted)
        if (method === '_agnes/v1/clientModules.handoff')
          return await this.clientModules.handoff(data as ClientModuleHandoffParams, granted)
        if (method === '_agnes/v1/packages.operation.get')
          return await this.operationGet(data as { profile: string; operationId: string; includeAdditiveUi?: true }, granted)
        if (method === '_agnes/v1/packages.operation.cancel')
          return await this.cancel(data as EffectParams & { operationId: string }, granted)
        if (method === '_agnes/v1/packages.trustWorkspace')
          return await this.trustWorkspace(data as TrustParams, granted)
        // Not gated by `this.recoveryError` above -- see the comment on that check for why.
        if (method === '_agnes/v1/packages.pins.inspect')
          return await this.pinsInspect(data as { profile: string })
        if (method === '_agnes/v1/packages.pins.release')
          return await this.pinsRelease(data as EffectParams & { pinIds: string[] }, granted)
        const kind = kindByMethod[method]
        if (!kind) throw rpcError('METHOD_NOT_FOUND', { method })
        return await this.effect(method, kind, data as EffectParams, granted)
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'number')
          throw error
        operationError(packageError(error))
      }
    })
  }

  private async additiveUiAction(method: PackageAdminMethodName, data: EffectParams, authority: PackageAdminAuthority) {
    const directory = await this.options.profileDirectory(data.profile)
    if (method === '_agnes/v1/additiveUi.list') return this.additiveUi.list(data.profile, directory)
    this.requireBoundClient(method, data, authority)
    if (method === '_agnes/v1/additiveUi.preview') {
      const params = data as EffectParams & { packageId: string; inspectOperationId?: string }
      if (params.inspectOperationId !== undefined) {
        requirePackageAdminPermissions(method, authority, ['packages.install', 'packages.trust'])
        const inspect = await this.options.operations.get(data.profile, params.inspectOperationId)
        if (inspect?.identity.principalId !== authority.principalId || inspect.identity.clientId !== authority.clientId ||
            inspect.operation.state !== 'completed' || inspect.request.kind !== 'inspect') return {}
      }
      return this.additiveUi.preview(params, authority, directory)
    }
    if (method === '_agnes/v1/additiveUi.confirm') {
      requirePackageAdminPermissions(method, authority, ['packages.install', 'packages.trust'])
      return this.additiveUi.confirm(data as EffectParams & { reviewId: string }, authority, directory)
    }
    if (method === '_agnes/v1/additiveUi.approve') {
      const result = await this.additiveUi.approve(data as EffectParams & { reviewId: string }, authority, directory)
      await this.clientModules.refresh(data.profile, directory, 'inventory', result.packageId)
      return result
    }
    if (method === '_agnes/v1/additiveUi.revoke') {
      const result = await this.additiveUi.revoke(data as EffectParams & { approvalId: string }, authority, directory)
      if (result.packageId !== undefined) await this.clientModules.refresh(data.profile, directory, 'inventory', result.packageId)
      return { revoked: result.revoked }
    }
    throw rpcError('METHOD_NOT_FOUND', { method })
  }

  private async authoring(
    method: PackageAdminMethodName,
    params: Record<string, unknown>,
    authority: PackageAdminAuthority,
  ): Promise<unknown> {
    const profile = params.profile as string,
      directory = await this.options.profileDirectory(profile)
    const owner = authority.principalId,
      id = params.candidateId as string
    const action = method.slice('_agnes/v1/plugins.candidates.'.length)
    const automatic =
      authority.authoringPermission && automaticPermissionDecision(authority.permissionContext)
    if (action === 'list') return { candidates: this.candidates.list(directory, owner) }
    if (action === 'show') return this.candidates.show(directory, id, owner)
    this.requireBoundClient(method, params as EffectParams, authority)
    if (['create', 'write'].includes(action) && (!authority.installer || !authority.authoringOrigin))
      throw rpcError('CAPABILITY_DENIED')
    if (['approve', 'reject'].includes(action) && authority.installer === 'agent' && !automatic)
      throw rpcError('CAPABILITY_DENIED', { reason: 'Agent cannot approve its own candidate' })
    if (action === 'approve' || (action === 'submit' && automatic))
      requirePackageAdminPermissions(method, authority, [
        'packages.install',
        'packages.trust',
        'packages.activate',
      ])
    return this.candidates.serialized(directory, async () => {
      const expected = params.expectedHash as string
      const { verifyPublication, admission } = publicationAdmission(automatic, authority, expected, () =>
        this.candidates.show(directory, id, owner),
      )
      if (action === 'submit' && automatic) await verifyPublication()
      if (action === 'create')
        return this.candidates.create(
          directory,
          params.files as AuthoringFile[],
          owner,
          jcs([owner, authority.clientId, params.commandId]),
          authority.authoringOrigin!,
        )
      if (action === 'write')
        return this.candidates.writeRequest(directory, id, owner, params as AuthoringWriteParams)
      if (action === 'test')
        return this.candidates.test(
          directory,
          id,
          owner,
          expected,
          authority.authoringSignal ?? AbortSignal.timeout(120_000),
          this.options.authoringTestRunner ??
            authority.authoringTestRunner ??
            createAuthoringTestRunner({ home: this.options.authoringHome ?? dirname(dirname(directory)) }),
        )
      if (action === 'submit' && automatic) {
        const existing = this.candidates.show(directory, id, owner)
        if (existing.state === 'published' && existing.candidateHash === expected) return existing
      }
      const submitted =
        action === 'submit' ? await this.candidates.submit(directory, id, owner, expected) : undefined
      if (submitted && !automatic) return submitted
      return this.candidates.decide(
        directory,
        id,
        owner,
        expected,
        submitted?.reviewHash ?? (params.reviewHash as string),
        action === 'approve' || (action === 'submit' && automatic !== undefined),
        async (source, value: AuthoringCandidate) => {
          if (!value.preview?.capabilityHash) throw new Error('Candidate capability snapshot is missing')
          await verifyPublication()
          const signal = authority.authoringSignal ?? AbortSignal.timeout(120_000)
          const authoring = publicationMetadata(value, automatic ? 'full-access' : owner)
          if (value.baseHash === null)
            await this.options.manager.install(directory, source, {
              ...(admission ? { admission } : {}),
              expectedIntegrity: value.candidateHash,
              installer: 'agent',
              authoring,
              signal,
            })
          else
            await this.options.manager.update(directory, value.packageId, source, {
              ...(admission ? { admission } : {}),
              expectedIntegrity: value.candidateHash,
              expectedInstalledIntegrity: value.baseHash,
              installer: 'agent',
              authoring,
              signal,
            })
          await verifyPublication()
          await this.options.manager.trust(
            directory,
            value.packageId,
            {
              integrity: value.candidateHash,
              capabilityHash: value.preview.capabilityHash,
            },
            { ...(admission ? { admission } : {}), signal },
          )
          await verifyPublication()
          await this.options.manager.enable(directory, value.packageId, true, {
            ...(admission ? { admission } : {}),
            signal,
            expectedInstalledIntegrity: value.candidateHash,
          })
          if (!this.options.activation) throw new Error('Runtime activation is unavailable')
          await verifyPublication()
          const observed = await this.options.activation.reconcile({
            profile,
            packageId: value.packageId,
            operationId: value.candidateId,
            operation: value.baseHash === null ? 'enable' : 'update',
            ...(admission ? { admission } : {}),
            signal,
          })
          await this.clientModules.refresh(profile, directory, 'rebuilt')
          if (
            observed.error ||
            observed.actual !== 'running' ||
            observed.actualIntegrity !== value.candidateHash
          )
            throw new Error('Candidate runtime activation failed')
          const row = (await this.options.manager.inventory(directory)).packages.find(
            (p) => p.id === value.packageId,
          )
          if (row?.entry.integrity !== value.candidateHash || !row.enabled || !row.trusted)
            throw new Error('Candidate changed during runtime activation')
        },
        automatic ? 'full-access' : owner,
      )
    })
  }

  private pluginTreeStore(): CompositeTargetStore | undefined {
    const tree = this.options.pluginTree
    return typeof tree === 'function' ? tree() : tree
  }

  private pluginTreeView(params: { profile: string }, includeDesired: boolean) {
    const store = this.pluginTreeStore()
    if (!store) return { actual: false, pending: false }
    const listed = pluginTreeList(store, params.profile, this.options.workerGeneration?.())
    const actual = listed.actual
    return {
      actual: actual?.actual ?? false,
      pending: actual?.pending ?? Boolean(listed.desired),
      ...(listed.desired ? { desiredDigest: listed.desired.digest, identity: listed.desired.identity } : {}),
      ...(actual?.reportOk !== undefined ? { reportOk: actual.reportOk } : {}),
      ...(actual?.failurePhase ? { failurePhase: actual.failurePhase } : {}),
      ...(actual?.workerGeneration !== undefined ? { workerGeneration: actual.workerGeneration } : {}),
      ...(includeDesired && listed.desired ? { desired: listed.desired } : {}),
    }
  }

  private async pluginTreeApplyCall(params: { artifact: RuntimeTargetArtifact }) {
    const store = this.pluginTreeStore()
    if (!store) throw { code: 'E_PACKAGE_STATE' }
    const publish = this.options.pluginTreePublisher
    if (!publish) throw { code: 'E_PACKAGE_STATE' }
    await publish(params.artifact)
    return { desiredDigest: params.artifact.digest, pending: true }
  }

  private async pluginTreeRollbackCall() {
    const store = this.pluginTreeStore()
    if (!store) return { rolledBack: false }
    const publish = this.options.pluginTreePublisher
    if (!publish) throw { code: 'E_PACKAGE_STATE' }
    const previous = store.previous()
    if (!previous) return { rolledBack: false }
    await publish(previous)
    return { rolledBack: true, desiredDigest: previous.digest }
  }

  private async catalogList(params: PackageCatalogListParams): Promise<PackageCatalogPage> {
    await this.options.profileDirectory(params.profile)
    const read = this.options.catalog ? await this.options.catalog.read({ offline: true }) : { entries: [] }
    const visible = queryCatalog(read.entries.map(projectCatalogDescriptor), params.query)
    const cursor = params.cursor
    const start = cursor ? visible.findIndex((entry) => `${entry.id}@${entry.version}` === cursor) + 1 : 0
    const limit = params.limit ?? 50
    const items = visible.slice(Math.max(0, start), Math.max(0, start) + limit)
    const last = items.at(-1)
    const version = params.communityVersion
    const community = version === undefined ? undefined : this.options.community?.(params.profile)
    const collections = projectCatalogCollections(visible)
    return {
      items,
      nextCursor: last && start + items.length < visible.length ? `${last.id}@${last.version}` : null,
      ...(collections?.length ? { collections } : {}),
      ...(community && version !== undefined
        ? { communityIndex: projectCommunitySnapshot(community, version, this.daemonVersion) }
        : {}),
    }
  }

  private async catalogGet(params: {
    profile: string
    id: string
    version?: string
  }): Promise<PackageCatalogDescriptor> {
    await this.options.profileDirectory(params.profile)
    const read = this.options.catalog ? await this.options.catalog.read({ offline: true }) : { entries: [] }
    const item = sortCatalog(read.entries.map(projectCatalogDescriptor)).find(
      (entry) => entry.id === params.id && (params.version === undefined || entry.version === params.version),
    )
    if (!item) throw rpcError('SEMANTIC_REJECTED', { reason: 'PACKAGE_CATALOG_ENTRY_UNAVAILABLE' })
    return item
  }

  private async list(
    params: { profile: string; includeAdditiveUi?: true },
    granted?: PackageAdminAuthority,
  ): Promise<PackageListResult> {
    const directory = await this.options.profileDirectory(params.profile)
    const inventory = await this.options.manager.inventory(directory)
    const generations = await this.readGenerations(params.profile)
    return {
      packages: await this.projectInventory(params.profile, inventory, generations, params.includeAdditiveUi),
      ...(granted && this.options.skillImport && granted.installer !== 'agent'
        ? { externalPackages: await this.options.skillImport.list(params.profile, granted) }
        : {}),
      ...(generations ? { generations } : {}),
    }
  }

  private async frontendPublicationOwner(profile: string): Promise<FrontendPublicationOwnerResult> {
    const activation = this.options.activation
    if (!activation) return {}
    const directory = await this.options.profileDirectory(profile)
    return frontendPublicationOwner({
      profile,
      inventory: () => this.options.manager.inventory(directory, { fresh: true }),
      actual: async (packageId) => normalizeObservation(await activation.actual(profile, packageId)),
      workerGeneration: () => this.options.workerGeneration?.(),
    })
  }

  async authorizeAdditiveClient(input: AdditiveClientServiceProof): Promise<AdditiveServiceAdmission> {
    await this.boot
    if (this.recoveryError) throw rpcError('CAPABILITY_DENIED')
    return this.clientModules.authorizeAdditiveClient(input)
  }

  async authorizeClientModuleHandoff(request: ClientModuleHandoffRequest): Promise<ClientModuleHandoffAdmission> {
    await this.boot
    if (this.recoveryError) throw rpcError('SEMANTIC_REJECTED', { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' })
    return this.clientModules.authorizeClientModuleHandoff(request)
  }

  async authorizeAdditiveStream(
    input: AdditiveStreamSelector,
  ): Promise<AdditiveStreamProjection> {
    await this.boot
    if (this.recoveryError) throw rpcError('CAPABILITY_DENIED')
    return this.clientModules.authorizeAdditiveStream(input)
  }

  private async pinsInspect(params: {
    profile: string
  }): Promise<{ orphans: readonly RuntimePinDescriptor[] }> {
    await this.options.profileDirectory(params.profile)
    if (!this.options.runtimePins)
      operationError({ code: 'E_PACKAGE_STATE', safeMessage: safeMessage.E_PACKAGE_STATE, blockers: [] })
    const result = await this.options.runtimePins.inspect(params.profile)
    if ('error' in result) operationError(result.error)
    return { orphans: result.orphans }
  }

  private async pinsRelease(
    params: EffectParams & { pinIds: string[] },
    authority: PackageAdminAuthority,
  ): Promise<{ results: readonly RuntimePinReleaseResult[] }> {
    this.requireBoundClient('_agnes/v1/packages.pins.release', params, authority)
    await this.options.profileDirectory(params.profile)
    if (!this.options.runtimePins)
      operationError({ code: 'E_PACKAGE_STATE', safeMessage: safeMessage.E_PACKAGE_STATE, blockers: [] })
    const result = await this.options.runtimePins.release(params.profile, params.pinIds)
    if ('error' in result) operationError(result.error)
    return { results: result.results }
  }

  private async trustWorkspace(
    params: TrustParams,
    authority: PackageAdminAuthority,
  ): Promise<{ hash: string }> {
    this.requireBoundClient('_agnes/v1/packages.trustWorkspace', params, authority)
    return trustAndRefresh(this.options, params, this.clientModules.refresh.bind(this.clientModules))
  }

  private async operationGet(
    params: { profile: string; operationId: string; includeAdditiveUi?: true },
    authority: PackageAdminAuthority,
  ): Promise<PackageOperation> {
    const directory = await this.options.profileDirectory(params.profile)
    const found = await this.options.operations.get(params.profile, params.operationId)
    // Operation.get is a read method and its approved DTO has no clientId. Principal ownership still
    // prevents one authenticated administrator from observing another administrator's operation.
    if (!found || found.identity.principalId !== authority.principalId)
      throw rpcError('SEMANTIC_REJECTED', { reason: 'PACKAGE_OPERATION_UNAVAILABLE' })
    const { operation } = found
    if (!params.includeAdditiveUi) return operationWithHelp(operation)
    const preview = operation.preview
    if (preview && this.additiveUi.hasInspection(operation.operationId))
      return operationWithHelp({ ...operation, preview: { ...preview, additiveUiEligible: true } })
    if (operation.operation === 'enable' || operation.operation === 'update') {
      const bound = await this.additiveUi.operation(directory, operation.operationId).catch(() => undefined)
      const additiveUi = bound?.outcome ?? this.additiveUi.failedOutcome(operation.operationId) ??
        (bound && packageOperationTerminal(operation.state)
          ? { status: 'unapproved' as const, reason: 'ADDITIVE_UI_REVIEW_NOT_APPLIED' }
          : undefined)
      if (additiveUi) return operationWithHelp({ ...operation, additiveUi })
    }
    return operationWithHelp(operation)
  }

  private async effect(
    method: PackageAdminMethodName,
    kind: PackageOperationKind,
    params: EffectParams,
    authority: PackageAdminAuthority,
  ): Promise<PackageOperationReceipt> {
    this.requireBoundClient(method, params, authority)
    const directory = await this.options.profileDirectory(params.profile)
    const { additiveUiReviewId, ...legacyParams } = params
    const operation = {
      operationId: `pkg-${createHash('sha256').update(`${authority.principalId}\u0000${params.clientId}\u0000${params.commandId}`).digest('hex').slice(0, 32)}`,
      profile: params.profile,
      operation: kind,
      ...(typeof params.id === 'string' ? { packageId: params.id } : {}),
      cancellable: true,
      retryable: false,
      state: 'received' as const,
      progress: 0,
      startedAt: this.options.clock(),
      updatedAt: this.options.clock(),
    }
    const admit = async () => {
      const admitted = await this.options.operations.admit({
        operation,
        identity: {
          principalId: authority.principalId,
          ...(authority.installer ? { installer: authority.installer } : {}),
          clientId: params.clientId,
          commandId: params.commandId,
        },
        payloadHash: effectPayload(method, legacyParams),
        request: { kind, params: structuredClone(legacyParams) },
        now: operation.updatedAt,
      })
      if (admitted.state === 'conflict')
        throw rpcError('SEMANTIC_REJECTED', { reason: 'PACKAGE_COMMAND_ID_CONFLICT' })
      if (admitted.state === 'existing' && (kind === 'enable' || kind === 'update')) {
        const bound = await this.additiveUi.operation(directory, operation.operationId).catch(() => undefined)
        if (bound?.reviewId !== additiveUiReviewId)
          throw rpcError('SEMANTIC_REJECTED', { reason: 'PACKAGE_COMMAND_ID_CONFLICT' })
      } else if (typeof additiveUiReviewId === 'string') {
        await this.additiveUi.bindOperation(directory, operation.operationId, additiveUiReviewId)
          .catch(() => this.additiveUi.markUnavailable(operation.operationId, additiveUiReviewId))
      }
      this.schedule(admitted.record.operation.operationId, admitted.record.operation.profile)
      return receipt(admitted.record.operation)
    }
    if (kind !== 'enable' && kind !== 'update') return admit()
    const tail = this.admissions.get(operation.operationId) ?? Promise.resolve()
    const next = tail.then(admit, admit)
    this.admissions.set(operation.operationId, next)
    try {
      return await next
    } finally {
      if (this.admissions.get(operation.operationId) === next) this.admissions.delete(operation.operationId)
    }
  }

  private async cancel(
    params: EffectParams & { operationId: string },
    authority: PackageAdminAuthority,
  ): Promise<PackageOperationReceipt> {
    this.requireBoundClient('_agnes/v1/packages.operation.cancel', params, authority)
    await this.options.profileDirectory(params.profile)
    // Ownership first: a cancel command is recorded only for an operation this client may cancel.
    const record = await this.options.operations.get(params.profile, params.operationId)
    if (
      !record ||
      record.identity.principalId !== authority.principalId ||
      record.identity.clientId !== authority.clientId
    )
      throw rpcError('SEMANTIC_REJECTED', { reason: 'PACKAGE_OPERATION_UNAVAILABLE' })
    const command = await this.options.operations.admitCancel({
      identity: {
        principalId: authority.principalId,
        clientId: params.clientId,
        commandId: params.commandId,
      },
      payloadHash: effectPayload('_agnes/v1/packages.operation.cancel', params),
      operationId: params.operationId,
      params: structuredClone(params),
      now: this.options.clock(),
    })
    if (command.state === 'conflict')
      throw rpcError('SEMANTIC_REJECTED', { reason: 'PACKAGE_COMMAND_ID_CONFLICT' })
    if (!packageOperationTerminal(record.operation.state)) {
      this.active
        .get(record.operation.operationId)
        ?.abort(new Error('package operation cancellation requested'))
      // Decide in the same journal write that reads the record. Work that run() has not claimed by
      // leaving `received` is terminal immediately. A manager call already inside its small atomic
      // commit keeps running and reports its real terminal state rather than claiming cancellation
      // prematurely.
      await this.update(record.operation.operationId, (current) => this.cancellation(current))
    }
    return receipt(record.operation)
  }

  private requireBoundClient(
    method: PackageAdminMethodName,
    params: EffectParams,
    authority: PackageAdminAuthority,
  ): void {
    if (params.clientId !== authority.clientId)
      throw rpcError('CAPABILITY_DENIED', {
        method,
        reason: 'package command client does not match authenticated connection',
      })
  }

  private schedule(operationId: string, profile: string): void {
    if (this.active.has(operationId)) return
    const controller = new AbortController()
    this.active.set(operationId, controller)
    const previous = this.tails.get(profile) ?? Promise.resolve()
    const current = previous.then(
      () => this.run(operationId, controller),
      () => this.run(operationId, controller),
    )
    const settled = current.catch(() => undefined)
    this.tails.set(profile, settled)
    void current.then(
      () => {
        this.active.delete(operationId)
        if (this.tails.get(profile) === settled) this.tails.delete(profile)
      },
      () => {
        this.active.delete(operationId)
        if (this.tails.get(profile) === settled) this.tails.delete(profile)
      },
    )
  }

  private async run(operationId: string, controller: AbortController): Promise<void> {
    let record: StoredPackageOperation | undefined
    let directory: string | undefined
    let execution: StoredPackageOperation | undefined
    let managerCommitted = false
    try {
      record = await this.find(operationId)
      if (!record || packageOperationTerminal(record.operation.state)) return
      directory = await this.options.profileDirectory(record.operation.profile)
      await this.options.manager.recover(directory)
      record = await this.find(operationId)
      if (!record || packageOperationTerminal(record.operation.state)) return
      const pending = record
      if (pending.cancelRequested || controller.signal.aborted) return await this.cancelled(operationId)
      // Explicit local reload re-reads source even when enable is already applied. Recovery still
      // uses the same durable command; a completed command never reaches this scan again.
      if (
        pending.request.kind === 'enable' &&
        pending.request.params.expectedInstalledIntegrity === undefined
      ) {
        const id = pending.request.params.id
        const before = (await this.options.manager.inventory(directory)).packages.find((pkg) => pkg.id === id)
        if (before?.entry.source.type === 'local') {
          // The reload is a manager write, so it starts only once run() has claimed the record.
          if (!(await this.advance(operationId, 'switching'))) return
          await this.options.manager.refreshLocalPlugins(directory)
          const next = (await this.options.manager.inventory(directory)).packages.find((pkg) => pkg.id === id)
          if (!next || next.localFailure) throw new Error('E_PACKAGE_STATE: local source cannot reload')
        }
      }
      const applied = await this.applied(pending, directory)
      const bound = pending.request.kind === 'enable' || pending.request.kind === 'update'
        ? await this.additiveUi.operation(directory, operationId).catch(() => undefined)
        : undefined
      if (applied === 'yes') {
        // Already committed, so a cancel request no longer stops it; only a cancellation that
        // finalized the still-`received` record does.
        const state = pending.request.kind === 'remove' ? 'draining' : 'switching'
        if (!(await this.advance(operationId, state, { committed: true }))) return
        const reconciliation = await this.reconcile(pending, controller.signal)
        if (reconciliation?.error) return await this.activationFailed(pending, directory, reconciliation)
        return await this.completeFromInventory(pending, directory, reconciliation)
      }
      // Remove without a staging fact is deliberately ambiguous: record the installed target
      // before deciding whether absence proves a committed removal. Other unknown desired-state
      // reads remain fail-closed.
      if (applied === 'unknown' && pending.request.kind !== 'remove')
        return await this.fail(operationId, {
          code: 'E_PACKAGE_INTEGRITY',
          safeMessage: safeMessage.E_PACKAGE_INTEGRITY,
          blockers: [],
        })
      let executing: StoredPackageOperation = pending
      execution = executing
      if (executing.request.kind === 'rollback' && !executing.recovery?.rollbackTargetIntegrity) {
        const inventory = await this.options.manager.inventory(directory)
        const current = inventory.packages.find(
          (entry) => entry.id === (executing.request.params.id as string),
        )
        const target = current?.verifiedRollbackTarget?.integrity
        if (!target)
          return await this.fail(operationId, {
            code: 'E_PACKAGE_STATE',
            safeMessage: safeMessage.E_PACKAGE_STATE,
            blockers: [],
          })
        const staged = await this.advance(operationId, 'staging', {
          recovery: { rollbackTargetIntegrity: target },
        })
        if (!staged) return
        executing = staged
        execution = executing
      }
      if (executing.request.kind === 'remove' && !executing.recovery?.removeTargetIntegrity) {
        const inventory = await this.options.manager.inventory(directory)
        const current = inventory.packages.find(
          (entry) => entry.id === (executing.request.params.id as string),
        )
        // Do not turn a missing package into evidence that an unstarted remove committed. The
        // staging record is durable before PackageManager.remove can begin, so recovery can later
        // distinguish a completed destructive effect from an invalid/never-started request.
        if (!current)
          return await this.fail(operationId, {
            code: 'E_PACKAGE_STATE',
            safeMessage: safeMessage.E_PACKAGE_STATE,
            blockers: [],
          })
        const staged = await this.advance(operationId, 'draining', {
          recovery: { ...executing.recovery, removeTargetIntegrity: current.entry.integrity },
        })
        if (!staged) return
        executing = staged
        execution = executing
      }
      if (!(await this.advance(operationId, this.startState(executing.request.kind)))) return
      const review = bound && await this.additiveUi.claim(directory, executing, bound.reviewId)
      const outcome = await this.invoke(executing, directory, controller.signal)
      if (outcome.kind === 'preview') {
        const { profile } = executing.operation
        const installed = (await this.options.manager.inventory(directory)).packages
        const mcp = await readMcpFacts(this.options.configuredMcp, profile, installed, [
          outcome.preview.presentation,
        ])
        await this.update(operationId, (value) =>
          withOperationState(value, {
            state: 'completed',
            progress: 100,
            now: this.options.clock(),
            preview: withMcpRequirements(projectPreview(outcome.preview), mcp, outcome.preview.dependencies),
          }),
        )
        return
      }
      // PackageManager completed its desired-state write. A cancellation that arrives while the
      // activation adapter reconciles actual state cannot truthfully roll that committed fact back.
      managerCommitted = true
      await this.update(operationId, (value) =>
        withOperationState(value, {
          state: executing.request.kind === 'remove' ? 'draining' : 'switching',
          now: this.options.clock(),
        }),
      )
      const reconciliation = await this.reconcile(executing, controller.signal)
      if (reconciliation?.error) return await this.activationFailed(executing, directory, reconciliation)
      if (bound) await this.additiveUi.finish(directory, operationId, bound.reviewId, review,
        reconciliation?.actual === 'running' ? executing.request.kind : undefined)
      return await this.completeFromInventory(executing, directory, reconciliation)
    } catch (error) {
      if (controller.signal.aborted || packageError(error).code === 'E_PACKAGE_CANCELLED') {
        // Manager implementations may notice cancellation just after an atomic commit. Re-read the
        // durable desired state before presenting a terminal cancellation; only a proven pre-commit
        // abort becomes `cancelled`.
        const committed =
          managerCommitted ||
          (!!execution &&
            !!directory &&
            (await this.applied(execution, directory).catch(() => 'unknown')) === 'yes')
        if (committed && execution && directory) return this.completeFromInventory(execution, directory)
        return this.cancelled(operationId)
      }
      return this.fail(operationId, packageError(error))
    }
  }

  private async invoke(
    record: StoredPackageOperation,
    directory: string,
    signal: AbortSignal,
  ): Promise<{ kind: 'preview'; preview: PackagePreview } | { kind: 'effect' }> {
    const params = record.request.params as Record<string, unknown>
    if (
      record.request.kind === 'enable' &&
      (params.expectedInstalledIntegrity !== undefined || params.expectedActiveIntegrity !== undefined)
    )
      await this.assertRuntimeBaseline(record.operation.profile, directory, params)
    if (record.request.kind === 'update' && params.activation !== undefined) {
      const activation = params.activation as Record<string, unknown>
      const trust = activation.trust as Record<string, unknown>
      if (trust.integrity !== params.expectedIntegrity) throw { code: 'E_PACKAGE_PREVIEW_STALE' }
      await this.assertRuntimeBaseline(record.operation.profile, directory, {
        ...params,
        expectedInstalledIntegrity: activation.expectedInstalledIntegrity,
        expectedActiveIntegrity: activation.expectedActiveIntegrity,
      })
    }
    if (record.request.kind === 'update')
      await assertDependentBaselines(params, (value) =>
        this.assertRuntimeBaseline(record.operation.profile, directory, value),
      )
    if (record.request.kind === 'rollback' && params.activation !== undefined) {
      const activation = params.activation as Record<string, unknown>
      const trust = activation.trust as Record<string, unknown>
      const inventory = await this.options.manager.inventory(directory)
      const row = inventory.packages.find((entry) => entry.id === params.id)
      const target = row?.verifiedRollbackTarget
      if (
        !target ||
        params.expectedTargetIntegrity !== target.integrity ||
        trust.integrity !== params.expectedTargetIntegrity ||
        trust.capabilityHash !== target.capabilityHash
      )
        throw { code: 'E_PACKAGE_PREVIEW_STALE' }
      await this.assertRuntimeBaseline(record.operation.profile, directory, {
        ...params,
        expectedInstalledIntegrity: activation.expectedInstalledIntegrity,
        expectedActiveIntegrity: activation.expectedActiveIntegrity,
      })
    }
    if (
      record.request.kind === 'rollback' &&
      params.activation === undefined &&
      params.expectedTargetIntegrity !== undefined
    ) {
      const inventory = await this.options.manager.inventory(directory)
      const target = inventory.packages.find((entry) => entry.id === params.id)?.verifiedRollbackTarget
      if (!target || target.integrity !== params.expectedTargetIntegrity)
        throw { code: 'E_PACKAGE_PREVIEW_STALE' }
    }
    let progress = Promise.resolve()
    const onProgress = (update: OperationProgress) => {
      progress = progress.then(async () => {
        await this.update(record.operation.operationId, (current) =>
          withOperationState(current, {
            state:
              update.phase === 'inspecting'
                ? 'inspecting'
                : update.phase === 'committing'
                  ? 'staging'
                  : this.startState(current.request.kind),
            progress: update.percent,
            now: this.options.clock(),
          }),
        )
      })
    }
    let preview: PackagePreview | undefined
    try {
      switch (record.request.kind) {
        case 'inspect':
          preview = await this.options.manager.inspect(directory, params.source as PackageSource, {
            signal,
            onProgress,
            onVerifiedAdditiveCandidate: (input) => this.additiveUi.recordInspection(record.operation.operationId, input),
          })
          break
        case 'install':
          await this.options.manager.install(directory, params.source as PackageSource, {
            ...(record.identity.installer ? { installer: record.identity.installer } : {}),
            expectedIntegrity: params.expectedIntegrity as string,
            signal,
            onProgress,
          })
          break
        case 'trust':
          await this.options.manager.trust(directory, params.id as string, {
            integrity: params.expectedIntegrity as string,
            capabilityHash: params.capabilityHash as string,
          })
          break
        case 'untrust':
          await this.options.manager.untrust(directory, params.id as string, {
            integrity: params.expectedIntegrity as string,
            capabilityHash: params.capabilityHash as string,
          })
          // Trust revocation is stronger than disable: remove the package from every durable
          // runtime target before reconciliation so lastGood/previous recovery cannot resurrect it.
          if (this.options.revokeRuntimePackage) await this.options.revokeRuntimePackage(params.id as string)
          else this.pluginTreeStore()?.revokePackage(params.id as string)
          break
        case 'enable':
          await this.options.manager.setEnabled(directory, params.id as string, true, {
            ...(params.expectedInstalledIntegrity === undefined
              ? {}
              : { expectedInstalledIntegrity: params.expectedInstalledIntegrity as string }),
          })
          break
        case 'disable':
          await this.options.manager.setEnabled(directory, params.id as string, false)
          break
        case 'update':
          await this.options.manager.update(directory, params.id as string, params.source as PackageSource, {
            expectedIntegrity: params.expectedIntegrity as string,
            ...reviewedUpdateOptions(params),
            signal,
            onProgress,
          })
          break
        case 'rollback':
          await this.options.manager.rollback(directory, params.id as string, {
            ...(params.expectedTargetIntegrity === undefined
              ? {}
              : { expectedTargetIntegrity: params.expectedTargetIntegrity as string }),
            ...(params.activation === undefined
              ? {}
              : {
                  activation: {
                    expectedInstalledIntegrity: (params.activation as Record<string, unknown>)
                      .expectedInstalledIntegrity as string,
                    trust: {
                      integrity: (
                        (params.activation as Record<string, unknown>).trust as Record<string, unknown>
                      ).integrity as string,
                      capabilityHash: (
                        (params.activation as Record<string, unknown>).trust as Record<string, unknown>
                      ).capabilityHash as string,
                    },
                  },
                }),
          })
          break
        case 'remove':
          await this.assertRemovalReady(record.operation.profile, params.id as string)
          await this.options.activation?.prepareRemoval?.(record.operation.profile, params.id as string)
          await this.options.manager.remove(directory, params.id as string)
          break
      }
    } finally {
      // PackageManager may report progress immediately before rejecting. Drain every queued
      // journal write before run() publishes the terminal failure, otherwise a late progress write
      // can resurrect the operation as cancellable and leave the Web UI polling forever.
      await progress
    }
    return preview ? { kind: 'preview', preview } : { kind: 'effect' }
  }

  private async assertRuntimeBaseline(
    profile: string,
    directory: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const inventory = await this.options.manager.inventory(directory)
    const row = inventory.packages.find((entry) => entry.id === params.id)
    if (
      params.expectedInstalledIntegrity !== undefined &&
      row?.entry.integrity !== params.expectedInstalledIntegrity
    )
      throw { code: 'E_PACKAGE_PREVIEW_STALE' }
    if (params.expectedActiveIntegrity !== undefined) {
      let activeIntegrity: string | null = null
      let activeIntegrityKnown = false
      let actual: PackageActivationActual | undefined
      if (this.options.activation && typeof params.id === 'string') {
        const observed = normalizeObservation(await this.options.activation.actual(profile, params.id))
        actual = observed?.actual
        if (observed?.actualIntegrity !== undefined) {
          activeIntegrity = observed.actualIntegrity
          activeIntegrityKnown = true
        } else if (
          observed?.actual === 'not-running' ||
          (observed?.actual === 'failed' && (await this.stoppedFailure(profile, params.id)))
        )
          activeIntegrityKnown = true
      }
      const clientOnly =
        row !== undefined &&
        classifyPackageContributions(row.contributions) === 'client-only' &&
        params.expectedActiveIntegrity === null &&
        !activeIntegrityKnown &&
        actual === 'starting'
      if (!clientOnly && (!activeIntegrityKnown || activeIntegrity !== params.expectedActiveIntegrity))
        throw { code: 'E_PACKAGE_PREVIEW_STALE' }
    }
  }

  /** A package that failed to start counts as not running once the adapter says nothing runs it. */
  private async stoppedFailure(profile: string, packageId: string): Promise<boolean> {
    return (await this.options.activation?.stopped?.(profile, packageId)) === true
  }

  private async assertRemovalReady(profile: string, packageId: string): Promise<void> {
    if (!this.options.activation) throw removalRefusal('activation-unavailable', packageId)
    const observed = normalizeObservation(await this.options.activation.actual(profile, packageId))
    // `stopped()` is the adapter's precise assertion that nothing is running *or about to run*.
    // Client-only modules can remain visually `starting` while their roster settles, even after
    // the target has been disabled. Treat that stronger lifecycle signal as authoritative for
    // removal instead of retaining an inert package forever on its presentation state alone.
    const stopped = (await this.options.activation.stopped?.(profile, packageId)) === true
    if ((observed?.actual !== 'not-running' && !stopped) || observed?.cleanupPending === true)
      throw removalRefusal(observed?.cleanupPending ? 'cleanup-pending' : 'package-running', packageId)
  }

  private startState(kind: PackageOperationKind): PackageOperation['state'] {
    if (kind === 'inspect') return 'inspecting'
    if (kind === 'install' || kind === 'update') return 'installing'
    if (kind === 'remove') return 'draining'
    return 'switching'
  }

  private async applied(record: StoredPackageOperation, directory: string): Promise<Applied> {
    if (record.request.kind === 'inspect') return 'no'
    let inventory: InstalledInventory
    try {
      inventory = await this.options.manager.inventory(directory)
    } catch {
      return 'unknown'
    }
    const id = record.request.params.id as string | undefined
    const row = id ? inventory.packages.find((entry) => entry.id === id) : undefined
    switch (record.request.kind) {
      case 'install':
        return inventory.packages.some(
          (entry) =>
            entry.entry.integrity === record.request.params.expectedIntegrity &&
            entry.entry.source.ref === (record.request.params.source as PackageSource).ref,
        )
          ? 'yes'
          : 'no'
      case 'update':
        if (!dependentUpdatesApplied(record.request.params, inventory)) return 'no'
        if (!row || row.entry.integrity !== record.request.params.expectedIntegrity) return 'no'
        if (record.request.params.activation !== undefined) {
          const activation = record.request.params.activation as Record<string, unknown>
          const trust = activation.trust as Record<string, unknown>
          return row.enabled &&
            row.trusted &&
            row.entry.trustDecision?.integrity === trust.integrity &&
            row.capabilityHash === trust.capabilityHash
            ? 'yes'
            : 'no'
        }
        return 'yes'
      case 'trust':
        return row?.trusted &&
          row.entry.integrity === record.request.params.expectedIntegrity &&
          row.capabilityHash === record.request.params.capabilityHash
          ? 'yes'
          : 'no'
      case 'untrust':
        return row && !row.trusted && !row.enabled ? 'yes' : 'no'
      case 'enable': {
        // Enabled alone does not prove this request: its installed baseline must match too, or
        // invoke() refuses the stale view exactly as PackageManager's own check would.
        const expected = record.request.params.expectedInstalledIntegrity
        return row?.enabled && (expected === undefined || row.entry.integrity === expected) ? 'yes' : 'no'
      }
      case 'disable':
        return row && !row.enabled ? 'yes' : 'no'
      case 'remove':
        return record.recovery?.removeTargetIntegrity ? (!row ? 'yes' : 'no') : 'unknown'
      case 'rollback':
        if (
          !record.recovery?.rollbackTargetIntegrity ||
          row?.entry.integrity !== record.recovery.rollbackTargetIntegrity
        )
          return 'no'
        if (record.request.params.activation !== undefined) {
          const activation = record.request.params.activation as Record<string, unknown>
          const trust = activation.trust as Record<string, unknown>
          return row.enabled &&
            row.trusted &&
            row.entry.trustDecision?.integrity === trust.integrity &&
            row.capabilityHash === trust.capabilityHash
            ? 'yes'
            : 'no'
        }
        return 'yes'
      default:
        return 'no'
    }
  }

  private async completeFromInventory(
    record: StoredPackageOperation,
    directory: string,
    actualOverride?: PackageActivationObservation,
  ): Promise<void> {
    const inventory = await this.options.manager.inventory(directory)
    const id = record.request.params.id as string | undefined
    const projected = await this.projectInventory(record.operation.profile, inventory)
    const installed =
      (id ? projected.find((entry) => entry.id === id) : undefined) ??
      (record.request.kind === 'install'
        ? projected.find(
            (entry) =>
              entry.integrity === record.request.params.expectedIntegrity &&
              entry.source.ref === (record.request.params.source as PackageSource).ref,
          )
        : undefined)
    const installedWithActual = installed && actualOverride ? { ...installed, ...actualOverride } : installed
    await this.update(record.operation.operationId, (value) =>
      withOperationState(value, {
        state: 'completed',
        progress: 100,
        now: this.options.clock(),
        ...(installedWithActual ? { installed: installedWithActual } : {}),
      }),
    )
    const packageId = installed?.id ?? id
    const reason: ClientModulesChanged['reason'] =
      record.request.kind === 'trust' || record.request.kind === 'untrust'
        ? 'trust'
        : ['enable', 'disable', 'rollback'].includes(record.request.kind)
          ? 'activation'
          : 'inventory'
    await this.clientModules.refresh(record.operation.profile, directory, reason, packageId)
  }

  private async readGenerations(profile: string): Promise<PluginGenerationStatus | undefined> {
    try {
      const result = await this.options.activation?.generations?.(profile)
      return result && validatePackageAdminCall('_agnes/v1/plugins.generations', 'result', result).ok
        ? result
        : undefined
    } catch {
      return undefined
    }
  }

  private async projectInventory(
    profile: string,
    inventory: InstalledInventory,
    generations?: PluginGenerationStatus,
    includeAdditiveUi = false,
  ): Promise<PackageInstalledDescriptor[]> {
    const entries: PackageInstalledDescriptor[] = []
    const mcp = await readMcpFacts(
      this.options.configuredMcp,
      profile,
      inventory.packages,
      [],
      this.options.adminMcp,
    )
    for (const row of inventory.packages) {
      let observation: PackageActivationObservation = { actual: 'unavailable' }
      if (this.options.activation) {
        try {
          const observed = await this.options.activation.actual(profile, row.id)
          observation = normalizeObservation(observed) ?? observation
        } catch {
          // No adapter result is less misleading than a guessed running state.
        }
      }
      const plugin = generations?.plugins.find((item) => item.id === row.id)
      entries.push(
        projectPluginReadStatus(
          withMcpRequirements(
            withAdminLayer({
              ...projectPackage(row, observation),
              ...(includeAdditiveUi && this.additiveUi.eligibleInstalled(row, observation)
                ? { additiveUiEligible: true as const } : {}),
            }, mcp, row.directory),
            mcp,
            row.entry.dependencies,
          ),
          plugin,
        ),
      )
    }
    return entries
  }

  private async reconcile(
    record: StoredPackageOperation,
    signal: AbortSignal,
  ): Promise<(PackageActivationObservation & { error?: PackageAdminError }) | undefined> {
    if (!this.options.activation) return undefined
    if (!['untrust', 'enable', 'disable', 'update', 'rollback', 'remove'].includes(record.request.kind))
      return undefined
    const packageId = record.request.params.id
    if (typeof packageId !== 'string') return undefined
    const result = await this.options.activation.reconcile({
      profile: record.operation.profile,
      packageId,
      ...(record.request.kind === 'update' && record.request.params.dependents
        ? { packageIds: (record.request.params.dependents as { id: string }[]).map((item) => item.id) }
        : {}),
      operationId: record.operation.operationId,
      operation:
        record.request.kind === 'untrust'
          ? 'disable'
          : (record.request.kind as 'enable' | 'disable' | 'update' | 'rollback' | 'remove'),
      signal,
    })
    const observation = normalizeObservation(result)
    if (!observation)
      return {
        actual: 'unavailable',
        error: { code: 'E_PACKAGE_STATE', safeMessage: safeMessage.E_PACKAGE_STATE, blockers: [] },
      }
    if (result.error && !validatePackageAdminData('PackageAdminError', result.error).ok)
      return {
        ...observation,
        error: { code: 'E_PACKAGE_STATE', safeMessage: safeMessage.E_PACKAGE_STATE, blockers: [] },
      }
    return result.error
      ? {
          ...observation,
          error: { ...result.error, safeMessage: safeMessage[result.error.code], blockers: [] },
        }
      : observation
  }

  private async activationFailed(
    record: StoredPackageOperation,
    directory: string,
    reconciliation: PackageActivationObservation & { error?: PackageAdminError },
  ): Promise<void> {
    const inventory = await this.options.manager.inventory(directory)
    const installed = (await this.projectInventory(record.operation.profile, inventory)).find(
      (entry) => entry.id === record.request.params.id,
    )
    await this.update(record.operation.operationId, (value) =>
      withOperationState(value, {
        state: 'failed',
        now: this.options.clock(),
        ...(installed
          ? {
              installed: {
                ...installed,
                actual: reconciliation.actual,
                ...(reconciliation.actualVersion === undefined
                  ? {}
                  : { actualVersion: reconciliation.actualVersion }),
                ...(reconciliation.actualIntegrity === undefined
                  ? {}
                  : { actualIntegrity: reconciliation.actualIntegrity }),
                ...(reconciliation.actualReason === undefined
                  ? {}
                  : { actualReason: reconciliation.actualReason }),
                ...(reconciliation.cleanupPending === undefined
                  ? {}
                  : { cleanupPending: reconciliation.cleanupPending }),
                ...(reconciliation.draining === undefined ? {} : { draining: reconciliation.draining }),
              },
            }
          : {}),
        error: reconciliation.error ?? {
          code: 'E_PACKAGE_STATE',
          safeMessage: safeMessage.E_PACKAGE_STATE,
          blockers: [],
        },
      }),
    )
    await this.clientModules.refresh(
      record.operation.profile,
      directory,
      'activation',
      typeof record.request.params.id === 'string' ? record.request.params.id : undefined,
    )
  }

  /**
   * A run() write before the manager commit. Cancel finalizes only a `received` record and decides in
   * the same serialized journal write, so leaving `received` here is the claim that makes "run started"
   * and "cancel finalized" exclusive. A terminal record is never advanced, nor a cancel-requested one
   * unless the effect already committed. Either way run() gets `undefined` and stops, and a pending
   * cancel request is finalized.
   */
  private async advance(
    operationId: string,
    state: PackageOperation['state'],
    { committed, ...next }: { recovery?: PackageOperationRecovery; committed?: boolean } = {},
  ): Promise<StoredPackageOperation | undefined> {
    const stop = (value: StoredPackageOperation) =>
      packageOperationTerminal(value.operation.state) || (!committed && value.cancelRequested === true)
    const value = await this.update(operationId, (current) =>
      stop(current) ? current : withOperationState(current, { state, now: this.options.clock(), ...next }),
    )
    if (stop(value)) await this.cancelled(operationId)
    return stop(value) ? undefined : value
  }

  private async cancelled(operationId: string): Promise<void> {
    await this.update(operationId, (value) => this.cancellation(value, true))
  }

  /** A cancellation write: it finalizes unclaimed (`received`) work, or any work when asked. */
  private cancellation(value: StoredPackageOperation, finalize = value.operation.state === 'received') {
    if (packageOperationTerminal(value.operation.state)) return value
    const error = {
      code: 'E_PACKAGE_CANCELLED' as const,
      safeMessage: safeMessage.E_PACKAGE_CANCELLED,
      blockers: [],
    }
    return withOperationState(value, {
      state: finalize ? 'cancelled' : value.operation.state,
      now: this.options.clock(),
      ...(finalize ? { error } : {}),
      cancelRequested: true,
    })
  }

  private async fail(operationId: string, error: PackageAdminError): Promise<void> {
    await this.update(operationId, (value) =>
      packageOperationTerminal(value.operation.state)
        ? value
        : withOperationState(value, { state: 'failed', now: this.options.clock(), error }),
    )
  }

  private async find(operationId: string): Promise<StoredPackageOperation | undefined> {
    for (const record of await this.options.operations.pending())
      if (record.operation.operationId === operationId) return record
    return undefined
  }

  private async update(
    operationId: string,
    mutate: (current: StoredPackageOperation) => StoredPackageOperation,
  ): Promise<StoredPackageOperation> {
    const value = await this.options.operations.update(operationId, (current) => {
      const next = mutate(current)
      return { ...next, operation: operationWithHelp(next.operation) }
    })
    for (const listener of this.listeners) {
      try {
        listener(structuredClone(value.operation))
      } catch {
        // Observation cannot change the durable operation result.
      }
    }
    return value
  }
}

export function createPackageAdminService(options: PackageAdminServiceOptions): PackageAdminService {
  return new Service({ ...options, clock: options.clock ?? (() => new Date().toISOString()) })
}

/** Register the same handler on in-process, Unix and supervisor endpoints. */
export function registerPackageAdmin(
  endpoint: LocalEndpoint,
  service: PackageAdminService,
  authority: PackageAdminAuthorityResolver,
  allowAdditiveEffects = true,
): void {
  for (const method of Object.keys(PACKAGE_ADMIN_METHODS) as PackageAdminMethodName[])
    endpoint.register(method, async (params, context) => {
      if (method === '_agnes/v1/clientModules.handoff' &&
          (!allowAdditiveEffects || context.conn.authKind !== 'local' || context.conn.credentialKind !== 'local'))
        throw rpcError('CAPABILITY_DENIED')
      if (!allowAdditiveEffects &&
          ((method.startsWith('_agnes/v1/additiveUi.') && method !== '_agnes/v1/additiveUi.list') ||
            ((method === '_agnes/v1/packages.enable' || method === '_agnes/v1/packages.update') &&
              !!params && typeof params === 'object' && 'additiveUiReviewId' in params)))
        throw rpcError('CAPABILITY_DENIED')
      const granted = authority(context)
      const result =
        method === '_agnes/v1/packages.docs.get'
          ? await service.call(method, params, granted, context.signal)
          : await service.call(method, params, granted)
      // Successful roster authorization enrolls this exact connection for profile-scoped invalidation
      // notices. Transport/auth kind alone is insufficient: Unix launchers and denied remote clients
      // can share the same profile but must not receive browser roster events.
      if (method === '_agnes/v1/clientModules.list' || method === '_agnes/v1/clientModules.listAdditive' ||
          method === '_agnes/v1/clientModules.uiEntries')
        context.conn.clientModuleNotices = true
      return result
    })
}
