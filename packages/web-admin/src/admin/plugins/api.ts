import type {
  AdditiveUiApproval,
  AdditiveUiConfirmResult,
  AdditiveUiListResult,
  AdditiveUiPreviewResult,
  AdditiveUiRevokeResult,
  AdminLoop,
  AdminModelAdapter,
  PackageActivationRequest,
  PackageCatalogDescriptor,
  PackageCatalogPage,
  PackageDocsGetParams,
  PackageDocsGetResult,
  PackageListResult,
  PackageModelUsageResult,
  PackageOperation,
  PackageOperationReceipt,
  PackagePinsInspectResult,
  PackagePinsReleaseResult,
  PackageSource,
  PluginGenerationStatus,
  PluginPublicationStatusResult,
  PluginTreeApplyResult,
  PluginTreeRollbackResult,
  PluginTreeView,
  SessionDefaultsSnapshot,
  SessionGenerationMigrationResult,
  SkinChoice,
  SkinConfigSnapshot,
} from '@agnes/protocol'
import {
  ChildEnginesSaveParams,
  ChildEnginesState,
  CompositionCapabilitySnapshot,
  isAdminLoop,
  isAdminModelAdapter,
  isSessionDefaultsSnapshot,
  PACKAGE_ADDITIVE_UI_HEADER,
  PACKAGE_DOCS_CONTEXT_HEADER,
  type PackageAdminMethodName,
  RuntimeAdminSnapshot,
  validateAgainst,
  validatePackageAdminCall,
  validatePackageAdminData,
  validatePackageCatalogSnapshotVersion,
} from '@agnes/protocol'
import { AdminApiError, invalidSelection, json, safeError } from './api-response.js'
import { docsConnectionEpochFor, readPackageDocs } from './docs-api.js'
import type { AdminContext, AdminSurfaceLinksResult } from './types.js'

export { AdminApiError } from './api-response.js'

export const ADMIN_API_ROOT = '/admin/plugins/api'

export type AdminCatalogPage = Pick<PackageCatalogPage, 'items' | 'nextCursor' | 'collections'> & {
  community?: PackageCatalogPage['communityIndex']
  communityVersion?: 2 | 3 | 4 | undefined
}

type FetchLike = typeof fetch
const DOCS_CONTEXT_HEADERS = { Accept: 'application/json', [PACKAGE_DOCS_CONTEXT_HEADER]: '1' }
const pendingContexts = new WeakMap<FetchLike, Promise<AdminContext>>()
type AdminOverview = { context: AdminContext; inventory?: PackageListResult }
const pendingOverviews = new WeakMap<FetchLike, Promise<AdminOverview>>()
const METHOD_BY_PATH = {
  'skills/import': '_agnes/v1/packages.skillImport',
  'candidates/list': '_agnes/v1/plugins.candidates.list',
  'candidates/show': '_agnes/v1/plugins.candidates.show',
  'candidates/create': '_agnes/v1/plugins.candidates.create',
  'candidates/write': '_agnes/v1/plugins.candidates.write',
  'candidates/test': '_agnes/v1/plugins.candidates.test',
  'candidates/submit': '_agnes/v1/plugins.candidates.submit',
  'candidates/approve': '_agnes/v1/plugins.candidates.approve',
  'candidates/reject': '_agnes/v1/plugins.candidates.reject',
  'catalog/list': '_agnes/v1/packages.catalog.list',
  'catalog/refresh': '_agnes/v1/packages.catalog.refresh',
  'catalog/get': '_agnes/v1/packages.catalog.get',
  list: '_agnes/v1/packages.list',
  provenance: '_agnes/v1/packages.provenance',
  'model-usage': '_agnes/v1/packages.modelUsage',
  'source-policy': '_agnes/v1/packages.sourcePolicy',
  generations: '_agnes/v1/plugins.generations',
  'publication-status': '_agnes/v1/plugins.publicationStatus',
  'sessions/migrate': '_agnes/v1/sessions.migrate',
  inspect: '_agnes/v1/packages.inspect',
  install: '_agnes/v1/packages.install',
  trust: '_agnes/v1/packages.trust',
  untrust: '_agnes/v1/packages.untrust',
  enable: '_agnes/v1/packages.enable',
  disable: '_agnes/v1/packages.disable',
  update: '_agnes/v1/packages.update',
  rollback: '_agnes/v1/packages.rollback',
  remove: '_agnes/v1/packages.remove',
  'operation/get': '_agnes/v1/packages.operation.get',
  'operation/cancel': '_agnes/v1/packages.operation.cancel',
  'pins/inspect': '_agnes/v1/packages.pins.inspect',
  'pins/release': '_agnes/v1/packages.pins.release',
  'trust-workspace': '_agnes/v1/packages.trustWorkspace',
  'application/get': '_agnes/v1/applications.get',
  'application/preview': '_agnes/v1/applications.preview',
  'application/adopt': '_agnes/v1/applications.adopt',
  'application/clear': '_agnes/v1/applications.clear',
  'additive-ui/preview': '_agnes/v1/additiveUi.preview',
  'additive-ui/confirm': '_agnes/v1/additiveUi.confirm',
  'additive-ui/approve': '_agnes/v1/additiveUi.approve',
  'additive-ui/list': '_agnes/v1/additiveUi.list',
  'additive-ui/revoke': '_agnes/v1/additiveUi.revoke',
  'skins/select': '_agnes/v1/skins.select',
  'config/get': '_agnes/v1/plugins.config.get',
  'config/validate': '_agnes/v1/plugins.config.validate',
  'config/save': '_agnes/v1/plugins.config.save',
  'tree/get': '_agnes/v1/plugins.tree.get',
  'tree/list': '_agnes/v1/plugins.tree.list',
  'tree/apply': '_agnes/v1/plugins.tree.apply',
  'tree/rollback': '_agnes/v1/plugins.tree.rollback',
} as const satisfies Record<string, PackageAdminMethodName>
type AdminPath = keyof typeof METHOD_BY_PATH

function commandId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    return `web-${crypto.randomUUID()}`
  return `web-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function intentFingerprint(value: string): string {
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    first = Math.imul(first ^ code, 0x01000193)
    second = Math.imul(second ^ code, 0x85ebca6b)
  }
  return `${value.length.toString(16)}-${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0)
    .toString(16)
    .padStart(8, '0')}`
}

/**
 * Browser-only facade over the fixed admin BFF routes. It never exposes a daemon method name,
 * source credential, or transport credential to the page.
 */
export class PluginAdminApi {
  async resolveAgent(agent: string): Promise<import('@agnes/protocol').AgentPlan> {
    return this.agentLaunch({ action: 'resolve', agent })
  }
  async prepareAgent(
    agent: string,
    workspace?: string,
  ): Promise<{
    launchTicket: string
    presentation: import('@agnes/protocol').AgentPlan
    consent?: 'covered' | 'changed' | 'unavailable'
    changes?: string[]
  }> {
    return this.agentLaunch({ action: 'prepare', agent, ...(workspace ? { workspace } : {}) })
  }
  async startAgent(
    launchTicket: string,
    operationId: string,
  ): Promise<{ sessionId: string; draft?: import('@agnes/protocol').BundleLaunch['prompt'] }> {
    return this.agentLaunch({ action: 'start', launchTicket, operationId })
  }
  async readAgent(operationId: string): Promise<{
    state: 'running' | 'completed' | 'failed' | 'unknown'
    code?: string
    cause?: string
    diagnosticId?: string
    subjects?: string[]
    sessionId?: string
    draft?: import('@agnes/protocol').BundleLaunch['prompt']
  }> {
    return this.agentLaunch({ action: 'read', operationId })
  }
  private async agentLaunch<T>(request: Record<string, unknown>): Promise<T> {
    // Keep native fetch unbound; `this.#fetch(...)` would rebind its receiver to this facade.
    const fetcher = this.#fetch
    const response = await fetcher('/api/agents/launch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ request }),
    })
    const value = await response.json()
    if (!response.ok) throw new Error(value.error?.message ?? 'CAPABILITY_DENIED')
    return value as T
  }

  readonly #fetch: FetchLike
  readonly #context: AdminContext

  constructor(context: AdminContext, fetcher: FetchLike = fetch) {
    this.#context = context
    this.#fetch = fetcher
  }

  static async context(fetcher: FetchLike = fetch): Promise<AdminContext> {
    let pending = pendingContexts.get(fetcher)
    if (!pending) {
      pending = PluginAdminApi.readContext(fetcher).finally(() => pendingContexts.delete(fetcher))
      pendingContexts.set(fetcher, pending)
    }
    // Share only in-flight I/O; never cache authority or one caller's mutable object.
    return structuredClone(await pending)
  }

  private static async readContext(fetcher: FetchLike): Promise<AdminContext> {
    const response = await fetcher(`${ADMIN_API_ROOT}/context`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: DOCS_CONTEXT_HEADERS,
    })
    const body = await json(response)
    if (!response.ok)
      throw new AdminApiError(
        safeError(body, response.status === 403 ? 'You do not have plugin admin permission.' : undefined),
      )
    if (!isContext(body))
      throw new AdminApiError({
        code: 'ADMIN_CONTEXT_INVALID',
        message: 'The admin context is invalid; reopen the page.',
      })
    return body
  }

  /** A fresh backend verification supplies matching authority and inventory in one read. */
  static async overview(fetcher: FetchLike = fetch): Promise<AdminOverview> {
    let pending = pendingOverviews.get(fetcher)
    if (!pending) {
      const request: Promise<AdminOverview> = (async () => {
        const response = await fetcher(`${ADMIN_API_ROOT}/overview`, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { ...DOCS_CONTEXT_HEADERS, [PACKAGE_ADDITIVE_UI_HEADER]: '1' },
        })
        const body = await json(response)
        if (!response.ok) throw new AdminApiError(safeError(body))
        const value = body as AdminOverview | undefined
        if (!value || !isContext(value.context))
          throw new AdminApiError({
            code: 'ADMIN_CONTEXT_INVALID',
            message: 'The admin context is invalid; reopen the page.',
          })
        if (
          Object.keys(value).some((key) => key !== 'context' && key !== 'inventory') ||
          (value.inventory !== undefined &&
            !validatePackageAdminCall('_agnes/v1/packages.list', 'result', value.inventory).ok) ||
          (!value.context.readOnly && value.inventory === undefined)
        )
          throw new AdminApiError({
            code: 'ADMIN_RESPONSE_INVALID',
            message: 'The backend returned data that cannot be verified.',
          })
        return value
      })().finally(() => {
        if (pendingOverviews.get(fetcher) === request) pendingOverviews.delete(fetcher)
      })
      pendingOverviews.set(fetcher, request)
      pending = request
    }
    return structuredClone(await pending)
  }

  /** A read asked for after a change must not join one sent before it; the next read is sent anew. */
  static forgetPendingOverview(fetcher: FetchLike = fetch): void {
    pendingOverviews.delete(fetcher)
  }

  application(): Promise<import('@agnes/protocol').ApplicationState> {
    return this.#post('application/get', { profile: this.#context.profile })
  }
  previewApplication(packageId: string): Promise<import('@agnes/protocol').ApplicationPreview> {
    return this.#post('application/preview', { profile: this.#context.profile, packageId })
  }
  adoptApplication(
    packageId: string,
    expectedRevision: number,
    consentDigest: string,
  ): Promise<import('@agnes/protocol').ApplicationState> {
    return this.#effect('application/adopt', { packageId, expectedRevision, consentDigest })
  }
  clearApplication(expectedRevision: number): Promise<import('@agnes/protocol').ApplicationState> {
    return this.#effect('application/clear', { expectedRevision })
  }
  previewAdditiveUi(packageId: string, inspectOperationId?: string): Promise<AdditiveUiPreviewResult> {
    return this.#effect('additive-ui/preview', {
      packageId,
      ...(inspectOperationId === undefined ? {} : { inspectOperationId }),
    })
  }

  confirmAdditiveUi(reviewId: string): Promise<AdditiveUiConfirmResult> {
    return this.#effect('additive-ui/confirm', { reviewId })
  }

  approveAdditiveUi(reviewId: string): Promise<AdditiveUiApproval> {
    return this.#effect('additive-ui/approve', { reviewId })
  }

  listAdditiveUiApprovals(): Promise<AdditiveUiListResult> {
    return this.#post('additive-ui/list', { profile: this.#context.profile })
  }

  revokeAdditiveUiApproval(approvalId: string): Promise<AdditiveUiRevokeResult> {
    return this.#effect('additive-ui/revoke', { approvalId })
  }
  selectSkin(expectedRevision: number, choice: SkinChoice): Promise<SkinConfigSnapshot> {
    return this.#effect('skins/select', { expectedRevision, choice })
  }
  previewRole(
    role: import('@agnes/protocol').PresentationRole,
    packageId: string,
    targetClientId: string,
  ): Promise<import('@agnes/protocol').ApplicationPreview> {
    return this.#post('application/preview', {
      profile: this.#context.profile,
      role,
      packageId,
      targetClientId,
    })
  }
  selectRole(
    role: import('@agnes/protocol').PresentationRole,
    packageId: string,
    targetClientId: string,
    expectedRevision: number,
    consentDigest: string,
  ): Promise<import('@agnes/protocol').ApplicationState> {
    return this.#effect('application/adopt', {
      role,
      packageId,
      targetClientId,
      expectedRevision,
      consentDigest,
    })
  }
  clearRole(
    role: import('@agnes/protocol').PresentationRole,
    expectedRevision: number,
  ): Promise<import('@agnes/protocol').ApplicationState> {
    return this.#effect('application/clear', { role, expectedRevision })
  }
  #candidateRead: Promise<import('@agnes/protocol').AuthoringCandidateList> | undefined

  candidatesList(): Promise<import('@agnes/protocol').AuthoringCandidateList> {
    if (this.#candidateRead) return this.#candidateRead
    this.#candidateRead = this.#post<import('@agnes/protocol').AuthoringCandidateList>('candidates/list', {
      profile: this.#context.profile,
    }).finally(() => {
      this.#candidateRead = undefined
    })
    return this.#candidateRead
  }
  async candidatesShow(candidateId: string): Promise<import('@agnes/protocol').AuthoringCandidate> {
    return this.#post('candidates/show', { profile: this.#context.profile, candidateId })
  }
  async candidatesTest(
    candidateId: string,
    expectedHash: string,
  ): Promise<import('@agnes/protocol').AuthoringCandidate> {
    return this.#effect('candidates/test', { candidateId, expectedHash })
  }
  async candidatesSubmit(
    candidateId: string,
    expectedHash: string,
  ): Promise<import('@agnes/protocol').AuthoringCandidate> {
    return this.#effect('candidates/submit', { candidateId, expectedHash })
  }
  async candidatesDecide(
    candidateId: string,
    expectedHash: string,
    reviewHash: string,
    approve: boolean,
  ): Promise<import('@agnes/protocol').AuthoringCandidate> {
    return this.#effect(approve ? 'candidates/approve' : 'candidates/reject', {
      candidateId,
      expectedHash,
      reviewHash,
    })
  }

  async publicationStatus(): Promise<PluginPublicationStatusResult> {
    return this.#post('publication-status', { profile: this.#context.profile })
  }

  async migrateSession(
    sessionId: string,
    repin?: readonly string[],
  ): Promise<SessionGenerationMigrationResult> {
    return this.#effect<{ sessionId: string; repin?: readonly string[] }, SessionGenerationMigrationResult>(
      'sessions/migrate',
      { sessionId, ...(repin?.length ? { repin } : {}) },
    )
  }

  async modelUsage(id: string): Promise<PackageModelUsageResult> {
    return this.#post('model-usage', { profile: this.#context.profile, id })
  }

  async generations(): Promise<PluginGenerationStatus> {
    return this.#post('generations', { profile: this.#context.profile })
  }

  async list(): Promise<PackageListResult> {
    return this.#post('list', { profile: this.#context.profile })
  }

  async loops(): Promise<
    SessionDefaultsSnapshot & { loops: readonly AdminLoop[]; presets?: readonly string[] }
  > {
    const body = await this.#selection('loops')
    if (
      !isSessionDefaultsSnapshot(pickDefaults(body)) ||
      !body ||
      typeof body !== 'object' ||
      !('loops' in body) ||
      !Array.isArray(body.loops) ||
      body.loops.length > 4096 ||
      !body.loops.every(isAdminLoop) ||
      ('presets' in body &&
        (!Array.isArray(body.presets) ||
          body.presets.length > 4096 ||
          !body.presets.every((preset) => isSessionDefaultsSnapshot({ revision: 0, defaults: { preset } }))))
    )
      throw invalidSelection()
    return body as SessionDefaultsSnapshot & { loops: readonly AdminLoop[]; presets?: readonly string[] }
  }

  async modelAdapters(): Promise<{ modelAdapters: readonly AdminModelAdapter[] }> {
    const body = await this.#selection('model-adapters')
    if (
      !body ||
      typeof body !== 'object' ||
      !('modelAdapters' in body) ||
      !Array.isArray(body.modelAdapters) ||
      body.modelAdapters.length > 4096 ||
      !body.modelAdapters.every(isAdminModelAdapter)
    )
      throw invalidSelection()
    return body as { modelAdapters: readonly AdminModelAdapter[] }
  }

  async saveDefaults(input: SessionDefaultsSnapshot): Promise<SessionDefaultsSnapshot> {
    if (!isSessionDefaultsSnapshot(input)) throw invalidSelection()
    const body = await this.#selection('defaults', input)
    if (!isSessionDefaultsSnapshot(body)) throw invalidSelection()
    globalThis.window?.dispatchEvent(new CustomEvent('agnes:session-configuration-changed'))
    return body
  }

  async bundles(): Promise<BundleSnapshot> {
    const body = await this.#selection('bundles')
    if (!isBundleSnapshot(body)) throw invalidSelection()
    return body
  }

  async saveBundles(input: { revision: number; bundles: string[] }): Promise<void> {
    const body = await this.#selection('bundles', input)
    if (!body || typeof body !== 'object' || !('effect' in body) || body.effect !== 'restart-required')
      throw invalidSelection()
    globalThis.window?.dispatchEvent(new CustomEvent('agnes:session-configuration-changed'))
  }

  async composition(preset?: string): Promise<import('@agnes/protocol').CompositionCapabilitySnapshot> {
    const body = await this.#selection('composition', preset ? { preset } : undefined)
    if (!validateAgainst(CompositionCapabilitySnapshot, body).ok) throw invalidSelection()
    return body as import('@agnes/protocol').CompositionCapabilitySnapshot
  }

  async runtime(): Promise<import('@agnes/protocol').RuntimeAdminSnapshot> {
    const body = await this.#selection('runtime')
    if (!validateAgainst(RuntimeAdminSnapshot, body).ok) throw invalidSelection()
    return body as import('@agnes/protocol').RuntimeAdminSnapshot
  }

  async childEngines(): Promise<ChildEnginesState> {
    const body = await this.#selection('child-engines')
    if (!validateAgainst(ChildEnginesState, body).ok) throw invalidSelection()
    return body as ChildEnginesState
  }

  async saveChildEngines(input: ChildEnginesSaveParams): Promise<ChildEnginesState> {
    if (!validateAgainst(ChildEnginesSaveParams, input).ok) throw invalidSelection()
    const body = await this.#selection('child-engines', input)
    if (!validateAgainst(ChildEnginesState, body).ok) throw invalidSelection()
    return body as ChildEnginesState
  }

  async reloadLocal(): Promise<void> {
    const fetcher = this.#fetch
    const response = await fetcher('/admin/api/reload-local', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (!response.ok) throw new AdminApiError(safeError(await json(response)))
  }

  async #selection(
    path: string,
    input?:
      | SessionDefaultsSnapshot
      | ChildEnginesSaveParams
      | { revision: number; bundles: string[] }
      | { preset: string },
  ): Promise<unknown> {
    const fetcher = this.#fetch
    const response = await fetcher(`/admin/api/${path}`, {
      method: input ? (path === 'composition' ? 'POST' : 'PUT') : 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', ...(input ? { 'Content-Type': 'application/json' } : {}) },
      ...(input ? { body: JSON.stringify(input) } : {}),
    })
    const body = await json(response)
    if (!response.ok) throw new AdminApiError(safeError(body))
    return body
  }

  async treeGet(): Promise<PluginTreeView> {
    return this.#post('tree/get', { profile: this.#context.profile })
  }

  #treeRead: Promise<PluginTreeView> | undefined
  treeList(): Promise<PluginTreeView> {
    if (this.#treeRead) return this.#treeRead
    this.#treeRead = this.#post<PluginTreeView>('tree/list', { profile: this.#context.profile }).finally(
      () => {
        this.#treeRead = undefined
      },
    )
    return this.#treeRead
  }

  async treeApply(artifact: PluginTreeView['desired']): Promise<PluginTreeApplyResult> {
    return this.#effect('tree/apply', { artifact })
  }

  async treeRollback(): Promise<PluginTreeRollbackResult> {
    return this.#effect('tree/rollback', {})
  }

  async surfaceLinks(): Promise<AdminSurfaceLinksResult> {
    const fetcher = this.#fetch
    const response = await fetcher(`${ADMIN_API_ROOT}/surfaces`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    const result = await json(response)
    if (!response.ok) throw new AdminApiError(safeError(result))
    if (!isSurfaceLinksResult(result))
      throw new AdminApiError({
        code: 'ADMIN_RESPONSE_INVALID',
        message: 'The backend returned data that cannot be verified.',
      })
    return result
  }

  #communityVersion(): 2 | 3 | 4 | undefined {
    const features = this.#context.features
    if (features?.includes('packages.community-discovery.v4')) return 4
    return features?.includes('packages.community-discovery.v3')
      ? 3
      : features?.includes('packages.community-discovery.v2')
        ? 2
        : undefined
  }

  #decodeCatalogPage(
    result: PackageCatalogPage,
    version: 2 | 3 | 4 | undefined,
    legacy: boolean,
  ): AdminCatalogPage {
    const { community, communityIndex, ...page } = result
    if (version !== undefined && communityIndex) {
      // An old overview does not prevent the BFF from downgrading against its live daemon.
      if (version !== 2 && !communityIndex.items.some((item) => item.versions?.length)) {
        if (!validatePackageCatalogSnapshotVersion(result, version)) throw invalidSelection()
        return { ...page, community: communityIndex }
      }
      if (version !== 2 && validatePackageCatalogSnapshotVersion(result, version))
        return { ...page, community: communityIndex, communityVersion: version }
      if (validatePackageCatalogSnapshotVersion(result, 2))
        return { ...page, community: communityIndex, communityVersion: 2 }
      throw invalidSelection()
    }
    return legacy && community ? { ...page, community } : page
  }

  async catalog(query?: string, cursor?: string): Promise<AdminCatalogPage> {
    const version = this.#communityVersion()
    const legacy =
      version === undefined && !!this.#context.features?.includes('packages.community-discovery.v1')
    const result = await this.#post<PackageCatalogPage>('catalog/list', {
      profile: this.#context.profile,
      ...(query ? { query } : {}),
      ...(cursor ? { cursor } : {}),
      limit: 50,
      ...(version !== undefined ? { communityVersion: version } : legacy ? { includeCommunity: true } : {}),
    })
    return this.#decodeCatalogPage(result, version, legacy)
  }

  async refreshCatalog(): Promise<AdminCatalogPage> {
    const version = this.#communityVersion()
    const result = await this.#post<PackageCatalogPage>('catalog/refresh', {
      profile: this.#context.profile,
      ...(version !== undefined ? { communityVersion: version } : {}),
    })
    return this.#decodeCatalogPage(result, version, false)
  }

  async catalogGet(id: string, version?: string): Promise<PackageCatalogDescriptor> {
    return this.#post('catalog/get', {
      profile: this.#context.profile,
      id,
      ...(version ? { version } : {}),
    })
  }

  /** The inventory view and this facade must agree while the controller replaces its connection. */
  docsConnectionEpochFor(context: AdminContext = this.#context): string | undefined {
    return docsConnectionEpochFor(this.#context, context)
  }

  /** A 404 means this connection no longer offers Docs, rather than an installed document miss. */
  docsGet(
    input: Omit<PackageDocsGetParams, 'profile'>,
    signal?: AbortSignal,
  ): Promise<PackageDocsGetResult | undefined> {
    return readPackageDocs({
      url: `${ADMIN_API_ROOT}/docs/get`,
      fetcher: this.#fetch,
      context: this.#context,
      input,
      signal,
    })
  }

  async inspect(source: PackageSource): Promise<PackageOperationReceipt> {
    return this.#effect('inspect', { source })
  }

  async skillImport(
    input: Omit<import('@agnes/protocol').SkillImportParams, 'profile' | 'clientId' | 'commandId'>,
  ): Promise<import('@agnes/protocol').SkillImportResult> {
    if (!this.#context.features?.includes('packages.skill-import.v1'))
      throw new Error('SKILL_IMPORT_UNAVAILABLE')
    return this.#effect('skills/import', input)
  }

  async install(source: PackageSource, expectedIntegrity: string): Promise<PackageOperationReceipt> {
    return this.#effect('install', { source, expectedIntegrity })
  }

  async trust(
    id: string,
    expectedIntegrity: string,
    capabilityHash: string,
  ): Promise<PackageOperationReceipt> {
    return this.#effect('trust', { id, expectedIntegrity, capabilityHash })
  }

  async untrust(
    id: string,
    expectedIntegrity: string,
    capabilityHash: string,
  ): Promise<PackageOperationReceipt> {
    return this.#effect('untrust', { id, expectedIntegrity, capabilityHash })
  }

  async enable(id: string): Promise<PackageOperationReceipt> {
    return this.#effect('enable', { id })
  }

  async enableChecked(
    id: string,
    expectedInstalledIntegrity: string,
    expectedActiveIntegrity: string | null,
    additiveUiReviewId?: string,
  ): Promise<PackageOperationReceipt> {
    return this.#effect('enable', {
      id,
      expectedInstalledIntegrity,
      expectedActiveIntegrity,
      ...(additiveUiReviewId === undefined ? {} : { additiveUiReviewId }),
    })
  }

  async disable(id: string): Promise<PackageOperationReceipt> {
    return this.#effect('disable', { id })
  }

  async update(
    id: string,
    source: PackageSource,
    expectedIntegrity: string,
    activation?: PackageActivationRequest,
    dependents?: import('@agnes/protocol').PackageUpdateParams['dependents'],
    additiveUiReviewId?: string,
  ): Promise<PackageOperationReceipt> {
    return this.#effect('update', {
      id,
      source,
      expectedIntegrity,
      ...(activation ? { activation } : {}),
      ...(dependents ? { dependents } : {}),
      ...(additiveUiReviewId === undefined ? {} : { additiveUiReviewId }),
    })
  }

  async rollback(
    id: string,
    expectedTargetIntegrity?: string,
    activation?: PackageActivationRequest,
  ): Promise<PackageOperationReceipt> {
    return this.#effect('rollback', {
      id,
      ...(expectedTargetIntegrity ? { expectedTargetIntegrity } : {}),
      ...(activation ? { activation } : {}),
    })
  }

  async remove(id: string): Promise<PackageOperationReceipt> {
    return this.#effect('remove', { id })
  }

  async operation(operationId: string): Promise<PackageOperation> {
    return this.#post('operation/get', {
      profile: this.#context.profile,
      operationId,
    })
  }

  async cancel(operationId: string): Promise<PackageOperationReceipt> {
    return this.#effect('operation/cancel', { operationId })
  }

  async pinsInspect(): Promise<PackagePinsInspectResult> {
    return this.#post('pins/inspect', { profile: this.#context.profile })
  }

  async pinsRelease(pinIds: string[]): Promise<PackagePinsReleaseResult> {
    return this.#effect<{ pinIds: string[] }, PackagePinsReleaseResult>('pins/release', { pinIds })
  }

  /** Vouch for a workspace deploy directory the runtime snapshot offered; returns the trusted hash. */
  async trustWorkspace(deployDir: string, expectedHash?: string): Promise<{ hash: string }> {
    return this.#effect<{ deployDir: string; expectedHash?: string }, { hash: string }>('trust-workspace', {
      deployDir,
      ...(expectedHash ? { expectedHash } : {}),
    })
  }

  async #effect<T extends Record<string, unknown>, R = PackageOperationReceipt>(
    path: AdminPath,
    params: T,
  ): Promise<R> {
    const payload = {
      profile: this.#context.profile,
      clientId: this.#context.clientId,
      ...params,
    }
    const storageKey = this.#intentStorageKey(path, payload)
    const storage = typeof sessionStorage === 'undefined' ? undefined : sessionStorage
    const stableCommandId = storageKey ? storage?.getItem(storageKey) || commandId() : commandId()
    if (storageKey) storage?.setItem(storageKey, stableCommandId)
    // A transport failure exits before the removal below, retaining this identity for an
    // idempotent explicit retry. A successful response clears it.
    const result = await this.#post<R>(path, {
      ...payload,
      commandId: stableCommandId,
    })
    if (storageKey) storage?.removeItem(storageKey)
    return result
  }

  #intentStorageKey(path: AdminPath, payload: object): string | undefined {
    if (!this.#context.authScope) return undefined
    return `agnes-plugin-intent:${this.#context.authScope}:${this.#context.profile}:${path}:${intentFingerprint(JSON.stringify(payload))}`
  }

  async #post<T>(path: AdminPath, body: object): Promise<T> {
    const method = METHOD_BY_PATH[path]
    if (!validatePackageAdminCall(method, 'params', body).ok)
      throw new AdminApiError({
        code: 'ADMIN_REQUEST_INVALID',
        message: 'The admin request arguments are invalid.',
      })
    // Calling a stored native fetch as `this.#fetch(...)` rebinds its receiver to this facade.
    // Keep it unbound so browser fetch retains its required global receiver.
    const fetcher = this.#fetch
    const response = await fetcher(`${ADMIN_API_ROOT}/${path}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(path === 'list' || path === 'operation/get' ? { [PACKAGE_ADDITIVE_UI_HEADER]: '1' } : {}),
      },
      body: JSON.stringify(body),
    })
    const result = await json(response)
    if (!response.ok)
      throw new AdminApiError(
        safeError(
          result,
          response.status === 403 ? 'You do not have permission to perform this action.' : undefined,
        ),
      )
    if (!validatePackageAdminCall(method, 'result', result).ok)
      throw new AdminApiError({
        code: 'ADMIN_RESPONSE_INVALID',
        message: 'The backend returned data that cannot be verified.',
      })
    return result as T
  }
}

function isContext(value: unknown): value is AdminContext {
  return validatePackageAdminData('PackageAdminContext', value).ok
}

function isSurfaceLinksResult(value: unknown): value is AdminSurfaceLinksResult {
  if (!value || typeof value !== 'object' || !('surfaces' in value)) return false
  const surfaces = (value as { surfaces?: unknown }).surfaces
  if (!Array.isArray(surfaces) || surfaces.length > 256) return false
  return surfaces.every(
    (surface) =>
      !!surface &&
      typeof surface === 'object' &&
      Object.keys(surface).length === 3 &&
      typeof surface.packageId === 'string' &&
      typeof surface.surfaceId === 'string' &&
      typeof surface.mount === 'string' &&
      /^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?)$/.test(
        surface.packageId,
      ) &&
      surface.packageId.length <= 256 &&
      /^[a-z][a-z0-9-]{0,63}$/.test(surface.surfaceId) &&
      /^\/(?!_agnes(?:\/|$))[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(surface.mount) &&
      surface.mount.length <= 256,
  )
}

function pickDefaults(value: unknown): unknown {
  if (!value || typeof value !== 'object') return undefined
  const { revision, defaults } = value as SessionDefaultsSnapshot
  return { revision, defaults }
}

export type BundleSnapshot = {
  revision: number
  bundles: string[]
  effect: 'restart-required'
  catalog: { id: string; sourcePackage: string; label?: string; displayName?: string; version?: string }[]
}
function isBundleSnapshot(value: unknown): value is BundleSnapshot {
  if (!value || typeof value !== 'object') return false
  const data = value as BundleSnapshot
  return (
    Number.isSafeInteger(data.revision) &&
    data.revision >= 0 &&
    data.effect === 'restart-required' &&
    Array.isArray(data.bundles) &&
    data.bundles.length <= 64 &&
    data.bundles.every((id) => typeof id === 'string' && id.length <= 512) &&
    Array.isArray(data.catalog) &&
    data.catalog.length <= 4096 &&
    data.catalog.every(
      (entry) =>
        !!entry &&
        typeof entry.id === 'string' &&
        entry.id.length <= 512 &&
        typeof entry.sourcePackage === 'string' &&
        entry.sourcePackage.length <= 256,
    )
  )
}
