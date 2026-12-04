import type { IncomingMessage, ServerResponse } from 'node:http'
import { httpRpcError, validateMethod } from '@agnes/protocol'
import type { Client } from '@agnes/sdk'
import { ChannelRefusal } from './channel-dedicated.js'
import { channelWorkbench } from './channel-workbench.js'

const PAIRING_REFUSALS = [
  'TARGET_PAIRED',
  'TARGET_UNAVAILABLE',
  'CHANNEL_UNAVAILABLE',
  'CHANNEL_CLAIMED',
  'ID_CONFLICT',
]

const SESSION_CHANNEL_METHODS = {
  'channels.sessionList': '_agnes/v1/session.channels.list',
  'channels.sessionBind': '_agnes/v1/session.channels.bind',
  'channels.sessionUpdate': '_agnes/v1/session.channels.update',
  'channels.sessionUnbind': '_agnes/v1/session.channels.unbind',
} as const

const CHANNEL_AUTH_METHODS = {
  'channels.auth.start': '_agnes/v1/channels.auth.start',
  'channels.auth.poll': '_agnes/v1/channels.auth.poll',
  'channels.auth.submitCode': '_agnes/v1/channels.auth.submitCode',
  'channels.auth.cancel': '_agnes/v1/channels.auth.cancel',
} as const

type SessionChannelMethod = keyof typeof SESSION_CHANNEL_METHODS
type ChannelAuthMethod = keyof typeof CHANNEL_AUTH_METHODS

function dispatchWorkbench(
  api: ReturnType<typeof channelWorkbench>,
  method: string,
  record: Record<string, unknown>,
) {
  switch (method) {
    case 'channels.availability':
      return api.availability()
    case 'channels.overview':
      return api.overview()
    case 'channels.context':
      return api.context(
        String(record.extension),
        String(record.sessionId),
        typeof record.instanceId === 'string' ? record.instanceId : undefined,
      )
    case 'channels.remove':
      return api.remove(record)
    case 'channels.dedicatedContext':
      return api.dedicatedContext(String(record.extension))
    case 'channels.configureDedicated':
      return api.configureDedicated(record)
    case 'channels.configureConnection':
      return api.configureConnection(record)
    case 'channels.sessionList':
      return api.sessionList(record)
    case 'channels.sessionBind':
      return api.sessionBind(record)
    case 'channels.sessionUpdate':
      return api.sessionUpdate(record)
    case 'channels.sessionUnbind':
      return api.sessionUnbind(record)
    case 'channels.auth.start':
      return api.authStart(record)
    case 'channels.auth.poll':
      return api.authPoll(record)
    case 'channels.auth.submitCode':
      return api.authSubmitCode(record)
    case 'channels.auth.cancel':
      return api.authCancel(record)
    default:
      return api.configure(record)
  }
}

function replyWorkbenchError(
  reply: (response: ServerResponse, status: number, value: unknown) => void,
  response: ServerResponse,
  method: string,
  error: unknown,
) {
  // A deterministic connection refusal is distinct from an unconfirmed outcome.
  if (error instanceof ChannelRefusal) {
    const refused = httpRpcError(409, 'CHANNEL_REFUSED')
    const reason = error.reason ? { reason: error.reason } : {}
    reply(response, 409, { error: { ...refused, data: { ...refused.data, ...reason } } })
    return
  }
  if (Object.hasOwn(SESSION_CHANNEL_METHODS, method) || Object.hasOwn(CHANNEL_AUTH_METHODS, method)) {
    const code = (error as { data?: { code?: unknown } }).data?.code
    if (code === 'CAPABILITY_DENIED') {
      reply(response, 403, { error: httpRpcError(403, 'CAPABILITY_DENIED') })
      return
    }
    if (code === 'INVALID_PARAMS') {
      reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
      return
    }
    if (code === 'OVERLOADED') {
      reply(response, 429, { error: httpRpcError(429, 'OVERLOADED') })
      return
    }
    if (code === 'OUTCOME_UNKNOWN') {
      reply(response, 503, { error: httpRpcError(503, 'OUTCOME_UNKNOWN') })
      return
    }
    if (code === 'SEMANTIC_REJECTED' || code === 'ID_CONFLICT' || code === 'SESSION_ARCHIVED') {
      reply(response, 409, { error: httpRpcError(409, code) })
      return
    }
  }
  reply(response, 503, { error: httpRpcError(503, 'UNAVAILABLE') })
}

/** Fixed workbench controls. Browser SDK control-plane restrictions remain in force. */
export function channelRelay(input: {
  client: Client
  origin: string
  profile: string
  initialize(): Promise<unknown>
  body(request: IncomingMessage): Promise<Record<string, unknown> | undefined>
  reply(response: ServerResponse, status: number, value: unknown): void
}) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', input.origin)
    if (url.pathname !== '/api/channels') return false
    if (
      request.method !== 'POST' ||
      url.search ||
      request.headers.host !== new URL(input.origin).host ||
      request.headers.origin !== input.origin
    ) {
      request.resume()
      input.reply(response, 403, { error: httpRpcError(403, 'CAPABILITY_DENIED') })
      return true
    }
    const body = await input.body(request)
    if (body?.method === 'channels.pairing') {
      const params = pairingParams(body)
      if (!params) {
        input.reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
        return true
      }
      try {
        await input.initialize()
        input.reply(response, 200, await channelWorkbench(input.client, input.profile).pairing(params))
      } catch (error) {
        // Only the fixed refusal codes pass through; the daemon's message never does.
        const code = String((error as { data?: { code?: unknown } }).data?.code)
        input.reply(response, PAIRING_REFUSALS.includes(code) ? 409 : 503, {
          error: PAIRING_REFUSALS.includes(code) ? httpRpcError(409, code) : httpRpcError(503, 'UNAVAILABLE'),
        })
      }
      return true
    }
    if (typeof body?.method === 'string' && Object.hasOwn(WORKBENCH_FIELDS, body.method)) {
      const record = workbenchParams(body.method, body)
      if (!record) {
        input.reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
        return true
      }
      try {
        await input.initialize()
        const api = channelWorkbench(input.client, input.profile)
        input.reply(response, 200, await dispatchWorkbench(api, body.method, record))
      } catch (error) {
        replyWorkbenchError(input.reply, response, body.method, error)
      }
      return true
    }
    const method =
      body?.method === '_agnes/v1/extension.callScoped' || body?.method === '_agnes/v1/extension.call'
        ? body.method
        : undefined
    const params = body?.params
    const profile = method === '_agnes/v1/extension.callScoped'
    const session = method === '_agnes/v1/extension.call'
    const allowed = profile
      ? ['channel.configuration', 'channel.status', 'channel.check', 'channel.configure']
      : session
        ? ['channel.session', 'channel.bind', 'channel.unbind']
        : []
    if (
      !body ||
      Object.keys(body).some((key) => !['method', 'params'].includes(key)) ||
      !params ||
      typeof params !== 'object' ||
      Array.isArray(params) ||
      typeof method !== 'string' ||
      !allowed.includes(String((params as Record<string, unknown>).service)) ||
      !validateMethod(method, 'params', params).ok
    ) {
      input.reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
      return true
    }
    try {
      await input.initialize()
      const catalog = await input.client.call<{
        providers: { extension: string; bindingAvailable: boolean }[]
      }>('_agnes/v1/channels.catalog', {})
      const provider = catalog.providers.find(
        (row) => row.extension === (params as Record<string, unknown>).extension,
      )
      if (!provider || (session && !provider.bindingAvailable)) {
        input.reply(response, 403, { error: httpRpcError(403, 'CAPABILITY_DENIED') })
        return true
      }
      input.reply(response, 200, await input.client.call(method, params))
    } catch {
      input.reply(response, 503, { error: httpRpcError(503, 'UNAVAILABLE') })
    }
    return true
  }
}

const CONNECTION_FIELDS = ['credentialRefs', 'config', 'allowFrom', 'requireMention', 'operationId']
/** Workbench methods and the only fields each accepts. Identity, paths and agents are server-derived. */
const WORKBENCH_FIELDS: Record<string, readonly string[]> = {
  'channels.availability': [],
  'channels.overview': [],
  'channels.context': ['extension', 'sessionId', 'instanceId'],
  'channels.configure': [
    'extension',
    'sessionId',
    'instanceId',
    'replaceId',
    ...CONNECTION_FIELDS,
    'configurationRevision',
  ],
  'channels.remove': ['extension', 'instanceId', 'operationId', 'configurationRevision', 'expectedVersion'],
  'channels.dedicatedContext': ['extension'],
  'channels.configureDedicated': [
    'extension',
    'workspaceId',
    'instanceId',
    ...CONNECTION_FIELDS,
    'configurationRevision',
  ],
  'channels.configureConnection': [
    'extension',
    'instanceId',
    'label',
    'mode',
    'allowedWorkspaces',
    'unboundPolicy',
    'workspace',
    'agent',
    ...CONNECTION_FIELDS,
    'configurationRevision',
  ],
  'channels.sessionList': ['sessionId'],
  'channels.sessionBind': [
    'sessionId',
    'extension',
    'instanceId',
    'targetId',
    'mode',
    'verbosity',
    'capabilities',
    'expectedVersion',
    'commandId',
  ],
  'channels.sessionUpdate': [
    'sessionId',
    'extension',
    'instanceId',
    'targetId',
    'mode',
    'verbosity',
    'capabilities',
    'expectedVersion',
    'commandId',
  ],
  'channels.sessionUnbind': [
    'sessionId',
    'extension',
    'instanceId',
    'targetId',
    'expectedVersion',
    'commandId',
  ],
  'channels.auth.start': ['extension', 'mode', 'config', 'bind'],
  'channels.auth.poll': ['attemptId', 'bind'],
  'channels.auth.submitCode': ['attemptId', 'code', 'bind'],
  'channels.auth.cancel': ['attemptId', 'bind'],
}

function isNonEmptyText(record: Record<string, unknown>, key: string, max = 512): boolean {
  return (
    typeof record[key] === 'string' &&
    (record[key] as string).length > 0 &&
    (record[key] as string).length <= max
  )
}

function validConnectionCore(record: Record<string, unknown>, requireInstanceId: boolean): boolean {
  const refs = record.credentialRefs
  return (
    (!requireInstanceId || isNonEmptyText(record, 'instanceId')) &&
    isNonEmptyText(record, 'operationId') &&
    isNonEmptyText(record, 'configurationRevision') &&
    !!refs &&
    typeof refs === 'object' &&
    !Array.isArray(refs) &&
    Object.keys(refs).length <= 32 &&
    Object.values(refs).every(
      (ref) =>
        typeof ref === 'string' && ref.length <= 256 && /^secret:\/\/[a-z0-9-]+\/[a-z0-9._-]+$/.test(ref),
    ) &&
    (record.allowFrom === undefined ||
      (Array.isArray(record.allowFrom) &&
        record.allowFrom.length <= 1024 &&
        record.allowFrom.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 256))) &&
    (record.requireMention === undefined || typeof record.requireMention === 'boolean') &&
    (record.config === undefined ||
      (!!record.config && typeof record.config === 'object' && !Array.isArray(record.config)))
  )
}

function validConfigureConnection(record: Record<string, unknown>): boolean {
  return (
    validConnectionCore(record, false) &&
    (record.instanceId === undefined ||
      (typeof record.instanceId === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(record.instanceId))) &&
    (record.label === undefined || (typeof record.label === 'string' && record.label.length <= 128)) &&
    (record.mode === undefined || record.mode === 'shared' || record.mode === 'dedicated') &&
    (record.unboundPolicy === undefined ||
      record.unboundPolicy === 'guide' ||
      record.unboundPolicy === 'auto-create' ||
      record.unboundPolicy === 'silent') &&
    (record.workspace === undefined || isNonEmptyText(record, 'workspace', 4096)) &&
    (record.allowedWorkspaces === undefined ||
      (Array.isArray(record.allowedWorkspaces) &&
        record.allowedWorkspaces.length <= 64 &&
        record.allowedWorkspaces.every(
          (entry) => typeof entry === 'string' && entry.length > 0 && entry.length <= 4096,
        ))) &&
    (record.agent === undefined ||
      (isNonEmptyText(record, 'agent') && /^[a-zA-Z0-9@_./#-]+$/.test(record.agent as string)))
  )
}

function workbenchParams(method: string, body: Record<string, unknown>) {
  const { params } = body
  const record =
    params && typeof params === 'object' && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : undefined
  if (
    Object.keys(body).some((key) => !['method', 'params'].includes(key)) ||
    !record ||
    Object.keys(record).some((key) => !WORKBENCH_FIELDS[method]?.includes(key))
  )
    return undefined
  if (Object.hasOwn(SESSION_CHANNEL_METHODS, method)) {
    return validateMethod(SESSION_CHANNEL_METHODS[method as SessionChannelMethod], 'params', record).ok
      ? record
      : undefined
  }
  if (Object.hasOwn(CHANNEL_AUTH_METHODS, method)) {
    return validateMethod(CHANNEL_AUTH_METHODS[method as ChannelAuthMethod], 'params', record).ok
      ? record
      : undefined
  }
  if (method === 'channels.overview' || method === 'channels.availability') return record
  if (!isNonEmptyText(record, 'extension')) return undefined
  if (
    (['channels.context', 'channels.configure'].includes(method) && !isNonEmptyText(record, 'sessionId')) ||
    (method === 'channels.remove' &&
      (!isNonEmptyText(record, 'instanceId') ||
        !isNonEmptyText(record, 'operationId') ||
        !isNonEmptyText(record, 'configurationRevision') ||
        !Number.isSafeInteger(record.expectedVersion) ||
        Number(record.expectedVersion) < 0)) ||
    (method === 'channels.configure' && !validConnectionCore(record, true)) ||
    (method === 'channels.configureDedicated' &&
      (!isNonEmptyText(record, 'workspaceId') || !validConnectionCore(record, true))) ||
    (method === 'channels.configureConnection' && !validConfigureConnection(record))
  )
    return undefined
  return record
}

/** The pairing controls: list targets, mint a code (behind a person's approval) and revoke a pairing. */
function pairingParams(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const { params } = body
  if (Object.keys(body).some((key) => !['method', 'params'].includes(key))) return undefined
  if (!params || typeof params !== 'object' || Array.isArray(params)) return undefined
  return validateMethod('_agnes/v1/channels.pairing', 'params', params).ok
    ? (params as Record<string, unknown>)
    : undefined
}
