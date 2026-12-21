import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  httpRpcError,
  type ProfileServiceCallParams,
  type ProfileServiceOperationParams,
  validateMethod,
} from '@agnes/protocol'
import type { Client } from '@agnes/sdk'

/** The composer is first-party, not a client-module row. It cannot supply an owner or read scope. */
function composerSelection(body: Record<string, unknown>): ProfileServiceCallParams | undefined {
  const { service, operationId } = body
  if (
    !Object.keys(body).every((key) => ['service', 'operationId', 'input'].includes(key)) ||
    (service !== 'fusion.previewSelection' && service !== 'fusion.stageSelection') ||
    (service === 'fusion.stageSelection' ? typeof operationId !== 'string' : operationId !== undefined)
  )
    return
  const params = {
    extension: 'plugin/6917775c7c7e027e',
    service,
    input: body.input,
    ...(operationId === undefined ? {} : { operationId }),
  }
  if (validateMethod('_agnes/v1/extension.callScoped', 'params', params).ok)
    return params as ProfileServiceCallParams
}

/** Same-origin profile relay. Reconciles the current roster without opening a session. */
export function profileServiceRelay(input: {
  client: Client
  origin: string
  profile: string
  initialize(): Promise<unknown>
  body(request: IncomingMessage): Promise<Record<string, unknown> | undefined>
  reply(response: ServerResponse, status: number, value: unknown): void
}) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', input.origin)
    const composer = url.pathname === '/api/fusion/selection'
    if (!composer && url.pathname !== '/api/client-modules/profile') return false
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
    if (composer) {
      const params = body && composerSelection(body)
      if (!params) {
        input.reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
        return true
      }
      try {
        await input.initialize()
        input.reply(response, 200, await input.client.call('_agnes/v1/extension.callScoped', params))
      } catch {
        input.reply(response, 503, { error: httpRpcError(503, 'UNAVAILABLE') })
      }
      return true
    }
    if (
      !body ||
      !Object.keys(body).every((key) =>
        [
          'rowId',
          'service',
          'input',
          'operationId',
          'read',
          'sessionReads',
          'bindingDigest',
          'includeApprovalStatus',
        ].includes(key),
      ) ||
      typeof body.rowId !== 'string' ||
      (body.bindingDigest !== undefined &&
        (typeof body.bindingDigest !== 'string' || !/^[a-f0-9]{64}$/.test(body.bindingDigest)))
    ) {
      input.reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
      return true
    }
    try {
      await input.initialize()
      const digest = body.bindingDigest
      const roster =
        digest === undefined
          ? await input.client.clientModules.list(input.profile)
          : await input.client.clientModules.listAdditive(input.profile)
      if ('additiveAuthority' in roster && roster.additiveAuthority === 'unavailable')
        throw new Error('unavailable additive authority')
      const row = roster.rows.find(
        (candidate) =>
          candidate.rowId === body.rowId &&
          candidate.enabled &&
          candidate.phase === 'ready' &&
          candidate.services?.includes(String(body.service)) &&
          (digest === undefined
            ? candidate.documentAdmission?.kind !== 'approved-additive'
            : candidate.documentAdmission?.kind === 'approved-additive' &&
              candidate.documentAdmission.bindingDigest === digest &&
              candidate.binding?.availability === 'active' &&
              candidate.binding.profileId === input.profile),
      )
      if (!row?.extIds?.includes(row.moduleName)) throw new Error('unavailable row')
      const params = {
        extension: row.moduleName,
        service: body.service,
        ...(digest === undefined ? {} : { clientModule: { rowId: row.rowId, bindingDigest: digest } }),
        ...(body.operationId !== undefined ? { operationId: body.operationId } : {}),
      }
      const method =
        body.read === true ? '_agnes/v1/extension.readOperation' : '_agnes/v1/extension.callScoped'
      const call =
        body.read === true
          ? {
              ...params,
              ...(body.includeApprovalStatus === true ? { includeApprovalStatus: true } : {}),
            }
          : {
              ...params,
              input: body.input ?? {},
              ...(body.sessionReads !== undefined ? { sessionReads: body.sessionReads } : {}),
            }
      if (
        (body.read !== undefined && body.read !== true) ||
        (body.includeApprovalStatus !== undefined &&
          (body.read !== true || body.includeApprovalStatus !== true)) ||
        (body.read && (body.input !== undefined || body.sessionReads !== undefined)) ||
        !validateMethod(method, 'params', call).ok
      ) {
        input.reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
        return true
      }
      const result =
        method === '_agnes/v1/extension.readOperation'
          ? await input.client.call(method, call as ProfileServiceOperationParams)
          : await input.client.call(method, call as ProfileServiceCallParams)
      input.reply(response, 200, result)
    } catch {
      input.reply(response, 503, { error: httpRpcError(503, 'UNAVAILABLE') })
    }
    return true
  }
}
