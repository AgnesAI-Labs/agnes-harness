import type { AdditiveServiceAdmission, AdditiveServiceProof } from '@agnes/host'
import type { InstalledInventory, PackageManager } from '@agnes/package-manager'
import {
  type ClientModuleEffectCallParams,
  type ClientModuleReadParams,
  type ClientModuleReadResult,
  type ClientModuleRosterRow,
  type ClientModuleServiceCallParams,
  type ExtensionCallResult,
  jcs,
  projectAdditiveClientModuleRows,
  projectClientModuleRows,
  rpcError,
  validatePackageAdminCall,
} from '@agnes/protocol'
import { type AdditiveUiObservation, declaredAdditiveBackend } from './additive-ui.js'
import type { Applications } from './applications.js'
import { callBuiltinClientQuery } from './builtin-client-services.js'
import { isAdditiveAssetPath } from './client-asset-reads.js'
import type { ClientModuleRegistry, ClientModulesChanged } from './client-modules.js'
import type { PackageActivationObservation } from './handler.js'
import type { PackageAdminAuthority } from './permissions.js'
import type { PackageProfileDirectory } from './project.js'

export type AdditiveClientServiceProof = Pick<AdditiveServiceProof, 'profile' | 'rowId' | 'bindingDigest' | 'extension' | 'service'>
export type AdditiveStreamSelector = Readonly<{
  profile: string
  rowId: string
  revision: string
  contentDigest: string
  bindingDigest: string
  owner: string
  name: string
}>
export type AdditiveStreamProjection = Readonly<{
  row: ClientModuleRosterRow
  backendRows: readonly string[]
  sourceDirectory: string
  treeIntegrity: string
}>
type BridgeRequest = Pick<AdditiveClientServiceProof, 'profile' | 'rowId' | 'service'> &
  Partial<Pick<AdditiveClientServiceProof, 'bindingDigest' | 'extension'>> & { sessionId?: string }
type ClientBridgeTarget = Readonly<{ packageId: string; extension: string }>
export type ClientServiceDispatch = (
  input: ClientModuleServiceCallParams & ClientBridgeTarget,
  additive?: AdditiveServiceAdmission,
) => Promise<ExtensionCallResult>
export type ClientEffectDispatch = (
  input: ClientModuleEffectCallParams & ClientBridgeTarget,
  authority: PackageAdminAuthority,
  additive?: AdditiveServiceAdmission,
) => Promise<ExtensionCallResult>

type Options = {
  manager: PackageManager
  profileDirectory: PackageProfileDirectory
  actual(profile: string, packageId: string): Promise<PackageActivationObservation | undefined>
  presentation(profile: string, inventory: InstalledInventory): ReturnType<Applications['observePresentation']>
  additive(profile: string, directory: string, inventory: InstalledInventory): Promise<AdditiveUiObservation>
  callService?: ClientServiceDispatch | undefined
  callEffect?: ClientEffectDispatch | undefined
}

type RosterInput = Parameters<ClientModuleRegistry['list']>[0]

export class PackageClientModules {
  constructor(readonly registry: ClientModuleRegistry, private readonly options: Options) {}

  private input(scope: { profile: string; sessionId?: string }, profileDirectory: string,
    inventory: InstalledInventory, additive: boolean): RosterInput {
    const { profile } = scope
    return {
      profile, profileDirectory, inventory,
      ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
      actual: (id) => this.options.actual(profile, id),
      refreshInventory: (purpose) => this.options.manager.inventory(profileDirectory, { fresh: true, ...(purpose ? { purpose } : {}) }),
      presentation: (current) => this.options.presentation(profile, current),
      ...(additive ? { additive: (current: InstalledInventory) => this.options.additive(profile, profileDirectory, current) } : {}),
    }
  }

  async list(scope: { profile: string; sessionId?: string }, additive = false) {
    const directory = await this.options.profileDirectory(scope.profile)
    // Display reads can reuse a complete inventory until the lock, policy or sources change.
    const inventory = await this.options.manager.inventory(directory, { settled: true })
    const result = await this.registry.list(this.input(scope, directory, inventory, additive))
    return additive ? projectAdditiveClientModuleRows({ ...result, rows: result.rows ?? [] }) : projectClientModuleRows(result)
  }

  async read(params: ClientModuleReadParams): Promise<ClientModuleReadResult> {
    try {
      const directory = await this.options.profileDirectory(params.profile)
      const inventory = await this.options.manager.inventory(directory, { settled: true })
      const additive = params.purpose === 'document' && isAdditiveAssetPath(params.path)
      return await this.registry.read({
        ...params,
        ...this.input(params, directory, inventory, additive),
        assetAdapterScope: this,
      })
    } catch { return { found: false } }
  }

  private async serviceTarget(params: BridgeRequest): Promise<ClientBridgeTarget & { proof?: AdditiveServiceProof }> {
    const directory = await this.options.profileDirectory(params.profile)
    const inventory = await this.options.manager.inventory(directory, { fresh: true })
    const roster = await this.registry.list(this.input(params, directory, inventory, params.bindingDigest !== undefined))
    const row = roster.rows?.find((candidate) => {
      const { documentAdmission } = candidate
      return candidate.rowId === params.rowId && candidate.enabled && candidate.phase === 'ready' &&
        documentAdmission !== undefined && (documentAdmission.kind === 'approved-additive'
          ? params.bindingDigest === documentAdmission.bindingDigest : params.bindingDigest === undefined) &&
        candidate.services?.includes(params.service)
    })
    // A client cannot borrow a service declared by a sibling extension from the same package.
    if (!row?.packageId || !row.extIds?.includes(row.moduleName)) throw rpcError('CAPABILITY_DENIED')
    const target = { packageId: row.packageId, extension: row.moduleName }
    if (params.bindingDigest === undefined) return target
    if (
      roster.additiveAuthority === 'unavailable' ||
      row.documentAdmission?.kind !== 'approved-additive' ||
      !row.revision ||
      row.binding?.profileId !== params.profile || row.binding.availability !== 'active' ||
      (params.extension !== undefined && row.moduleName !== params.extension)
    ) throw rpcError('CAPABILITY_DENIED')
    const installed = inventory.packages.find((pkg) => pkg.id === row.packageId && pkg.entry.integrity === row.revision)
    const backendRows = installed && declaredAdditiveBackend(installed, row.rowId)
    if (!backendRows) throw rpcError('CAPABILITY_DENIED')
    return {
      ...target,
      proof: Object.freeze({
        ...target,
        profile: params.profile,
        rowId: row.rowId,
        bindingDigest: row.documentAdmission.bindingDigest,
        integrity: row.revision,
        service: params.service,
        backendRows: Object.freeze(backendRows),
      }),
    }
  }

  private admission(proof: AdditiveServiceProof, sessionId?: string): AdditiveServiceAdmission {
    const expected = jcs(proof)
    return {
      proof,
      revalidate: async () => {
        const current = await this.serviceTarget({ ...proof, ...(sessionId ? { sessionId } : {}) })
        if (!current.proof || jcs(current.proof) !== expected) throw rpcError('CAPABILITY_DENIED')
      },
    }
  }

  async callService(params: ClientModuleServiceCallParams): Promise<ExtensionCallResult> {
    if (params.bindingDigest === undefined) {
      const builtin = callBuiltinClientQuery(params, this.options.callService)
      if (builtin) return builtin
    }
    const { proof, ...target } = await this.serviceTarget(params)
    if (!this.options.callService) throw rpcError('CAPABILITY_DENIED')
    const request = { ...params, ...target }
    const result = proof
      ? await this.options.callService(request, this.admission(proof, params.sessionId))
      : await this.options.callService(request)
    if (!validatePackageAdminCall('_agnes/v1/clientModules.callService', 'result', result).ok)
      throw rpcError('INTERNAL_ERROR')
    return result
  }

  async callEffect(params: ClientModuleEffectCallParams, authority: PackageAdminAuthority): Promise<ExtensionCallResult> {
    const { proof, ...target } = await this.serviceTarget(params)
    if (!this.options.callEffect) throw rpcError('CAPABILITY_DENIED')
    const request = { ...params, ...target }
    const result = proof
      ? await this.options.callEffect(request, authority, this.admission(proof, params.sessionId))
      : await this.options.callEffect(request, authority)
    if (!validatePackageAdminCall('_agnes/v1/clientModules.callEffect', 'result', result).ok)
      throw rpcError('INTERNAL_ERROR')
    return result
  }

  async authorizeAdditiveClient(input: AdditiveClientServiceProof): Promise<AdditiveServiceAdmission> {
    const { proof } = await this.serviceTarget(input)
    if (!proof) throw rpcError('CAPABILITY_DENIED')
    return this.admission(proof)
  }

  async authorizeAdditiveStream(input: AdditiveStreamSelector): Promise<AdditiveStreamProjection> {
    const directory = await this.options.profileDirectory(input.profile)
    const inventory = await this.options.manager.inventory(directory, { fresh: true, purpose: 'asset-delivery' })
    const roster = await this.registry.list(this.input({ profile: input.profile }, directory, inventory, true))
    const row = roster.rows.find((item) => item.rowId === input.rowId)
    if (roster.additiveAuthority === 'unavailable' || !row?.packageId || !row.enabled || row.phase !== 'ready' ||
        row.binding?.profileId !== input.profile || row.binding.availability !== 'active' ||
        row.binding.lifetime !== 'profile' || row.documentAdmission?.kind !== 'approved-additive' ||
        row.documentAdmission.bindingDigest !== input.bindingDigest ||
        row.revision !== input.revision || row.contentDigest !== input.contentDigest ||
        row.moduleName !== input.owner || !row.extIds?.includes(input.owner) || !row.streams?.includes(input.name))
      throw rpcError('CAPABILITY_DENIED')
    const installed = inventory.packages.find((item) => item.id === row.packageId)
    const backendRows = installed && declaredAdditiveBackend(installed, row.rowId)
    if (!installed?.directory || !installed.entry.treeIntegrity || !backendRows?.length ||
        installed.entry.integrity !== row.revision)
      throw rpcError('CAPABILITY_DENIED')
    return { row, backendRows, sourceDirectory: installed.directory, treeIntegrity: installed.entry.treeIntegrity }
  }

  async refresh(profile: string, directory: string, reason: ClientModulesChanged['reason'], packageId?: string): Promise<void> {
    try {
      const inventory = await this.options.manager.inventory(directory)
      await this.registry.refresh(this.input({ profile }, directory, inventory, true), reason, packageId)
    } catch {
      // The package transition is durable. A later read retries reconstruction and fails closed.
    }
  }
}
