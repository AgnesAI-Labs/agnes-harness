import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ADMIN_METHODS,
  type AdminSessionSelection,
  httpRpcError,
  normalizeRpcError,
  PACKAGE_ADDITIVE_UI_HEADER,
  PACKAGE_ADMIN_METHODS,
  PACKAGE_ADMIN_PERMISSIONS,
  PACKAGE_DOCS_CONTEXT_HEADER,
  type PackageAdminContext,
  type PackageAdminPermission,
  type PackageCatalogListParams,
  type PackageCatalogPage,
  type RpcError,
  RuntimeAdminSnapshot,
  rpcError,
  validateAgainst,
  validatePackageAdminCall,
  validatePackageAdminData,
} from '@agnes/protocol'
import {
  DiagnosticsExportParams,
  DiagnosticsExportResult,
  FactChainParams,
  FactChainResult,
} from '@agnes/protocol/gen/agnes-v1'

import { ACTIONS } from './admin-actions.js'
import {
  type AdminDocsBackend,
  parseAdminDocsBody,
  readPackageAdminContext,
  serveAdminDocs,
} from './admin-docs.js'
import { backendCause, invalidResponse, responseCause } from './admin-failure.js'
import { error, readBody, record, reply, replyRpc } from './admin-http.js'
import {
  handleAutoReview,
  handleChildEngines,
  handleModelSlots,
  handleSearch,
  handleSessionSelection,
  handleSystemPrompt,
} from './admin-settings-routes.js'
import { validCatalogProjection } from './catalog-query.js'
import { configurationReadOnly } from './permissions.js'

const PREFIX = '/admin/plugins/api/'

export { ACTIONS } from './admin-actions.js'
export type AdminSurfaceAction = keyof typeof ACTIONS

export type AdminSurfaceLink = Readonly<{
  packageId: string
  surfaceId: string
  mount: string
}>

export type AdminSurfaceOptions = {
  origin: string
  profile: string
  clientId: string
  permissions?: readonly PackageAdminPermission[]
  features?: readonly string[]
  /** Reads the currently connected backend; static presentation never grants backend capability. */
  backendFeatures?: () => Promise<readonly string[]>
  /** Docs is bound to a live launcher connection, not to the static presentation features. */
  docs?: AdminDocsBackend
  /** Stable opaque scope minted by the trusted launcher. Never accepts request data. */
  authScope?: string
  /** The trusted launcher binds this to the private Node SDK, never to request-selected RPC. */
  invoke(action: Exclude<AdminSurfaceAction, 'docs/get'>, params: unknown): Promise<unknown>
  /** Resolves false while the backend is unreachable; the request then reports `unavailable`, never `internal`. */
  available?(): Promise<boolean>
  /** Live, routable Surface links. The launcher strips loopback endpoint details before returning. */
  surfaceLinks?: () => Promise<readonly AdminSurfaceLink[]>
  /** Real host catalogs plus configuration storage. Missing means selection is unavailable. */
  sessionSelection?: AdminSessionSelection
  /** Host configuration for the three child-engine plugin rows. */
  childEngines?: {
    get(): Promise<unknown>
    save(input: unknown): Promise<unknown>
  }
  /** Owner-checked SDK catalog for a durable session key. */
  sessionTools?: (sessionId: string) => Promise<import('@agnes/protocol').SessionToolsResult>
  runtimeAdmin?: {
    snapshot(): Promise<import('@agnes/protocol').RuntimeAdminSnapshot>
    reloadLocal(): Promise<void>
  }
  /** Official web-search settings. The handler returns JSON and never includes credential values. */
  credentials?: {
    call(action: 'list' | 'create' | 'set' | 'rename' | 'delete', input: unknown): Promise<unknown>
  }
  searchAdmin?: {
    handle(method: string, path: string, body: unknown): Promise<{ status: number; body: unknown }>
  }
  composition?: {
    bundles(): Promise<unknown>
    dump(preset?: string): Promise<unknown>
    saveBundles(input: { revision: number; bundles: string[] }): Promise<unknown>
  }
  /** Fixed local-owner diagnostics bridge; never forwards a browser-selected method. */
  diagnostics?: {
    export(
      input: import('@agnes/protocol').DiagnosticsExportParams,
    ): Promise<import('@agnes/protocol').DiagnosticsExportResult>
    doctor?: () => Promise<unknown>
  }
  modelSlots?: {
    get(): Promise<import('@agnes/protocol').ModelSlotsSnapshot>
    save(
      input: import('@agnes/protocol').ModelSlotsSnapshot,
    ): Promise<import('@agnes/protocol').ModelSlotsSnapshot>
  }
  autoReview?: {
    get(): Promise<import('@agnes/protocol').AutoReviewConfig>
    save(
      config: import('@agnes/protocol').AutoReviewConfig,
    ): Promise<import('@agnes/protocol').AutoReviewConfig>
  }
  systemPrompt?: {
    get(
      input?: import('@agnes/protocol').SystemPromptGetParams,
    ): Promise<import('@agnes/protocol').SystemPromptSnapshot>
    save(
      input: import('@agnes/protocol').SystemPromptSaveParams,
    ): Promise<import('@agnes/protocol').SystemPromptSnapshot>
  }
  /** Fixed owner-checked read bridge; does not expose arbitrary RPC names. */
  factChain?: (
    input: import('@agnes/protocol').FactChainParams,
  ) => Promise<import('@agnes/protocol').FactChainResult>
  clock?: () => number
}

const packageIdPattern =
  /^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?)$/
const surfaceIdPattern = /^[a-z][a-z0-9-]{0,63}$/
const mountPattern = /^\/(?!_agnes(?:\/|$))[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/
const validSurfaceLink = (value: unknown): value is AdminSurfaceLink =>
  record(value) &&
  Object.keys(value).length === 3 &&
  typeof value.packageId === 'string' &&
  packageIdPattern.test(value.packageId) &&
  value.packageId.length <= 256 &&
  typeof value.surfaceId === 'string' &&
  surfaceIdPattern.test(value.surfaceId) &&
  typeof value.mount === 'string' &&
  mountPattern.test(value.mount) &&
  value.mount.length <= 256

/**
 * No arbitrary method forwarding; ordinary chat credentials never grant raw PackageAdmin access.
 * The exact origin, Host and Fetch Metadata checks keep a browser on any other site (or a
 * DNS-rebinding name) out; the local Web server applies the same floor to every write.
 */
export function createAdminSurface(options: AdminSurfaceOptions) {
  const origin = new URL(options.origin)
  if (
    origin.protocol !== 'http:' ||
    origin.hostname !== '127.0.0.1' ||
    origin.origin !== options.origin ||
    !/^[a-z][a-z0-9.-]{0,63}$/.test(options.profile) ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(options.clientId)
  )
    throw new TypeError('invalid local admin scope')
  const configuredPermissions = [...(options.permissions ?? PACKAGE_ADMIN_PERMISSIONS)]
  const authScope =
    options.authScope ??
    `auth.${createHash('sha256')
      .update(`${options.profile}\u0000${options.clientId}`)
      .digest('hex')
      .slice(0, 32)}`
  const configuredContext: PackageAdminContext = {
    profile: options.profile,
    clientId: options.clientId,
    permissions: configuredPermissions,
    readOnly: false,
    authScope,
    features: [...(options.features ?? [])],
  }
  if (!validatePackageAdminData('PackageAdminContext', configuredContext).ok)
    throw new TypeError('invalid local admin context')
  // Recovery can start or finish between any two requests, including before the first page load.
  const isReadOnly = () => configurationReadOnly(() => options.invoke('list', { profile: options.profile }))
  const settingsAccess = { options, configuredPermissions, isReadOnly }

  async function handleCredentials(
    request: IncomingMessage,
    response: ServerResponse,
    route: string,
  ): Promise<true> {
    const action = route === 'credentials' ? 'list' : route.slice('credentials/'.length)
    if (
      !['list', 'create', 'set', 'rename', 'delete'].includes(action) ||
      request.method !== (action === 'list' ? 'GET' : 'POST')
    ) {
      error(response, 404, 'E_ADMIN_ROUTE', '')
      return true
    }
    const name = `_agnes/v1/admin.credentials.${action}` as keyof typeof ADMIN_METHODS
    const write = action !== 'list'
    if (
      !configuredPermissions.includes(write ? 'credentials.write' : 'credentials.read') ||
      !configuredPermissions.includes(write ? 'packages.activate' : 'packages.read')
    ) {
      error(response, 403, 'E_ADMIN_FORBIDDEN', '')
      return true
    }
    // Check live control-plane health on each write, even before a browser asks for context.
    if (write && (await isReadOnly())) {
      error(response, 409, 'E_ADMIN_READ_ONLY', '')
      return true
    }
    if (!options.credentials) {
      error(response, 503, 'E_ADMIN_CATALOG_UNAVAILABLE', '')
      return true
    }
    try {
      const input = write ? await readBody(request) : {}
      const spec = ADMIN_METHODS[name]
      if (!validateAgainst(spec.params, input).ok) {
        error(response, 400, 'E_ADMIN_REQUEST', '')
        return true
      }
      const result = await options.credentials.call(
        action as 'list' | 'create' | 'set' | 'rename' | 'delete',
        input,
      )
      if (!validateAgainst(spec.result, result).ok) throw invalidResponse('credentials')
      reply(response, 200, result)
    } catch (cause) {
      const rpc = (cause as { rpc?: RpcError })?.rpc
      if (rpc) {
        const normalized = normalizeRpcError(rpc)
        // This write-only boundary never forwards arbitrary backend error details.
        reply(response, 409, {
          error: {
            code: normalized.code,
            message: normalized.message,
            data: {
              code: normalized.message,
              messageKey: normalized.data.messageKey,
              diagnosticId: normalized.data.diagnosticId,
              ...(normalized.data.cause ? { cause: normalized.data.cause } : {}),
            },
          },
        })
      } else error(response, 502, 'E_ADMIN_BACKEND', '', backendCause(cause))
    }
    return true
  }

  async function handleFactChain(request: IncomingMessage, response: ServerResponse): Promise<true> {
    if (request.method !== 'POST') {
      error(response, 404, 'E_ADMIN_ROUTE', '')
      return true
    }
    if (!configuredPermissions.includes('packages.read')) {
      error(response, 403, 'E_ADMIN_FORBIDDEN', '')
      return true
    }
    if (!options.factChain) {
      error(response, 503, 'E_ADMIN_CATALOG_UNAVAILABLE', '')
      return true
    }
    try {
      const input = await readBody(request)
      if (!validateAgainst(FactChainParams, input).ok) {
        error(response, 400, 'E_ADMIN_REQUEST', '')
        return true
      }
      const result = await options.factChain(input as import('@agnes/protocol').FactChainParams)
      if (!validateAgainst(FactChainResult, result).ok) throw invalidResponse('fact-chain')
      reply(response, 200, result)
    } catch (cause) {
      error(response, 502, 'E_ADMIN_BACKEND', '', backendCause(cause))
    }
    return true
  }

  async function handleDiagnostics(
    request: IncomingMessage,
    response: ServerResponse,
    route: 'diagnostics' | 'diagnostics/doctor',
  ): Promise<true> {
    const doctor = route === 'diagnostics/doctor'
    if (!configuredPermissions.includes('packages.read')) {
      error(response, 403, 'E_ADMIN_FORBIDDEN', 'Diagnostics access denied.')
      return true
    }
    if (!options.diagnostics || (doctor && !options.diagnostics.doctor)) {
      error(response, 503, 'E_ADMIN_CATALOG_UNAVAILABLE', 'Diagnostics unavailable.')
      return true
    }
    if (!(request.method === 'POST' || (!doctor && request.method === 'GET'))) {
      error(response, 404, 'E_ADMIN_ROUTE', 'Diagnostics operation unavailable.')
      return true
    }
    let input: unknown
    try {
      input = request.method === 'GET' ? {} : await readBody(request)
    } catch {
      error(response, 400, 'E_ADMIN_REQUEST', 'Invalid diagnostic parameters.')
      return true
    }
    try {
      if (
        !record(input) ||
        (doctor
          ? Object.keys(input).length !== 0
          : 'sessionId' in input || !validateAgainst(DiagnosticsExportParams, input).ok)
      ) {
        error(response, 400, 'E_ADMIN_REQUEST', 'Invalid diagnostic parameters.')
        return true
      }
      if (doctor) {
        const result = await options.diagnostics.doctor!()
        const names = [
          'daemon',
          'worker',
          'lock',
          'socket',
          'leases',
          'jobs',
          'sandbox',
          'storage',
          'provider',
          'profile',
          'model',
          'tools',
          'mcp',
          'skills',
          'plugins',
          'runtime',
          'prerequisites',
          'node',
          'native',
          'home',
          'permissions',
          'credentials',
          'connection',
          'disk',
          'accounts',
        ]
        if (!record(result)) throw new Error('invalid self-check')
        const sections = result.checks ?? result.sections
        if (!Array.isArray(sections)) throw new Error('invalid self-check')
        reply(response, 200, {
          sections: sections
            .filter(
              (row) =>
                record(row) &&
                names.includes(String(row.id ?? row.name)) &&
                ['ok', 'warn', 'fail', 'unavailable'].includes(String(row.status)),
            )
            .map((row) => ({ name: row.id ?? row.name, status: row.status })),
        })
      } else {
        const bundle = await options.diagnostics.export(input)
        if (!validateAgainst(DiagnosticsExportResult, bundle).ok) throw new Error('invalid diagnostics')
        reply(
          response,
          200,
          request.method === 'GET' ? { bundle, doctorAvailable: !!options.diagnostics.doctor } : bundle,
        )
      }
    } catch (failure) {
      const envelope =
        record(failure) &&
        typeof failure.code === 'number' &&
        record(failure.data) &&
        typeof failure.data.code === 'string'
          ? normalizeRpcError(failure as unknown as RpcError)
          : httpRpcError(502, 'E_DIAGNOSTICS_UNAVAILABLE')
      reply(response, 502, { error: envelope })
    }
    return true
  }

  async function handleRuntime(
    request: IncomingMessage,
    response: ServerResponse,
    route: 'runtime' | 'reload-local',
  ): Promise<true> {
    const write = route === 'reload-local'
    if (request.method !== (write ? 'POST' : 'GET')) {
      error(response, 404, 'E_ADMIN_ROUTE', 'The admin operation does not exist.')
      return true
    }
    if (!configuredPermissions.includes(write ? 'packages.activate' : 'packages.read')) {
      error(response, 403, 'E_ADMIN_FORBIDDEN', 'You do not have permission to perform this action.')
      return true
    }
    if (write && (await isReadOnly())) {
      error(response, 409, 'E_ADMIN_READ_ONLY', 'The admin surface is in read-only recovery mode.')
      return true
    }
    if (!options.runtimeAdmin) {
      error(response, 503, 'E_ADMIN_CATALOG_UNAVAILABLE', 'Runtime administration is unavailable.')
      return true
    }
    try {
      if (write) {
        const body = await readBody(request)
        if (!record(body) || Object.keys(body).length !== 0) {
          error(response, 400, 'E_ADMIN_REQUEST', 'The admin parameters are not valid.')
          return true
        }
        await options.runtimeAdmin.reloadLocal()
        reply(response, 200, {})
      } else {
        const snapshot = await options.runtimeAdmin.snapshot()
        if (!validateAgainst(RuntimeAdminSnapshot, snapshot).ok) throw new Error('invalid snapshot')
        reply(response, 200, snapshot)
      }
    } catch {
      error(
        response,
        502,
        'E_ADMIN_RUNTIME',
        'Runtime status could not be confirmed. Reload and inspect plugin states.',
      )
    }
    return true
  }

  async function handleSessionTools(response: ServerResponse, route: string): Promise<true> {
    if (!configuredPermissions.includes('packages.read')) {
      error(response, 403, 'E_ADMIN_FORBIDDEN', 'You do not have permission to perform this action.')
      return true
    }
    let sessionId: string
    try {
      sessionId = decodeURIComponent(route.slice('tools/'.length))
    } catch {
      sessionId = ''
    }
    if (!sessionId || sessionId.length > 1024) {
      error(response, 400, 'E_ADMIN_REQUEST', 'A valid session key is required.')
      return true
    }
    if (!options.sessionTools) {
      error(response, 503, 'E_ADMIN_CATALOG_UNAVAILABLE', 'Session tool catalog is unavailable.')
      return true
    }
    try {
      reply(response, 200, await options.sessionTools(sessionId))
    } catch {
      error(response, 404, 'E_ADMIN_SESSION', 'Session is unavailable to this client.')
    }
    return true
  }

  async function handleComposition(
    request: IncomingMessage,
    response: ServerResponse,
    route: 'bundles' | 'composition',
  ): Promise<true> {
    const write = route === 'bundles' && request.method === 'PUT'
    if (!write && request.method !== 'GET' && !(route === 'composition' && request.method === 'POST')) {
      error(response, 404, 'E_ADMIN_ROUTE', 'The admin operation does not exist.')
      return true
    }
    if (!configuredPermissions.includes(write ? 'packages.activate' : 'packages.read')) {
      error(response, 403, 'E_ADMIN_FORBIDDEN', 'You do not have permission to perform this action.')
      return true
    }
    if (write && (await isReadOnly())) {
      error(response, 409, 'E_ADMIN_READ_ONLY', 'The admin surface is in read-only recovery mode.')
      return true
    }
    if (!options.composition) {
      error(response, 503, 'E_ADMIN_CATALOG_UNAVAILABLE', 'Composition is unavailable.')
      return true
    }
    try {
      let result: unknown
      if (write) {
        const input = await readBody(request)
        if (
          !record(input) ||
          Object.keys(input).length !== 2 ||
          !Number.isSafeInteger(input.revision) ||
          Number(input.revision) < 0 ||
          !Array.isArray(input.bundles) ||
          input.bundles.length > 64 ||
          !input.bundles.every((id) => typeof id === 'string' && id.length <= 512)
        )
          throw new Error('request')
        result = await options.composition.saveBundles(input as { revision: number; bundles: string[] })
      } else if (route === 'composition') {
        let preset: string | undefined
        if (request.method === 'POST') {
          const input = await readBody(request)
          if (
            !record(input) ||
            Object.keys(input).length !== 1 ||
            typeof input.preset !== 'string' ||
            !/^[a-z][a-z0-9-]{0,63}$/.test(input.preset)
          )
            throw new Error('request')
          preset = input.preset
        }
        result = await options.composition.dump(preset)
      } else result = await options.composition.bundles()
      reply(response, 200, result)
    } catch (cause) {
      const rpc = (cause as { rpc?: RpcError })?.rpc
      if (rpc) {
        replyRpc(response, rpc, cause)
        return true
      }
      const code = (cause as { code?: string }).code
      const conflict = code === 'CONFIG_REVISION_CONFLICT'
      error(
        response,
        conflict ? 409 : 400,
        conflict ? code : 'E_ADMIN_COMPOSITION',
        conflict
          ? 'Configuration changed; reload and try again.'
          : 'Composition could not be resolved. Check the selected bundles and preset.',
      )
    }
    return true
  }

  async function handlePackageContext(
    request: IncomingMessage,
    response: ServerResponse,
    action: 'context' | 'overview',
    additiveRequested: boolean,
  ): Promise<true> {
    if (action === 'overview' && !configuredPermissions.includes('packages.read')) {
      error(response, 403, 'E_ADMIN_PERMISSION', 'The admin permission does not allow this operation.')
      return true
    }
    // One verified inventory provides both the live health decision and the page's data.
    // Do not cache a completed authorization decision across requests.
    const { context, inventory } = await readPackageAdminContext(
      configuredContext,
      options,
      request.headers[PACKAGE_DOCS_CONTEXT_HEADER.toLowerCase()] === '1',
      action === 'overview' && additiveRequested,
    )
    if (!validatePackageAdminData('PackageAdminContext', context).ok) {
      error(response, 502, 'E_ADMIN_RESPONSE', '', responseCause('context'))
      return true
    }
    reply(
      response,
      200,
      action === 'context' ? context : { context, ...(!context.readOnly ? { inventory } : {}) },
    )
    return true
  }

  async function handleSurfaces(response: ServerResponse): Promise<true> {
    try {
      const surfaces = [...((await options.surfaceLinks?.()) ?? [])]
      if (surfaces.length > 256 || surfaces.some((value) => !validSurfaceLink(value))) {
        error(response, 502, 'E_ADMIN_RESPONSE', '', responseCause('surfaces'))
        return true
      }
      reply(response, 200, { surfaces })
    } catch (cause) {
      error(response, 502, 'E_ADMIN_BACKEND', '', backendCause(cause))
    }
    return true
  }

  async function handlePackageAction(
    request: IncomingMessage,
    response: ServerResponse,
    action: string,
    additiveRequested: boolean,
  ): Promise<true> {
    const statusGet = action === 'publication-status' && request.method === 'GET'
    if ((!statusGet && request.method !== 'POST') || !Object.hasOwn(ACTIONS, action)) {
      error(response, 404, 'E_ADMIN_ROUTE', 'The admin operation does not exist.')
      return true
    }
    const name = action as AdminSurfaceAction
    const method = ACTIONS[name]
    try {
      let body = statusGet
        ? { profile: options.profile }
        : await (name === 'docs/get' ? readBody(request).catch(() => undefined) : readBody(request))
      const docs = name === 'docs/get' ? parseAdminDocsBody(body) : undefined
      if (docs) body = docs.params
      if (
        !record(body) ||
        'includeAdditiveUi' in body ||
        (name === 'docs/get' && !docs) ||
        !validatePackageAdminCall(method, 'params', body).ok
      ) {
        error(response, 400, 'E_ADMIN_REQUEST', 'The admin parameters are not valid.')
        return true
      }
      if (body.profile !== options.profile || ('clientId' in body && body.clientId !== options.clientId)) {
        error(response, 403, 'E_ADMIN_SCOPE', 'The admin request does not belong to this profile.')
        return true
      }
      if (!configuredPermissions.includes(PACKAGE_ADMIN_METHODS[method].administration.permission)) {
        error(response, 403, 'E_ADMIN_PERMISSION', 'The admin permission does not allow this operation.')
        return true
      }
      if (
        method !== '_agnes/v1/applications.clear' &&
        PACKAGE_ADMIN_METHODS[method].administration.execution !== 'read' &&
        (await isReadOnly())
      ) {
        error(response, 409, 'E_ADMIN_READ_ONLY', 'The admin surface is in read-only recovery mode.')
        return true
      }
      if (name === 'docs/get') {
        await serveAdminDocs(options.docs, body, docs?.epoch, response, reply)
        return true
      }
      if (
        additiveRequested &&
        (name === 'list' || name === 'operation/get') &&
        (await options.backendFeatures?.())?.includes('packages.additive-ui.v1')
      )
        body = { ...body, includeAdditiveUi: true }
      const result = await options.invoke(name, body)
      if (
        !validatePackageAdminCall(method, 'result', result).ok ||
        ((method === '_agnes/v1/packages.catalog.list' || method === '_agnes/v1/packages.catalog.refresh') &&
          !validCatalogProjection(
            body as Pick<PackageCatalogListParams, 'includeCommunity' | 'communityVersion'>,
            result as PackageCatalogPage,
          ))
      ) {
        error(response, 502, 'E_ADMIN_RESPONSE', '', responseCause(`result/${name}`))
        return true
      }
      reply(response, 200, result)
    } catch (cause) {
      const rpc = (cause as { rpc?: RpcError })?.rpc
      if (rpc) {
        replyRpc(response, rpc, cause)
        return true
      }
      const reason = record(cause) && record(cause.data) ? cause.data.reason : undefined
      if (name === 'sessions/migrate' && reason === 'session owner unavailable') {
        error(response, 403, 'E_ADMIN_PERMISSION', 'The session is unavailable to this administrator.')
        return true
      }
      if (
        name === 'sessions/migrate' &&
        typeof reason === 'string' &&
        [
          'E_GENERATION_SESSION_OPEN',
          'E_GENERATION_PIN_MISSING',
          'E_GENERATION_SNAPSHOT_MISSING',
          'E_GENERATION_INCOMPATIBLE',
          'E_GENERATION_LOOP_INCOMPATIBLE',
          'E_COMPOSITION_BINDING_MISSING',
          'E_SEAM_PIN_CHANGE',
        ].includes(reason)
      ) {
        error(
          response,
          409,
          reason,
          reason === 'E_GENERATION_SESSION_OPEN'
            ? 'Close the session before migrating its plugins.'
            : reason === 'E_SEAM_PIN_CHANGE'
              ? 'Migrating would replace a pinned seam implementation. List the kinds to replace in repin to confirm.'
              : 'The pinned generation cannot migrate to the current plugins; check snapshot and loop compatibility.',
        )
        return true
      }
      // Only validated DTOs may contain backend detail. Exceptions can contain local paths or secrets.
      error(response, 502, 'E_ADMIN_BACKEND', '', backendCause(cause))
    }
    return true
  }

  return {
    close: () => undefined,
    async handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
      const url = new URL(request.url ?? '/', options.origin)
      const selectionRoute = url.pathname.startsWith('/admin/api/')
      if (!url.pathname.startsWith(PREFIX) && !selectionRoute) return false
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
      response.setHeader('X-Content-Type-Options', 'nosniff')
      response.setHeader('Referrer-Policy', 'no-referrer')
      response.setHeader('X-Frame-Options', 'DENY')
      response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
      const site = request.headers['sec-fetch-site']
      if (
        request.headers.host !== origin.host ||
        (site !== undefined && site !== 'same-origin' && site !== 'none') ||
        (request.headers.origin !== undefined && request.headers.origin !== options.origin) ||
        (['POST', 'PUT'].includes(request.method ?? '') && request.headers.origin !== options.origin) ||
        url.origin !== options.origin ||
        url.search
      ) {
        error(response, 403, 'E_ADMIN_ORIGIN', 'The admin request origin is not valid.')
        return true
      }
      if (options.available && !(await options.available())) {
        reply(response, 503, {
          error: normalizeRpcError(rpcError('SEMANTIC_REJECTED', { code: 'E_HOST_CLOSED' })),
        })
        return true
      }
      if (selectionRoute) {
        const route = url.pathname.slice('/admin/api/'.length)
        if (route === 'credentials' || route.startsWith('credentials/'))
          return handleCredentials(request, response, route)
        if (route === 'fact-chain') return handleFactChain(request, response)
        if (route === 'model-slots') return handleModelSlots(settingsAccess, request, response)
        if (route === 'auto-review') return handleAutoReview(settingsAccess, request, response)
        if (route === 'system-prompt' || route === 'system-prompt/session')
          return handleSystemPrompt(settingsAccess, request, response, route)
        if (route === 'diagnostics' || route === 'diagnostics/doctor')
          return handleDiagnostics(request, response, route)
        if (route === 'runtime' || route === 'reload-local') return handleRuntime(request, response, route)
        if (route.startsWith('tools/') && request.method === 'GET') return handleSessionTools(response, route)
        if (route === 'bundles' || route === 'composition') return handleComposition(request, response, route)
        if (route === 'search' || route === 'search/test')
          return handleSearch(settingsAccess, request, response, route)
        if (route === 'child-engines') return handleChildEngines(settingsAccess, request, response)
        return handleSessionSelection(settingsAccess, request, response, route)
      }
      const action = url.pathname.slice(PREFIX.length)
      const additiveRequested = request.headers[PACKAGE_ADDITIVE_UI_HEADER] === '1'
      if ((action === 'context' || action === 'overview') && request.method === 'GET')
        return handlePackageContext(request, response, action, additiveRequested)
      if (action === 'surfaces' && request.method === 'GET') return handleSurfaces(response)
      return handlePackageAction(request, response, action, additiveRequested)
    },
  }
}
