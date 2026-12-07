import type { IncomingMessage, ServerResponse } from 'node:http'
import { type AppServerMethods, httpRpcError, validateMethod } from '@agnes/protocol'
import type { Client } from '@agnes/sdk'
import { ChannelRemovalConflict, channelWorkbench } from './channel-workbench.js'

const CHANNEL_AUTH_METHODS = {
  'channels.auth.start': '_agnes/v1/channels.auth.start',
  'channels.auth.poll': '_agnes/v1/channels.auth.poll',
  'channels.auth.submitCode': '_agnes/v1/channels.auth.submitCode',
  'channels.auth.cancel': '_agnes/v1/channels.auth.cancel',
} as const

const WORKBENCH_FIELDS = {
  'channels.availability': [],
  'channels.overview': [],
  'channels.remove': ['extension', 'instanceId', 'operationId', 'configurationRevision', 'expectedVersion'],
  'channels.auth.start': ['extension', 'mode', 'bind'],
  'channels.auth.poll': ['attemptId', 'bind'],
  'channels.auth.submitCode': ['attemptId', 'code', 'bind'],
  'channels.auth.cancel': ['attemptId', 'bind'],
} as const

type ChannelAuthMethod = keyof typeof CHANNEL_AUTH_METHODS
type WorkbenchMethod = keyof typeof WORKBENCH_FIELDS
type AuthBinding = AppServerMethods['_agnes/v1/channels.auth.start']['params']['bind']

function isWorkbenchMethod(method: unknown): method is WorkbenchMethod {
  return typeof method === 'string' && Object.hasOwn(WORKBENCH_FIELDS, method)
}

function isChannelAuthMethod(method: WorkbenchMethod): method is ChannelAuthMethod {
  return Object.hasOwn(CHANNEL_AUTH_METHODS, method)
}

function dispatchWorkbench(client: Client, method: WorkbenchMethod, record: Record<string, unknown>) {
  if (isChannelAuthMethod(method)) return client.call(CHANNEL_AUTH_METHODS[method], record)
  const api = channelWorkbench(client)
  switch (method) {
    case 'channels.availability':
      return api.availability()
    case 'channels.overview':
      return api.overview()
    case 'channels.remove':
      return api.remove(record)
  }
}

function replyWorkbenchError(
  reply: (response: ServerResponse, status: number, value: unknown) => void,
  response: ServerResponse,
  method: WorkbenchMethod,
  error: unknown,
) {
  if (error instanceof ChannelRemovalConflict) {
    reply(response, 409, { error: httpRpcError(409, 'REVISION_CONFLICT') })
    return
  }
  if (isChannelAuthMethod(method)) {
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
    if (!body || !isWorkbenchMethod(body.method)) {
      input.reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
      return true
    }
    const { method } = body
    const record = workbenchParams(method, body)
    if (!record) {
      input.reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
      return true
    }
    try {
      await input.initialize()
      input.reply(response, 200, await dispatchWorkbench(input.client, method, record))
    } catch (error) {
      replyWorkbenchError(input.reply, response, method, error)
    }
    return true
  }
}

function isNonEmptyText(record: Record<string, unknown>, key: string): boolean {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 && value.length <= 512
}

function workbenchParams(method: WorkbenchMethod, body: Record<string, unknown>) {
  const { params } = body
  if (
    Object.keys(body).some((key) => !['method', 'params'].includes(key)) ||
    !params ||
    typeof params !== 'object' ||
    Array.isArray(params)
  )
    return undefined
  const record = params as Record<string, unknown>
  const fields: readonly string[] = WORKBENCH_FIELDS[method]
  if (Object.keys(record).some((key) => !fields.includes(key))) return undefined

  if (isChannelAuthMethod(method)) {
    if (!validateMethod(CHANNEL_AUTH_METHODS[method], 'params', record).ok) return undefined
    if (method === 'channels.auth.start' && record.mode !== 'qr') return undefined
    const bind = record.bind as AuthBinding
    return bind && ('kind' in bind || bind.instanceId !== undefined) ? record : undefined
  }

  if (
    method === 'channels.remove' &&
    (!isNonEmptyText(record, 'extension') ||
      !isNonEmptyText(record, 'instanceId') ||
      !isNonEmptyText(record, 'operationId') ||
      !isNonEmptyText(record, 'configurationRevision') ||
      !Number.isSafeInteger(record.expectedVersion) ||
      Number(record.expectedVersion) < 0)
  )
    return undefined
  return record
}
