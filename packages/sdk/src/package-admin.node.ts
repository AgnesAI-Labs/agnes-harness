import type {
  PackageCatalogDescriptor,
  PackageCatalogGetParams,
  PackageCatalogListParams,
  PackageCatalogPage,
  PackageCatalogRefreshParams,
  PackageDisableParams,
  PackageEnableParams,
  PackageInspectParams,
  PackageInstallParams,
  PackageListParams,
  PackageListResult,
  PackageModelUsageResult,
  PackageOperation,
  PackageOperationCancelParams,
  PackageOperationGetParams,
  PackageOperationReceipt,
  PackagePinsInspectParams,
  PackagePinsInspectResult,
  PackagePinsReleaseParams,
  PackagePinsReleaseResult,
  PackageProvenanceParams,
  PackageRemoveParams,
  PackageRollbackParams,
  PackageTrustParams,
  PackageTrustWorkspaceParams,
  PackageTrustWorkspaceResult,
  PackageUntrustParams,
  PackageUpdateParams,
  PluginGenerationStatus,
  PluginPublicationStatusResult,
  PluginTreeApplyParams,
  PluginTreeApplyResult,
  PluginTreeRollbackParams,
  PluginTreeRollbackResult,
  PluginTreeView,
  SessionGenerationMigrationParams,
  SessionGenerationMigrationResult,
  SkillImportParams,
  SkillImportResult,
} from '@agnes/protocol'
export type PackageAdminRpc = Readonly<{
  call<T>(method: string, params: unknown, options?: { timeoutMs?: number }): Promise<T>
}>
type Disposer = () => void

export type PackageOperationSubscriptionOptions = {
  /** Polling preserves progress recovery across reconnects until progress notifications are available. */
  intervalMs?: number
  signal?: AbortSignal
  onError?: (error: unknown) => void
}

export type PackageAdminClient = Readonly<{
  skillImport(params: SkillImportParams): Promise<SkillImportResult>
  catalog: Readonly<{
    list(params: PackageCatalogListParams): Promise<PackageCatalogPage>
    refresh(params: PackageCatalogRefreshParams): Promise<PackageCatalogPage>
    get(params: PackageCatalogGetParams): Promise<PackageCatalogDescriptor>
  }>
  publicationStatus(params: PackageListParams): Promise<PluginPublicationStatusResult>
  migrateSession(params: SessionGenerationMigrationParams): Promise<SessionGenerationMigrationResult>
  generations(params: PackageListParams): Promise<PluginGenerationStatus>
  /** What background model calls of one plugin used in the last 30 days, by model. */
  modelUsage(params: PackageProvenanceParams): Promise<PackageModelUsageResult>
  list(params: PackageListParams): Promise<PackageListResult>
  inspect(params: PackageInspectParams): Promise<PackageOperationReceipt>
  install(params: PackageInstallParams): Promise<PackageOperationReceipt>
  trust(params: PackageTrustParams): Promise<PackageOperationReceipt>
  untrust(params: PackageUntrustParams): Promise<PackageOperationReceipt>
  trustWorkspace(params: PackageTrustWorkspaceParams): Promise<PackageTrustWorkspaceResult>
  enable(params: PackageEnableParams): Promise<PackageOperationReceipt>
  disable(params: PackageDisableParams): Promise<PackageOperationReceipt>
  update(params: PackageUpdateParams): Promise<PackageOperationReceipt>
  rollback(params: PackageRollbackParams): Promise<PackageOperationReceipt>
  remove(params: PackageRemoveParams): Promise<PackageOperationReceipt>
  operation: Readonly<{
    get(params: PackageOperationGetParams): Promise<PackageOperation>
    cancel(params: PackageOperationCancelParams): Promise<PackageOperationReceipt>
    subscribe(
      params: PackageOperationGetParams,
      onProgress: (operation: PackageOperation) => void,
      options?: PackageOperationSubscriptionOptions,
    ): Promise<Disposer>
  }>
  pins: Readonly<{
    inspect(params: PackagePinsInspectParams): Promise<PackagePinsInspectResult>
    release(params: PackagePinsReleaseParams): Promise<PackagePinsReleaseResult>
  }>
  config: Readonly<{
    get(
      params: import('@agnes/protocol').PluginConfigGetParams,
    ): Promise<import('@agnes/protocol').PluginConfigSnapshot>
    validate(
      params: import('@agnes/protocol').PluginConfigValidateParams,
    ): Promise<import('@agnes/protocol').PluginConfigValidation>
    save(
      params: import('@agnes/protocol').PluginConfigSaveParams,
    ): Promise<import('@agnes/protocol').PluginConfigSaveResult>
  }>
  tree: Readonly<{
    get(params: PackageListParams): Promise<PluginTreeView>
    list(params: PackageListParams): Promise<PluginTreeView>
    apply(params: PluginTreeApplyParams): Promise<PluginTreeApplyResult>
    rollback(params: PluginTreeRollbackParams): Promise<PluginTreeRollbackResult>
  }>
}>

const TERMINAL_OPERATION_STATES = new Set<PackageOperation['state']>([
  'completed',
  'failed',
  'cancelled',
  'rolled-back',
])
const DEFAULT_POLL_INTERVAL_MS = 500

function validPollInterval(intervalMs: number): boolean {
  return Number.isSafeInteger(intervalMs) && intervalMs >= 50 && intervalMs <= 60_000
}

/**
 * The admin SDK is intentionally a Node-only handle. Every effect retains the protocol's explicit
 * clientId/commandId fields; the helper never mints or substitutes them because that would weaken
 * daemon-side idempotency binding.
 */
export function createPackageAdminClient(client: PackageAdminRpc): PackageAdminClient {
  const get = (params: PackageOperationGetParams): Promise<PackageOperation> =>
    client.call('_agnes/v1/packages.operation.get', params)

  return Object.freeze({
    skillImport: (params: SkillImportParams): Promise<SkillImportResult> =>
      params.action === 'prepare'
        ? client.call('_agnes/v1/packages.skillImport', params, { timeoutMs: 300_000 })
        : client.call('_agnes/v1/packages.skillImport', params),
    catalog: Object.freeze({
      list: (params: PackageCatalogListParams): Promise<PackageCatalogPage> =>
        client.call('_agnes/v1/packages.catalog.list', params),
      refresh: (params: PackageCatalogRefreshParams): Promise<PackageCatalogPage> =>
        client.call('_agnes/v1/packages.catalog.refresh', params, { timeoutMs: 30_000 }),
      get: (params: PackageCatalogGetParams): Promise<PackageCatalogDescriptor> =>
        client.call('_agnes/v1/packages.catalog.get', params),
    }),
    publicationStatus: (params: PackageListParams): Promise<PluginPublicationStatusResult> =>
      client.call('_agnes/v1/plugins.publicationStatus', params),
    migrateSession: (params: SessionGenerationMigrationParams): Promise<SessionGenerationMigrationResult> =>
      client.call('_agnes/v1/sessions.migrate', params),
    generations: (params: PackageListParams): Promise<PluginGenerationStatus> =>
      client.call('_agnes/v1/plugins.generations', params),
    modelUsage: (params: PackageProvenanceParams): Promise<PackageModelUsageResult> =>
      client.call('_agnes/v1/packages.modelUsage', params),
    list: (params: PackageListParams): Promise<PackageListResult> =>
      client.call('_agnes/v1/packages.list', params),
    inspect: (params: PackageInspectParams): Promise<PackageOperationReceipt> =>
      client.call('_agnes/v1/packages.inspect', params),
    install: (params: PackageInstallParams): Promise<PackageOperationReceipt> =>
      client.call('_agnes/v1/packages.install', params),
    trust: (params: PackageTrustParams): Promise<PackageOperationReceipt> =>
      client.call('_agnes/v1/packages.trust', params),
    untrust: (params: PackageUntrustParams): Promise<PackageOperationReceipt> =>
      client.call('_agnes/v1/packages.untrust', params),
    trustWorkspace: (params: PackageTrustWorkspaceParams): Promise<PackageTrustWorkspaceResult> =>
      client.call('_agnes/v1/packages.trustWorkspace', params),
    enable: (params: PackageEnableParams): Promise<PackageOperationReceipt> =>
      client.call('_agnes/v1/packages.enable', params),
    disable: (params: PackageDisableParams): Promise<PackageOperationReceipt> =>
      client.call('_agnes/v1/packages.disable', params),
    update: (params: PackageUpdateParams): Promise<PackageOperationReceipt> =>
      client.call('_agnes/v1/packages.update', params),
    rollback: (params: PackageRollbackParams): Promise<PackageOperationReceipt> =>
      client.call('_agnes/v1/packages.rollback', params),
    remove: (params: PackageRemoveParams): Promise<PackageOperationReceipt> =>
      client.call('_agnes/v1/packages.remove', params),
    operation: Object.freeze({
      get,
      cancel: (params: PackageOperationCancelParams): Promise<PackageOperationReceipt> =>
        client.call('_agnes/v1/packages.operation.cancel', params),
      subscribe: async (
        params: PackageOperationGetParams,
        onProgress: (operation: PackageOperation) => void,
        options: PackageOperationSubscriptionOptions = {},
      ): Promise<Disposer> => {
        const intervalMs = options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS
        if (!validPollInterval(intervalMs)) throw new TypeError('invalid package operation poll interval')
        if (options.signal?.aborted) return () => undefined

        let disposed = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const dispose = (): void => {
          if (disposed) return
          disposed = true
          if (timer) clearTimeout(timer)
          timer = undefined
          options.signal?.removeEventListener('abort', dispose)
        }
        const poll = async (): Promise<void> => {
          if (disposed) return
          try {
            const operation = await get(params)
            if (disposed) return
            onProgress(operation)
            if (TERMINAL_OPERATION_STATES.has(operation.state)) {
              dispose()
              return
            }
          } catch (error) {
            if (disposed) return
            options.onError?.(error)
          }
          if (!disposed) timer = setTimeout(() => void poll(), intervalMs)
        }

        options.signal?.addEventListener('abort', dispose, { once: true })
        await poll()
        return dispose
      },
    }),
    pins: Object.freeze({
      inspect: (params: PackagePinsInspectParams): Promise<PackagePinsInspectResult> =>
        client.call('_agnes/v1/packages.pins.inspect', params),
      release: (params: PackagePinsReleaseParams): Promise<PackagePinsReleaseResult> =>
        client.call('_agnes/v1/packages.pins.release', params),
    }),
    config: Object.freeze({
      get: (
        params: import('@agnes/protocol').PluginConfigGetParams,
      ): Promise<import('@agnes/protocol').PluginConfigSnapshot> =>
        client.call('_agnes/v1/plugins.config.get', params),
      validate: (
        params: import('@agnes/protocol').PluginConfigValidateParams,
      ): Promise<import('@agnes/protocol').PluginConfigValidation> =>
        client.call('_agnes/v1/plugins.config.validate', params),
      save: (
        params: import('@agnes/protocol').PluginConfigSaveParams,
      ): Promise<import('@agnes/protocol').PluginConfigSaveResult> =>
        client.call('_agnes/v1/plugins.config.save', params),
    }),
    tree: Object.freeze({
      get: (params: PackageListParams): Promise<PluginTreeView> =>
        client.call('_agnes/v1/plugins.tree.get', params),
      list: (params: PackageListParams): Promise<PluginTreeView> =>
        client.call('_agnes/v1/plugins.tree.list', params),
      apply: (params: PluginTreeApplyParams): Promise<PluginTreeApplyResult> =>
        client.call('_agnes/v1/plugins.tree.apply', params),
      rollback: (params: PluginTreeRollbackParams): Promise<PluginTreeRollbackResult> =>
        client.call('_agnes/v1/plugins.tree.rollback', params),
    }),
  })
}
