import {
  type AdditiveServiceAdmission,
  type AdditiveServiceProof,
  additiveUiBindingDigest,
  createPackageUiApprovalAssertion,
} from '@agnes/host'
import { type InstalledInventory, type PackageManager, withLock } from '@agnes/package-manager'
import {
  type AdditiveUiReview,
  type ClientModuleEffectCallParams,
  type ClientModuleHandoffParams,
  type ClientModuleHandoffResult,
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
import {
  type AdditiveUiObservation,
  declaredAdditiveBackend,
  declaredAdditiveHandoffs,
} from './additive-ui.js'
import type { Applications } from './applications.js'
import { callBuiltinClientQuery } from './builtin-client-services.js'
import { isAdditiveAssetPath } from './client-asset-reads.js'
import type { ClientModuleRegistry, ClientModulesChanged } from './client-modules.js'
import type { PackageActivationObservation } from './handler.js'
import type { PackageAdminAuthority } from './permissions.js'
import type { PackageProfileDirectory } from './project.js'

export type AdditiveClientServiceProof = Pick<
  AdditiveServiceProof,
  'profile' | 'rowId' | 'bindingDigest' | 'extension' | 'service'
>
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

export type ClientModuleHandoffRequest = Readonly<
  Pick<ClientModuleHandoffParams, 'rowId' | 'bindingDigest' | 'operationId' | 'taskRef' | 'locale'> & {
    profileId: string
    actor: string
    approvalId: string
    packageName: string
    inventoryId: string
    generation: number
    action: Readonly<NonNullable<AdditiveUiReview['handoffs']>[number]>
  }
>

export type ClientModuleHandoffAdmission = Readonly<{
  prepare: AdditiveServiceAdmission
  start: AdditiveServiceAdmission
  withAuthorization<T>(commit: () => Promise<T>): Promise<T>
}>

export type ClientModuleHandoffDispatch = (
  request: ClientModuleHandoffRequest,
  admission: ClientModuleHandoffAdmission,
) => Promise<ClientModuleHandoffResult>

type HandoffSelector = Pick<ClientModuleHandoffParams, 'profile' | 'rowId' | 'bindingDigest' | 'actionId'>
type HandoffTarget = Pick<
  ClientModuleHandoffRequest,
  'action' | 'generation' | 'approvalId' | 'packageName' | 'inventoryId'
> & {
  proof: Omit<AdditiveServiceProof, 'service'>
}

type Options = {
  manager: PackageManager
  profileDirectory: PackageProfileDirectory
  actual(profile: string, packageId: string): Promise<PackageActivationObservation | undefined>
  presentation(
    profile: string,
    inventory: InstalledInventory,
  ): ReturnType<Applications['observePresentation']>
  additive(profile: string, directory: string, inventory: InstalledInventory): Promise<AdditiveUiObservation>
  callService?: ClientServiceDispatch | undefined
  callEffect?: ClientEffectDispatch | undefined
  executeHandoff?: ClientModuleHandoffDispatch | undefined
  workerGeneration?: (() => number | undefined) | undefined
}

type RosterInput = Parameters<ClientModuleRegistry['list']>[0]

export class PackageClientModules {
  constructor(
    readonly registry: ClientModuleRegistry,
    private readonly options: Options,
  ) {}

  private input(
    scope: { profile: string; sessionId?: string },
    profileDirectory: string,
    inventory: InstalledInventory,
    additive: boolean,
  ): RosterInput {
    const { profile } = scope
    return {
      profile,
      profileDirectory,
      inventory,
      ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
      actual: (id) => this.options.actual(profile, id),
      refreshInventory: (purpose) =>
        this.options.manager.inventory(profileDirectory, { fresh: true, ...(purpose ? { purpose } : {}) }),
      presentation: (current) => this.options.presentation(profile, current),
      ...(additive
        ? {
            additive: (current: InstalledInventory) =>
              this.options.additive(profile, profileDirectory, current),
          }
        : {}),
    }
  }

  async list(scope: { profile: string; sessionId?: string }, additive = false) {
    const directory = await this.options.profileDirectory(scope.profile)
    // Display reads can reuse a complete inventory until the lock, policy or sources change.
    const inventory = await this.options.manager.inventory(directory, { settled: true })
    const result = await this.registry.list(this.input(scope, directory, inventory, additive))
    if (!additive) return projectClientModuleRows(result)
    const rows = result.rows ?? []
    return projectAdditiveClientModuleRows({
      ...result,
      rows: this.options.executeHandoff
        ? rows
        : rows.map(({ handoffActions: _handoffActions, ...row }) => row),
    })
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
    } catch {
      return { found: false }
    }
  }

  private async serviceTarget(
    params: BridgeRequest,
  ): Promise<ClientBridgeTarget & { proof?: AdditiveServiceProof }> {
    const directory = await this.options.profileDirectory(params.profile)
    const inventory = await this.options.manager.inventory(directory, { fresh: true })
    const roster = await this.registry.list(
      this.input(params, directory, inventory, params.bindingDigest !== undefined),
    )
    const row = roster.rows?.find((candidate) => {
      const { documentAdmission } = candidate
      return (
        candidate.rowId === params.rowId &&
        candidate.enabled &&
        candidate.phase === 'ready' &&
        documentAdmission !== undefined &&
        (documentAdmission.kind === 'approved-additive'
          ? params.bindingDigest === documentAdmission.bindingDigest
          : params.bindingDigest === undefined) &&
        candidate.services?.includes(params.service)
      )
    })
    // A client cannot borrow a service declared by a sibling extension from the same package.
    if (!row?.packageId || !row.extIds?.includes(row.moduleName)) throw rpcError('CAPABILITY_DENIED')
    const target = { packageId: row.packageId, extension: row.moduleName }
    if (params.bindingDigest === undefined) return target
    if (
      roster.additiveAuthority === 'unavailable' ||
      row.documentAdmission?.kind !== 'approved-additive' ||
      !row.revision ||
      row.binding?.profileId !== params.profile ||
      row.binding.availability !== 'active' ||
      (params.extension !== undefined && row.moduleName !== params.extension)
    )
      throw rpcError('CAPABILITY_DENIED')
    const installed = inventory.packages.find(
      (pkg) => pkg.id === row.packageId && pkg.entry.integrity === row.revision,
    )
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

  async callEffect(
    params: ClientModuleEffectCallParams,
    authority: PackageAdminAuthority,
  ): Promise<ExtensionCallResult> {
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

  private async handoffTarget(params: HandoffSelector, directory: string): Promise<HandoffTarget> {
    const generation = this.options.workerGeneration?.()
    if (generation === undefined)
      throw rpcError('SEMANTIC_REJECTED', { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' })
    const inventory = await this.options.manager.inventory(directory, { fresh: true })
    const observation = await this.options.additive(params.profile, directory, inventory)
    if (observation.kind !== 'available')
      throw rpcError('SEMANTIC_REJECTED', { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' })
    const grant = observation.approvals.find(
      (candidate) =>
        candidate.rowId === params.rowId &&
        additiveUiBindingDigest(params.profile, candidate) === params.bindingDigest,
    )
    if (!grant) throw rpcError('CAPABILITY_DENIED')
    const roster = await this.registry.list(this.input(params, directory, inventory, true))
    if (roster.additiveAuthority === 'unavailable' || !(await observation.current()))
      throw rpcError('SEMANTIC_REJECTED', { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' })
    const row = roster.rows?.find((candidate) => candidate.rowId === params.rowId)
    if (
      row?.packageId !== grant.packageId ||
      row.revision !== grant.integrity ||
      !row.enabled ||
      row.phase !== 'ready' ||
      row.binding?.profileId !== params.profile ||
      row.binding.availability !== 'active' ||
      row.binding.lifetime !== 'profile' ||
      row.binding.owner !== row.rowId ||
      row.binding.packageId !== grant.packageId ||
      row.binding.integrity !== grant.integrity ||
      row.documentAdmission?.kind !== 'approved-additive' ||
      row.documentAdmission.bindingDigest !== params.bindingDigest
    )
      throw rpcError('SEMANTIC_REJECTED', { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' })
    if (this.options.workerGeneration?.() !== generation)
      throw rpcError('SEMANTIC_REJECTED', { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' })
    if (!row.handoffActions?.includes(params.actionId) || !row.extIds?.includes(row.moduleName))
      throw rpcError('CAPABILITY_DENIED')
    const installed = inventory.packages.find(
      (item) => item.id === row.packageId && item.entry.integrity === row.revision,
    )
    const action =
      installed && declaredAdditiveHandoffs(installed, row.rowId)?.find((item) => item.id === params.actionId)
    const backendRows = installed && declaredAdditiveBackend(installed, row.rowId)
    if (
      !action ||
      !backendRows?.length ||
      !installed?.entry.agents?.some((agent) => agent.ref === action.agent)
    )
      throw rpcError('CAPABILITY_DENIED')
    return {
      action,
      generation,
      approvalId: grant.approvalId,
      packageName: grant.packageId,
      inventoryId: grant.integrity,
      proof: {
        profile: params.profile,
        rowId: row.rowId,
        packageId: grant.packageId,
        integrity: grant.integrity,
        extension: row.moduleName,
        bindingDigest: params.bindingDigest,
        backendRows: Object.freeze(backendRows),
      },
    }
  }

  private handoffAdmission(
    params: HandoffSelector,
    directory: string,
    expected: HandoffTarget,
  ): ClientModuleHandoffAdmission {
    const identity = jcs(expected)
    const assertApproval = createPackageUiApprovalAssertion(directory, params.profile)
    const revalidate = async () => {
      const current = await this.handoffTarget(params, directory)
      if (current.generation !== expected.generation)
        throw rpcError('SEMANTIC_REJECTED', { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' })
      if (jcs(current) !== identity) throw rpcError('CAPABILITY_DENIED')
    }
    return {
      prepare: { proof: Object.freeze({ ...expected.proof, service: expected.action.prepare }), revalidate },
      start: { proof: Object.freeze({ ...expected.proof, service: expected.action.start }), revalidate },
      withAuthorization: async (commit) => {
        await revalidate()
        return withLock(directory, () => {
          if (this.options.workerGeneration?.() !== expected.generation)
            throw rpcError('SEMANTIC_REJECTED', { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' })
          try {
            assertApproval(expected.proof)
          } catch {
            throw rpcError('CAPABILITY_DENIED')
          }
          return commit()
        })
      },
    }
  }

  async handoff(
    params: ClientModuleHandoffParams,
    authority: PackageAdminAuthority,
  ): Promise<ClientModuleHandoffResult> {
    if (params.taskRef === undefined && params.locale !== undefined) throw rpcError('INVALID_PARAMS')
    if (authority.installer === 'agent' || !this.options.executeHandoff) throw rpcError('CAPABILITY_DENIED')
    const { profile, rowId, bindingDigest, actionId, operationId, taskRef, locale } = params
    const selector = { profile, rowId, bindingDigest, actionId }
    const directory = await this.options.profileDirectory(profile)
    const { proof, ...target } = await this.handoffTarget(selector, directory)
    const result = await this.options.executeHandoff(
      {
        profileId: profile,
        rowId,
        bindingDigest,
        operationId,
        ...target,
        actor: authority.principalId,
        ...(taskRef === undefined ? {} : { taskRef, locale: locale ?? 'en' }),
      },
      this.handoffAdmission(selector, directory, { ...target, proof }),
    )
    if (!validatePackageAdminCall('_agnes/v1/clientModules.handoff', 'result', result).ok)
      throw rpcError('INTERNAL_ERROR')
    return result
  }

  async authorizeClientModuleHandoff(
    request: ClientModuleHandoffRequest,
  ): Promise<ClientModuleHandoffAdmission> {
    const { profileId: profile, rowId, bindingDigest, action, approvalId, packageName, inventoryId } = request
    const selector = { profile, rowId, bindingDigest, actionId: action.id }
    const directory = await this.options.profileDirectory(profile)
    const current = await this.handoffTarget(selector, directory)
    if (
      current.approvalId !== approvalId ||
      current.packageName !== packageName ||
      current.inventoryId !== inventoryId ||
      jcs(current.action) !== jcs(action)
    )
      throw rpcError('CAPABILITY_DENIED')
    return this.handoffAdmission(selector, directory, current)
  }

  async authorizeAdditiveClient(input: AdditiveClientServiceProof): Promise<AdditiveServiceAdmission> {
    const { proof } = await this.serviceTarget(input)
    if (!proof) throw rpcError('CAPABILITY_DENIED')
    return this.admission(proof)
  }

  async authorizeAdditiveStream(input: AdditiveStreamSelector): Promise<AdditiveStreamProjection> {
    const directory = await this.options.profileDirectory(input.profile)
    const inventory = await this.options.manager.inventory(directory, {
      fresh: true,
      purpose: 'asset-delivery',
    })
    const roster = await this.registry.list(
      this.input({ profile: input.profile }, directory, inventory, true),
    )
    const row = roster.rows.find((item) => item.rowId === input.rowId)
    if (
      roster.additiveAuthority === 'unavailable' ||
      !row?.packageId ||
      !row.enabled ||
      row.phase !== 'ready' ||
      row.binding?.profileId !== input.profile ||
      row.binding.availability !== 'active' ||
      row.binding.lifetime !== 'profile' ||
      row.documentAdmission?.kind !== 'approved-additive' ||
      row.documentAdmission.bindingDigest !== input.bindingDigest ||
      row.revision !== input.revision ||
      row.contentDigest !== input.contentDigest ||
      row.moduleName !== input.owner ||
      !row.extIds?.includes(input.owner) ||
      !row.streams?.includes(input.name)
    )
      throw rpcError('CAPABILITY_DENIED')
    const installed = inventory.packages.find((item) => item.id === row.packageId)
    const backendRows = installed && declaredAdditiveBackend(installed, row.rowId)
    if (
      !installed?.directory ||
      !installed.entry.treeIntegrity ||
      !backendRows?.length ||
      installed.entry.integrity !== row.revision
    )
      throw rpcError('CAPABILITY_DENIED')
    return {
      row,
      backendRows,
      sourceDirectory: installed.directory,
      treeIntegrity: installed.entry.treeIntegrity,
    }
  }

  async refresh(
    profile: string,
    directory: string,
    reason: ClientModulesChanged['reason'],
    packageId?: string,
  ): Promise<void> {
    try {
      const inventory = await this.options.manager.inventory(directory)
      await this.registry.refresh(this.input({ profile }, directory, inventory, true), reason, packageId)
    } catch {
      // The package transition is durable. A later read retries reconstruction and fails closed.
    }
  }
}
