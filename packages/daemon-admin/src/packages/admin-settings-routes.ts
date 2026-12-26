import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  AutoReviewConfig,
  ChildEnginesSaveParams,
  ChildEnginesState,
  httpRpcError,
  isAdminLoop,
  isAdminModelAdapter,
  isSessionDefaultsSnapshot,
  ModelSlotsSnapshot,
  normalizeRpcError,
  type PackageAdminPermission,
  type RpcError,
  validateAgainst,
} from '@agnes/protocol'
import {
  SystemPromptGetParams,
  SystemPromptSaveParams,
  SystemPromptSnapshot,
} from '@agnes/protocol/gen/agnes-v1'
import { backendCause, invalidResponse } from './admin-failure.js'
import { error, readBody, record, reply, replyRpc } from './admin-http.js'
import type { AdminSurfaceOptions } from './admin-surface.js'
import { configurationFailureStatus } from './permissions.js'

type AdminSettingsAccess = {
  options: AdminSurfaceOptions
  configuredPermissions: readonly PackageAdminPermission[]
  isReadOnly(): Promise<boolean>
}

export async function handleModelSlots(
  access: AdminSettingsAccess,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<true> {
  const { options, configuredPermissions, isReadOnly } = access
  const write = request.method === 'POST'
  if (request.method !== 'GET' && !write) {
    error(response, 404, 'E_ADMIN_ROUTE', '')
    return true
  }
  if (!configuredPermissions.includes(write ? 'packages.activate' : 'packages.read')) {
    error(response, 403, 'E_ADMIN_FORBIDDEN', '')
    return true
  }
  if (write && (await isReadOnly())) {
    error(response, 409, 'E_ADMIN_READ_ONLY', '')
    return true
  }
  if (!options.modelSlots) {
    error(response, 503, 'E_ADMIN_CATALOG_UNAVAILABLE', '')
    return true
  }
  try {
    const input = write ? await readBody(request) : undefined
    if (write && !validateAgainst(ModelSlotsSnapshot, input).ok) {
      error(response, 400, 'CONFIG_INVALID_INPUT', '')
      return true
    }
    const snapshot = write
      ? await options.modelSlots.save(input as import('@agnes/protocol').ModelSlotsSnapshot)
      : await options.modelSlots.get()
    if (!validateAgainst(ModelSlotsSnapshot, snapshot).ok) throw invalidResponse('model-slots')
    reply(response, 200, {
      ...snapshot,
      canSave: configuredPermissions.includes('packages.activate') && !(await isReadOnly()),
    })
  } catch (cause) {
    const rpc = (cause as { rpc?: RpcError })?.rpc
    const reason = record(rpc?.data) ? rpc.data.reason : undefined
    // JsonRpcError.code is numeric. Only direct configuration errors carry a string code.
    const code = record(cause) && typeof cause.code === 'string' ? cause.code : reason
    if (code === 'CONFIG_APPLY_PENDING') {
      error(response, 503, code, '')
      return true
    }
    const conflict = code === 'CONFIG_REVISION_CONFLICT'
    const invalid = code === 'CONFIG_MODEL_UNAVAILABLE' || code === 'CONFIG_INVALID_INPUT'
    error(
      response,
      conflict ? 409 : invalid ? 400 : 502,
      conflict ? 'CONFIG_REVISION_CONFLICT' : invalid ? 'CONFIG_INVALID_INPUT' : 'E_ADMIN_BACKEND',
      '',
      backendCause(cause),
    )
  }
  return true
}

export async function handleAutoReview(
  access: AdminSettingsAccess,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<true> {
  const { options, configuredPermissions, isReadOnly } = access
  const write = request.method === 'POST'
  if (request.method !== 'GET' && !write) {
    error(response, 404, 'E_ADMIN_ROUTE', '')
    return true
  }
  if (!configuredPermissions.includes(write ? 'packages.activate' : 'packages.read')) {
    error(response, 403, 'E_ADMIN_FORBIDDEN', '')
    return true
  }
  if (write && (await isReadOnly())) {
    error(response, 409, 'E_ADMIN_READ_ONLY', '')
    return true
  }
  if (!options.autoReview) {
    error(response, 503, 'E_ADMIN_CATALOG_UNAVAILABLE', '')
    return true
  }
  const input = write ? await readBody(request).catch(() => undefined) : {}
  if (write && !validateAgainst(AutoReviewConfig, input).ok) {
    error(response, 400, 'CONFIG_INVALID_INPUT', '')
    return true
  }
  try {
    const result = write
      ? await options.autoReview.save(input as import('@agnes/protocol').AutoReviewConfig)
      : await options.autoReview.get()
    if (!validateAgainst(AutoReviewConfig, result).ok) throw invalidResponse('auto-review')
    reply(response, 200, result)
  } catch (cause) {
    const rpc = (cause as { rpc?: RpcError } | null)?.rpc
    if (rpc) replyRpc(response, rpc, cause)
    else error(response, 502, 'E_ADMIN_BACKEND', '', backendCause(cause))
  }
  return true
}

export async function handleSystemPrompt(
  access: AdminSettingsAccess,
  request: IncomingMessage,
  response: ServerResponse,
  route: 'system-prompt' | 'system-prompt/session',
): Promise<true> {
  const { options, configuredPermissions, isReadOnly } = access
  const sessionPreview = route === 'system-prompt/session'
  const write = !sessionPreview && request.method === 'POST'
  if (request.method !== (sessionPreview || write ? 'POST' : 'GET')) {
    error(response, 404, 'E_ADMIN_ROUTE', '')
    return true
  }
  if (!configuredPermissions.includes(write ? 'packages.activate' : 'packages.read')) {
    error(response, 403, 'E_ADMIN_FORBIDDEN', '')
    return true
  }
  if (write && (await isReadOnly())) {
    error(response, 409, 'E_ADMIN_READ_ONLY', '')
    return true
  }
  if (!options.systemPrompt) {
    error(response, 503, 'E_ADMIN_CATALOG_UNAVAILABLE', '')
    return true
  }
  try {
    const input = write || sessionPreview ? await readBody(request) : undefined
    if (write && !validateAgainst(SystemPromptSaveParams, input).ok) {
      error(response, 400, 'CONFIG_INVALID_INPUT', '')
      return true
    }
    if (
      sessionPreview &&
      (!validateAgainst(SystemPromptGetParams, input).ok ||
        !record(input) ||
        typeof input.sessionId !== 'string')
    ) {
      error(response, 400, 'E_ADMIN_REQUEST', '')
      return true
    }
    const result = write
      ? await options.systemPrompt.save(input as import('@agnes/protocol').SystemPromptSaveParams)
      : await options.systemPrompt.get(
          sessionPreview ? (input as import('@agnes/protocol').SystemPromptGetParams) : undefined,
        )
    if (!validateAgainst(SystemPromptSnapshot, result).ok) throw invalidResponse('system-prompt')
    reply(response, 200, result)
  } catch (failure) {
    const envelope =
      record(failure) && typeof failure.code === 'number' && record(failure.data)
        ? normalizeRpcError(failure as unknown as RpcError)
        : httpRpcError(502, 'E_ADMIN_BACKEND', backendCause(failure))
    reply(response, configurationFailureStatus(envelope.data?.code), { error: envelope })
  }
  return true
}

export async function handleSearch(
  access: AdminSettingsAccess,
  request: IncomingMessage,
  response: ServerResponse,
  route: 'search' | 'search/test',
): Promise<true> {
  const { options, configuredPermissions, isReadOnly } = access
  const method = request.method ?? 'GET'
  const allowed = route === 'search' ? method === 'GET' || method === 'PUT' : method === 'POST'
  if (!allowed) {
    error(response, 404, 'E_ADMIN_ROUTE', 'The admin operation does not exist.')
    return true
  }
  const write = method !== 'GET'
  if (!configuredPermissions.includes(write ? 'packages.activate' : 'packages.read')) {
    error(response, 403, 'E_ADMIN_FORBIDDEN', 'You do not have permission to perform this action.')
    return true
  }
  if (write && (await isReadOnly())) {
    error(response, 409, 'E_ADMIN_READ_ONLY', 'The admin surface is in read-only recovery mode.')
    return true
  }
  if (!options.searchAdmin) {
    error(response, 503, 'E_ADMIN_SEARCH_UNAVAILABLE', 'Search settings are unavailable.')
    return true
  }
  let body: unknown
  if (write) {
    try {
      body = await readBody(request)
    } catch {
      error(response, 400, 'E_ADMIN_REQUEST', 'The admin parameters are not valid.')
      return true
    }
  }
  try {
    const result = await options.searchAdmin.handle(method, route, body)
    if (result.status < 200 || result.status > 599) throw new Error('status')
    reply(response, result.status, result.body)
  } catch (cause) {
    const rpc = (cause as { rpc?: RpcError })?.rpc
    if (rpc) {
      reply(response, 409, { error: normalizeRpcError(rpc) })
      return true
    }
    error(response, 502, 'E_ADMIN_SEARCH', 'Search settings could not be confirmed.')
  }
  return true
}

export async function handleChildEngines(
  access: AdminSettingsAccess,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<true> {
  const { options, configuredPermissions, isReadOnly } = access
  const write = request.method === 'PUT'
  if (!write && request.method !== 'GET') {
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
  const provider = options.childEngines
  if (!provider) {
    error(response, 503, 'E_ADMIN_CATALOG_UNAVAILABLE', 'Child engine configuration is unavailable.')
    return true
  }
  try {
    let result: unknown
    if (write) {
      let body: unknown
      try {
        body = await readBody(request)
      } catch {
        body = undefined
      }
      if (!validateAgainst(ChildEnginesSaveParams, body).ok) {
        error(response, 400, 'E_ADMIN_REQUEST', 'The admin parameters are not valid.')
        return true
      }
      result = await provider.save(body)
    } else result = await provider.get()
    if (!validateAgainst(ChildEnginesState, result).ok) throw invalidResponse('child-engines')
    reply(response, 200, result)
  } catch (cause) {
    const rpc = (cause as { rpc?: RpcError })?.rpc
    if (rpc) {
      replyRpc(response, rpc, cause)
      return true
    }
    const code = record(cause) && typeof cause.code === 'string' ? cause.code : undefined
    const conflict = code === 'CONFIG_REVISION_CONFLICT'
    const invalid = code === 'CONFIG_INVALID_INPUT'
    error(
      response,
      conflict ? 409 : invalid ? 400 : 502,
      conflict ? 'CONFIG_REVISION_CONFLICT' : invalid ? 'CONFIG_INVALID_INPUT' : 'E_ADMIN_BACKEND',
      conflict
        ? 'Configuration changed; reload and try again.'
        : invalid
          ? 'The child engine configuration is not valid.'
          : 'The backend response could not be confirmed.',
      backendCause(cause),
    )
  }
  return true
}

export async function handleSessionSelection(
  access: AdminSettingsAccess,
  request: IncomingMessage,
  response: ServerResponse,
  route: string,
): Promise<true> {
  const { options, configuredPermissions, isReadOnly } = access
  const write = route === 'defaults' && request.method === 'PUT'
  if (!write && !(request.method === 'GET' && ['loops', 'model-adapters', 'defaults'].includes(route))) {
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
  const provider = options.sessionSelection
  if (!provider) {
    error(response, 503, 'E_ADMIN_CATALOG_UNAVAILABLE', 'Session selection catalogs are unavailable.')
    return true
  }
  try {
    let result: unknown
    if (write) {
      let body: unknown
      try {
        body = await readBody(request)
      } catch {
        body = undefined
      }
      if (!isSessionDefaultsSnapshot(body)) {
        error(response, 400, 'E_ADMIN_REQUEST', 'The admin parameters are not valid.')
        return true
      }
      result = await provider.saveDefaults(body)
    } else if (route === 'loops') {
      const [loops, defaults] = await Promise.all([provider.loops(), provider.getDefaults()])
      if (loops.length > 4096 || !loops.every(isAdminLoop) || !isSessionDefaultsSnapshot(defaults))
        throw invalidResponse('catalog')
      const presets = await provider.presets?.()
      if (
        presets &&
        (presets.length > 4096 ||
          !presets.every((preset) => isSessionDefaultsSnapshot({ revision: 0, defaults: { preset } })))
      )
        throw invalidResponse('preset-catalog')
      reply(response, 200, { loops, ...defaults, ...(presets ? { presets } : {}) })
      return true
    } else if (route === 'model-adapters') {
      const modelAdapters = await provider.modelAdapters()
      if (modelAdapters.length > 4096 || !modelAdapters.every(isAdminModelAdapter))
        throw invalidResponse('catalog')
      reply(response, 200, { modelAdapters })
      return true
    } else result = await provider.getDefaults()
    if (!isSessionDefaultsSnapshot(result)) throw invalidResponse('defaults')
    reply(response, 200, result)
  } catch (cause) {
    const rpc = (cause as { rpc?: RpcError })?.rpc
    if (rpc) {
      replyRpc(response, rpc, cause)
      return true
    }
    const code = record(cause) ? cause.code : undefined
    const conflict = code === 'CONFIG_REVISION_CONFLICT'
    const invalid = code === 'CONFIG_INVALID_INPUT' || code === 'CONFIG_MODEL_UNAVAILABLE'
    error(
      response,
      conflict ? 409 : invalid ? 400 : 502,
      conflict ? 'CONFIG_REVISION_CONFLICT' : invalid ? 'E_ADMIN_SELECTION' : 'E_ADMIN_BACKEND',
      conflict
        ? 'Configuration changed; reload and try again.'
        : invalid
          ? 'The selected loop, adapter or model is unavailable.'
          : 'The backend response could not be confirmed.',
      backendCause(cause),
    )
  }
  return true
}
