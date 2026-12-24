import type { IncomingMessage, ServerResponse } from 'node:http'
import { type AdminSurfaceAction, createAdminSurface } from '@agnes/daemon/packages'
import type {
  AdditiveUiConfirmParams,
  AdditiveUiPreviewParams,
  AdditiveUiRevokeParams,
  AdminSessionSelection,
  ChildEnginesSaveParams,
  ClientModuleEffectCallParams,
  ClientModuleServiceCallParams,
  DaemonNotice,
  PackageCatalogGetParams,
  PackageCatalogListParams,
  PackageCatalogRefreshParams,
  PackageDisableParams,
  PackageEnableParams,
  PackageInspectParams,
  PackageInstallParams,
  PackageListParams,
  PackageOperationCancelParams,
  PackageOperationGetParams,
  PackagePinsInspectParams,
  PackagePinsReleaseParams,
  PackageProvenanceParams,
  PackageRemoveParams,
  PackageRollbackParams,
  PackageTrustParams,
  PackageTrustWorkspaceParams,
  PackageUntrustParams,
  PackageUpdateParams,
  PluginTreeApplyParams,
  PluginTreeRollbackParams,
  SessionGenerationMigrationParams,
  SkinSelectParams,
} from '@agnes/protocol'
import {
  CLOUD_AUTHORIZATION_TIMEOUT_MS,
  httpRpcError,
  METHODS,
  normalizeRpcError,
  type RpcError,
  rpcError,
  validatePackageAdminCall,
  validatePackageCatalogSnapshotVersion,
} from '@agnes/protocol'
import type { AdminCloudAuthorize } from '@agnes/protocol/gen/app-server'
import type {
  ClientModuleEffectCallResult,
  ClientModuleServiceCallResult,
} from '@agnes/protocol/gen/package-admin'
import { createClient, memoryJournal } from '@agnes/sdk'
import type { PluginRebuiltEvent } from '@agnes/web/server'
import { localPipeFactories } from '../src/boot/pipe-factory.js'
import type { LocalBackend } from './backend.js'
import { channelRelay } from './channel-relay.js'
import { localClientExamples } from './client-examples.js'
import { clientHandoffRelay } from './client-handoff-relay.js'
import { cloudAuthorizationRelay, shareCloudAuthorization } from './cloud-authorization.js'
import { createCloudGateway } from './cloud-gateway.js'
import { contextAdmin } from './context-admin.js'
import { doctorAdmin } from './doctor-admin.js'
import { launchFailure } from './launch-failure.js'
import { createPackageDocsBridge } from './package-docs.js'
import { pluginStreamProxy } from './plugin-stream-proxy.js'
import { profileServiceRelay } from './profile-service-relay.js'
import { runtimeVersionAdmin } from './runtime-version-admin.js'

const CLIENT_SERVICE_PATH = '/api/client-modules/service'
const CLIENT_EFFECT_PATH = '/api/client-modules/effect'
const IDENTITY_KEYS = new Set([
  'actor',
  'auth',
  'authorization',
  'commandid',
  'credential',
  'identity',
  'principal',
  'secret',
  'sessionid',
  'token',
])

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanValue)
  if (!record(value)) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !IDENTITY_KEYS.has(key.toLowerCase()))
      .map(([key, child]) => [key, cleanValue(child)]),
  )
}

async function jsonBody(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') return undefined
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > 1_048_576) return undefined
    chunks.push(bytes)
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return record(value) ? value : undefined
  } catch {
    return undefined
  }
}

function serviceReply(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  response.end(JSON.stringify(value))
}

/** The local launcher's private Unix connection is the admin authority; it is never sent to Web. */
export function localPackageAdmin(
  backend: LocalBackend,
  origin: string,
  sessionSelection?: AdminSessionSelection,
) {
  if (!backend.web) throw new Error('local Web credential is unavailable')
  const clientId = `admin-web-${backend.scope.scopeID}`
  const open = () =>
    createClient({
      transport: { kind: 'unix', path: backend.socketPath },
      transportFactories:
        backend.link?.transportFactories() ?? localPipeFactories(backend.socketPath, backend.scope),
      auth: { kind: 'local' },
      journal: memoryJournal(clientId),
    })
  const docsBridge = createPackageDocsBridge(open)
  const openAdmin = () => docsBridge.bind(open())
  // A replaced daemon connection is a new connection: the daemon enrolls roster subscribers per
  // connection, so a live subscription has to prove itself again on the new one.
  let rosterSubscribed = false
  const client = backend.link
    ? backend.link.client(openAdmin, (next) => {
        if (rosterSubscribed) void next.clientModules.list(backend.scope.profile).catch(() => undefined)
      })
    : openAdmin()
  let ready: Promise<unknown> | undefined
  const initialize = () =>
    (ready ??= client.initialize().catch((error: unknown) => {
      ready = undefined
      throw error
    }))
  const handleClientHandoff = clientHandoffRelay({
    call: (params) => client.request('_agnes/v1/clientModules.handoff', params),
    origin,
    profile: backend.scope.profile,
    body: jsonBody,
    reply: serviceReply,
  })
  const examples = localClientExamples(backend, client, initialize)
  const cloudGateway = createCloudGateway(new URL(origin).origin)
  const cloudLifetime = new AbortController()
  const authorizeCloud = shareCloudAuthorization(async (input: AdminCloudAuthorize, signal) => {
    const deadline = Date.now() + CLOUD_AUTHORIZATION_TIMEOUT_MS + 5_000
    if (backend.link && !(await backend.link.ensure())) throw Error('cloud authorization unavailable')
    // Listen for revocations before a dedicated connection can issue a grant.
    await client.initialize()
    signal.throwIfAborted()
    // The RPC signal cancels the SDK wait. Closing this dedicated connection also cancels the
    // daemon handler's lifecycle signal without interrupting unrelated admin calls.
    const exchange = open()
    const stop = () => void exchange.close().catch(() => undefined)
    signal.addEventListener('abort', stop, { once: true })
    try {
      await exchange.initialize()
      signal.throwIfAborted()
      const timeoutMs = deadline - Date.now()
      if (timeoutMs <= 0) throw Error('cloud authorization unavailable')
      return await exchange.request('_agnes/v1/admin.cloud.authorize', input, { timeoutMs, signal })
    } finally {
      signal.removeEventListener('abort', stop)
      await exchange.close().catch(() => undefined)
    }
  })
  const handleCloudAuthorization = cloudAuthorizationRelay(
    origin,
    (input, signal) => authorizeCloud(input, AbortSignal.any([signal, cloudLifetime.signal])),
    (origin, result, binding) =>
      cloudGateway.register(
        origin,
        result,
        (signal) => authorizeCloud(binding, AbortSignal.any([signal, cloudLifetime.signal])),
        binding.credentialRef,
      ),
  )
  const stopCloudNotices =
    client.on?.('notice', (payload) => {
      const notice = payload as DaemonNotice | undefined
      if (notice?.kind !== 'credential_deleted' || typeof notice.detail?.id !== 'string') return
      handleCloudAuthorization.revokeCredential(notice.detail.id)
      cloudGateway.revokeCredential(notice.detail.id)
    }) ?? (() => {})
  const stopCloudConnection =
    client.on?.('connectionStateChanged', (state) => {
      if (state !== 'reconnecting' && state !== 'closed') return
      // A notice may have been lost. No existing grant or exchange survives that gap.
      handleCloudAuthorization.revokeAll()
      cloudGateway.revokeAll()
    }) ?? (() => {})
  // createAdminSurface validates each schema before dispatching this fixed typed mapping.
  const invoke = async (
    action: Exclude<AdminSurfaceAction, 'docs/get'>,
    params: unknown,
  ): Promise<unknown> => {
    await initialize()
    switch (action) {
      case 'application/get':
        return client.request(
          '_agnes/v1/applications.get',
          params as import('@agnes/protocol').PackageListParams,
        )
      case 'application/preview':
        return client.request(
          '_agnes/v1/applications.preview',
          params as import('@agnes/protocol').ApplicationPreviewParams,
        )
      case 'application/adopt':
        return client.request(
          '_agnes/v1/applications.adopt',
          params as import('@agnes/protocol').ApplicationAdoptParams,
        )
      case 'application/clear':
        return client.request(
          '_agnes/v1/applications.clear',
          params as import('@agnes/protocol').ApplicationClearParams,
        )
      case 'additive-ui/preview':
        return client.request('_agnes/v1/additiveUi.preview', params as AdditiveUiPreviewParams)
      case 'additive-ui/confirm':
        return client.request('_agnes/v1/additiveUi.confirm', params as AdditiveUiConfirmParams)
      case 'additive-ui/approve':
        return client.request('_agnes/v1/additiveUi.approve', params as AdditiveUiConfirmParams)
      case 'additive-ui/list':
        return client.request('_agnes/v1/additiveUi.list', params as PackageListParams)
      case 'additive-ui/revoke':
        return client.request('_agnes/v1/additiveUi.revoke', params as AdditiveUiRevokeParams)
      case 'skins/select':
        return client.request('_agnes/v1/skins.select', params as SkinSelectParams)
      case 'candidates/list':
        return client.request(
          '_agnes/v1/plugins.candidates.list',
          params as import('@agnes/protocol').PackageListParams,
        )
      case 'candidates/show':
        return client.request(
          '_agnes/v1/plugins.candidates.show',
          params as import('@agnes/protocol').AuthoringShowParams,
        )
      case 'candidates/test':
        return client.request(
          '_agnes/v1/plugins.candidates.test',
          params as import('@agnes/protocol').AuthoringTestParams,
        )
      case 'candidates/submit':
        return client.request(
          '_agnes/v1/plugins.candidates.submit',
          params as import('@agnes/protocol').AuthoringSubmitParams,
        )
      case 'candidates/approve':
        return client.request(
          '_agnes/v1/plugins.candidates.approve',
          params as import('@agnes/protocol').AuthoringApproveParams,
        )
      case 'candidates/reject':
        return client.request(
          '_agnes/v1/plugins.candidates.reject',
          params as import('@agnes/protocol').AuthoringRejectParams,
        )
      case 'candidates/create':
        return client.request(
          '_agnes/v1/plugins.candidates.create',
          params as import('@agnes/protocol').AuthoringCreateParams,
        )
      case 'candidates/write':
        return client.request(
          '_agnes/v1/plugins.candidates.write',
          params as import('@agnes/protocol').AuthoringWriteParams,
        )

      case 'catalog/list': {
        const { communityVersion, includeCommunity, ...query } = params as PackageCatalogListParams
        const features = (await client.initialize()).features ?? []
        const version =
          communityVersion === 3 && features.includes('packages.community-discovery.v3')
            ? 3
            : communityVersion !== undefined && features.includes('packages.community-discovery.v2')
              ? 2
              : undefined
        const result = await client.packages.catalog.list({
          ...query,
          ...(version !== undefined
            ? { communityVersion: version }
            : includeCommunity !== undefined && features.includes('packages.community-discovery.v1')
              ? { includeCommunity }
              : {}),
        })
        if (version !== undefined && !validatePackageCatalogSnapshotVersion(result, version))
          throw new Error('The backend returned an invalid community catalog projection.')
        return result
      }
      case 'catalog/refresh': {
        const { communityVersion, profile } = params as PackageCatalogRefreshParams
        const features = (await client.initialize()).features ?? []
        if (!features.includes('packages.community-discovery.refresh.v1')) {
          const denied = rpcError('CAPABILITY_DENIED')
          throw Object.assign(new Error(denied.message), {
            code: denied.code,
            data: denied.data,
            rpc: denied,
          })
        }
        const version =
          communityVersion === 3 && features.includes('packages.community-discovery.v3')
            ? 3
            : communityVersion !== undefined && features.includes('packages.community-discovery.v2')
              ? 2
              : undefined
        const result = await client.packages.catalog.refresh({
          profile,
          ...(version !== undefined ? { communityVersion: version } : {}),
        })
        if (version !== undefined && !validatePackageCatalogSnapshotVersion(result, version))
          throw new Error('The backend returned an invalid community catalog projection.')
        return result
      }
      case 'catalog/get':
        return client.packages.catalog.get(params as PackageCatalogGetParams)
      case 'provenance':
        return client.request('_agnes/v1/packages.provenance', params as PackageProvenanceParams)
      case 'model-usage':
        return client.packages.modelUsage(params as PackageProvenanceParams)
      case 'source-policy':
        return client.request('_agnes/v1/packages.sourcePolicy', params as PackageListParams)
      case 'publication-status':
        return client.packages.publicationStatus(params as PackageListParams)
      case 'sessions/migrate':
        return client.packages.migrateSession(params as SessionGenerationMigrationParams)
      case 'generations':
        return client.packages.generations(params as PackageListParams)
      case 'list':
        return client.packages.list(params as PackageListParams)
      case 'inspect':
        return client.packages.inspect(params as PackageInspectParams)
      case 'skills/import':
        return client.packages.skillImport(params as import('@agnes/protocol').SkillImportParams)
      case 'install':
        return client.packages.install(params as PackageInstallParams)
      case 'trust':
        return client.packages.trust(params as PackageTrustParams)
      case 'untrust':
        return client.packages.untrust(params as PackageUntrustParams)
      case 'enable':
        return client.packages.enable(params as PackageEnableParams)
      case 'disable':
        return client.packages.disable(params as PackageDisableParams)
      case 'update':
        return client.packages.update(params as PackageUpdateParams)
      case 'rollback':
        return client.packages.rollback(params as PackageRollbackParams)
      case 'remove':
        return client.packages.remove(params as PackageRemoveParams)
      case 'operation/get':
        return client.packages.operation.get(params as PackageOperationGetParams)
      case 'operation/cancel':
        return client.packages.operation.cancel(params as PackageOperationCancelParams)
      case 'pins/inspect':
        return client.packages.pins.inspect(params as PackagePinsInspectParams)
      case 'pins/release':
        return client.packages.pins.release(params as PackagePinsReleaseParams)
      case 'trust-workspace':
        return client.packages.trustWorkspace(params as PackageTrustWorkspaceParams)
      case 'config/get':
        return client.packages.config.get(params as import('@agnes/protocol').PluginConfigGetParams)
      case 'config/validate':
        return client.packages.config.validate(params as import('@agnes/protocol').PluginConfigValidateParams)
      case 'config/save':
        return client.packages.config.save(params as import('@agnes/protocol').PluginConfigSaveParams)
      case 'tree/get':
        return client.packages.tree.get(params as PackageListParams)
      case 'tree/list':
        return client.packages.tree.list(params as PackageListParams)
      case 'tree/apply':
        return client.packages.tree.apply(params as PluginTreeApplyParams)
      case 'tree/rollback':
        return client.packages.tree.rollback(params as PluginTreeRollbackParams)
    }
  }
  const surface = createAdminSurface({
    docs: docsBridge.docs,
    backendFeatures: async () => (await client.initialize()).features ?? [],
    credentials: {
      async call(action, input) {
        await initialize()
        // The surface validated the matching generated schema; no browser-selected RPC forwarding.
        switch (action) {
          case 'list':
            return client.credentials.list()
          case 'create':
            return client.credentials.create(
              input as import('@agnes/protocol/gen/app-server').AdminCredentialCreate,
            )
          case 'set':
            return client.credentials.set(
              input as import('@agnes/protocol/gen/app-server').AdminCredentialSet,
            )
          case 'rename':
            return client.credentials.rename(
              input as import('@agnes/protocol/gen/app-server').AdminCredentialRename,
            )
          case 'delete':
            return client.credentials.delete(
              input as import('@agnes/protocol/gen/app-server').AdminCredentialDelete,
            )
        }
      },
    },
    async factChain(input) {
      await initialize()
      return client.factChain(input)
    },
    modelSlots: {
      get: async () => {
        await initialize()
        return client.config.modelSlots.get()
      },
      save: async (input) => {
        await initialize()
        return client.config.modelSlots.save(input)
      },
    },
    autoReview: {
      get: async () => {
        await initialize()
        return client.autoReview.get()
      },
      save: async (config) => {
        await initialize()
        return client.autoReview.save(config)
      },
    },
    systemPrompt: {
      async get(input) {
        await initialize()
        return client.systemPrompt.get(input)
      },
      async save(input) {
        await initialize()
        return client.systemPrompt.save(input)
      },
    },
    diagnostics: {
      async export(input) {
        await initialize()
        return client.request('_agnes/v1/diagnostics.export', input)
      },
      ...(Object.hasOwn(METHODS, '_agnes/v1/doctor.run')
        ? {
            doctor: async () => {
              await initialize()
              return client.call('_agnes/v1/doctor.run', {})
            },
          }
        : {}),
    },
    searchAdmin: {
      async handle(method, path, body) {
        await initialize()
        return {
          status: 200,
          body: await client.call(
            path === 'search/test'
              ? '_agnes/v1/admin.search.test'
              : method === 'PUT'
                ? '_agnes/v1/admin.search.save'
                : '_agnes/v1/admin.search.get',
            body ?? {},
          ),
        }
      },
    },
    runtimeAdmin: {
      async snapshot() {
        await initialize()
        return client.call<import('@agnes/protocol').RuntimeAdminSnapshot>(
          '_agnes/v1/sessionSelection.runtime',
          {},
        )
      },
      async reloadLocal() {
        await initialize()
        await client.call('_agnes/v1/sessionSelection.reloadLocal', {})
      },
    },
    composition: {
      bundles: () => client.request('_agnes/v1/admin.bundles.get', {}),
      dump: (preset) => client.request('_agnes/v1/admin.composition.get', preset ? { preset } : {}),
      saveBundles: (input) => client.request('_agnes/v1/admin.bundles.save', input),
    },
    sessionTools: async (sessionId) => {
      await initialize()
      return (await client.session.load(sessionId)).tools()
    },
    sessionSelection: sessionSelection ?? {
      loops: async () => {
        await initialize()
        return client.sessionSelection.loops()
      },
      modelAdapters: async () => {
        await initialize()
        return client.sessionSelection.modelAdapters()
      },
      getDefaults: async () => {
        await initialize()
        return client.sessionSelection.getDefaults()
      },
      saveDefaults: async (input) => {
        await initialize()
        return await client.sessionSelection.saveDefaults(input)
      },
    },
    childEngines: {
      get: async () => {
        await initialize()
        return client.config.childEngines.get()
      },
      save: async (input) => {
        await initialize()
        return await client.config.childEngines.save(input as ChildEnginesSaveParams)
      },
    },
    origin,
    profile: backend.scope.profile,
    clientId,
    features: [
      'packages.composite-activation.v1',
      'packages.runtime-identity.v1',
      'packages.rollback-target.v1',
      'packages.operation-control.v1',
    ],
    invoke,
    ...(backend.link ? { available: () => backend.link?.ensure() ?? Promise.resolve(true) } : {}),
    surfaceLinks: async () => {
      await initialize()
      const result = await client.surfaces.mounts()
      return result.mounts.map(({ package: packageId, surfaceId, mount }) => ({
        packageId,
        surfaceId,
        mount,
      }))
    },
  })
  const handleRuntimeVersion = runtimeVersionAdmin(origin, {
    get: async () => {
      await initialize()
      return client.runtimeVersion.get()
    },
    check: async () => {
      await initialize()
      return client.runtimeVersion.check()
    },
  })
  const handleDoctor = doctorAdmin(origin, (input) => client.request('_agnes/v1/doctor.run', input))
  const handleContext = contextAdmin(
    origin,
    (input) => client.request('_agnes/v1/admin.context', input),
    (input) => client.request('_agnes/v1/admin.memory', input),
    (input) => client.request('_agnes/v1/admin.observability', input),
    (input) => client.request('_agnes/v1/admin.feedback', input),
    (input) => client.request('_agnes/v1/admin.telemetry', input),
  )
  return {
    cloudGateway,
    doctor: async () => {
      await initialize()
      return client.request('_agnes/v1/doctor.run', {})
    },
    triggers: (input: import('@agnes/protocol/gen/app-server').WebhookRequest) =>
      client.request('_agnes/v1/admin.triggers', input),
    fileUpload: (input: import('@agnes/protocol').FileUploadRequest) =>
      client.request(
        '_agnes/v1/session.fileUpload',
        input,
        input.operation === 'finish' ? { timeoutMs: null } : {},
      ),
    historySearch: (input: import('@agnes/protocol').AppServerParams<'_agnes/v1/admin.history.search'>) =>
      client.request('_agnes/v1/admin.history.search', input),
    planCommand: (input: import('@agnes/protocol').AppServerParams<'_agnes/v1/admin.plan'>) =>
      client.request('_agnes/v1/admin.plan', input),
    handle: async (request: IncomingMessage, response: ServerResponse) =>
      (await handleCloudAuthorization(request, response)) ||
      (await handleRuntimeVersion(request, response)) ||
      (await handleDoctor(request, response)) ||
      (await handleContext(request, response)) ||
      (await surface.handle(request, response)),
    /**
     * Bytes for one `/skins/...` path, for the Web launcher's same-origin asset route.
     *
     * It rides the launcher's existing private package-admin connection rather than opening a second
     * one. The daemon serves only the current selection. A miss and a refusal
     * both become `null` here, which the HTTP layer turns into a 404.
     */
    async readSkin(pathname: string): Promise<Uint8Array | null> {
      try {
        await initialize()
        const result = await client.skins.read(backend.scope.profile, pathname)
        return result.found ? new Uint8Array(Buffer.from(result.base64, 'base64')) : null
      } catch {
        // An unreachable or refusing daemon is an unavailable asset, not a launcher failure.
        return null
      }
    },
    async readClientModule(
      pathname: string,
      purpose: Parameters<typeof client.clientModules.read>[2],
    ): Promise<Uint8Array | null> {
      try {
        await initialize()
        const result = await client.clientModules.read(backend.scope.profile, pathname, purpose)
        return result.found ? Buffer.from(result.base64, 'base64') : null
      } catch {
        // An unreachable or refusing daemon is an unavailable asset, not a launcher failure.
        return null
      }
    },
    /**
     * Bridge daemon roster invalidations to the Web server's same-origin SSE endpoint.  Calling
     * `list` first is intentional: the daemon enrolls only connections that proved they can read
     * this profile's roster, so an arbitrary local Unix client cannot subscribe by transport alone.
     */
    async subscribeClientModuleEvents(listener: (event: PluginRebuiltEvent) => void): Promise<() => void> {
      await initialize()
      await client.clientModules.list(backend.scope.profile)
      rosterSubscribed = true
      return client.on('notice', (payload) => {
        const notice = payload as { kind?: unknown; detail?: unknown }
        if (notice.kind !== 'packages_changed' || typeof notice.detail !== 'object' || notice.detail === null)
          return
        const detail = notice.detail as { profile?: unknown; packageId?: unknown; revision?: unknown }
        if (
          detail.profile !== backend.scope.profile ||
          typeof detail.packageId !== 'string' ||
          typeof detail.revision !== 'string'
        )
          return
        listener({ packageId: detail.packageId, revision: detail.revision })
      })
    },
    /**
     * Fixed private relay for a browser module's own declared query service. The caller is the
     * launcher's same-origin BFF, never page JavaScript speaking daemon RPC directly.
     */
    async callClientService(input: ClientModuleServiceCallParams): Promise<ClientModuleServiceCallResult> {
      await initialize()
      return await client.clientModules.callService(input)
    },
    async callClientEffect(input: ClientModuleEffectCallParams): Promise<ClientModuleEffectCallResult> {
      await initialize()
      return await client.clientModules.callEffect(input)
    },
    pluginStreams: pluginStreamProxy({
      client,
      origin,
      profile: backend.scope.profile,
      initialize,
      body: jsonBody,
    }),
    async handleClientService(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
      if (
        await channelRelay({
          client,
          origin,
          initialize,
          body: jsonBody,
          reply: serviceReply,
        })(request, response)
      )
        return true
      if (
        await profileServiceRelay({
          client,
          dataDir: backend.scope.dataDir,
          origin,
          profile: backend.scope.profile,
          initialize,
          body: jsonBody,
          reply: serviceReply,
        })(request, response)
      )
        return true
      if (await handleClientHandoff(request, response)) return true
      const url = new URL(request.url ?? '/', origin)
      if (url.pathname !== CLIENT_SERVICE_PATH) return false
      if (
        request.method !== 'POST' ||
        url.search ||
        request.headers.host !== new URL(origin).host ||
        request.headers.origin !== origin
      ) {
        request.resume()
        serviceReply(response, 403, { error: httpRpcError(403, 'CAPABILITY_DENIED') })
        return true
      }
      const body = await jsonBody(request)
      const params = body
        ? {
            profile: backend.scope.profile,
            rowId: body.rowId,
            sessionId: body.sessionId,
            service: body.service,
            ...(body.bindingDigest === undefined ? {} : { bindingDigest: body.bindingDigest }),
            input: cleanValue(body.input ?? {}),
          }
        : undefined
      if (!params || !validatePackageAdminCall('_agnes/v1/clientModules.callService', 'params', params).ok) {
        serviceReply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
        return true
      }
      try {
        const result = await client.clientModules.callService(params as ClientModuleServiceCallParams)
        serviceReply(response, 200, result)
      } catch (error) {
        // No host/worker exception crosses this boundary. A stale/untrusted row and a transient
        // backend failure deliberately look alike to the page.
        serviceReply(response, 503, {
          error: (error as { rpc?: RpcError })?.rpc
            ? normalizeRpcError((error as { rpc: RpcError }).rpc)
            : httpRpcError(503, 'UNAVAILABLE'),
        })
      }
      return true
    },
    async handleClientExamples(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
      const url = new URL(request.url ?? '/', origin)
      const agent = url.pathname === '/api/agents/launch'
      if (!agent && url.pathname !== '/api/client-modules/examples') return false
      if (
        request.method !== 'POST' ||
        url.search ||
        request.headers.host !== new URL(origin).host ||
        request.headers.origin !== origin
      ) {
        request.resume()
        serviceReply(response, 403, { error: httpRpcError(403, 'CAPABILITY_DENIED') })
        return true
      }
      const body = await jsonBody(request)
      if (
        !body ||
        (!agent && typeof body.rowId !== 'string') ||
        !record(body.request) ||
        Object.keys(body).some((key) => key !== 'rowId' && key !== 'request')
      ) {
        serviceReply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
        return true
      }
      try {
        serviceReply(
          response,
          200,
          agent
            ? await examples.callAgent(body.request)
            : await examples.call(typeof body.rowId === 'string' ? body.rowId : '', body.request),
        )
      } catch (error) {
        const { code, status } = launchFailure(error)
        serviceReply(response, status, { error: httpRpcError(status, code) })
      }
      return true
    },
    async handleClientEffect(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
      const url = new URL(request.url ?? '/', origin)
      if (url.pathname !== CLIENT_EFFECT_PATH) return false
      if (
        request.method !== 'POST' ||
        url.search ||
        request.headers.host !== new URL(origin).host ||
        request.headers.origin !== origin
      ) {
        request.resume()
        serviceReply(response, 403, { error: httpRpcError(403, 'CAPABILITY_DENIED') })
        return true
      }
      const body = await jsonBody(request)
      const params = body
        ? {
            profile: backend.scope.profile,
            rowId: body.rowId,
            sessionId: body.sessionId,
            service: body.service,
            commandId: body.commandId,
            ...(body.bindingDigest === undefined ? {} : { bindingDigest: body.bindingDigest }),
            input: cleanValue(body.input ?? {}),
          }
        : undefined
      if (!params || !validatePackageAdminCall('_agnes/v1/clientModules.callEffect', 'params', params).ok) {
        serviceReply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
        return true
      }
      try {
        const result = await client.clientModules.callEffect(params as ClientModuleEffectCallParams)
        serviceReply(response, 200, result)
      } catch (error) {
        serviceReply(response, 503, {
          error: (error as { rpc?: RpcError })?.rpc
            ? normalizeRpcError((error as { rpc: RpcError }).rpc)
            : httpRpcError(503, 'OUTCOME_UNKNOWN'),
        })
      }
      return true
    },
    async close(): Promise<void> {
      docsBridge.close()
      stopCloudConnection()
      stopCloudNotices()
      cloudLifetime.abort()
      cloudGateway.close()
      surface.close()
      await client.close()
    },
  }
}
