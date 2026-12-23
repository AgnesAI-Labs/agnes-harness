import type { IncomingMessage, ServerResponse } from 'node:http'
import { pluginRowSource } from '@agnes/host-extensions/ext-host/row-extension-host'
import {
  httpRpcError,
  type PluginUiEntriesResult,
  type ProfileServiceCallParams,
  type ProfileServiceOperationParams,
  validateMethod,
} from '@agnes/protocol'
import type { Client } from '@agnes/sdk'
import { type CompanionSave, isCompanionSave } from '@agnes/web/companion-models'
import { attestDesktopLaunch } from './companion-attestation.js'
import { prepareCompanionSave } from './companion-credentials.js'

const companionRow = 'ext:yuzigewmy.skypilot/main'

function companionCall(
  body: Record<string, unknown>,
): ProfileServiceCallParams | ProfileServiceOperationParams | undefined {
  const { service, operationId, read } = body
  const save = service === 'skypilot.config.save' && !read
  if (
    !Object.keys(body).every(
      (key) =>
        ['profile', 'integrity', 'service', 'operationId', 'read'].includes(key) || (save && key === 'input'),
    ) ||
    typeof body.integrity !== 'string' ||
    typeof service !== 'string' ||
    (save && !isCompanionSave(body.input)) ||
    (read !== undefined && read !== true)
  )
    return
  const extension = pluginRowSource(companionRow)
  if (
    ['skypilot.companion.status', 'skypilot.config.get', 'skypilot.models.catalog'].includes(service) &&
    operationId === undefined &&
    !read
  )
    return { extension, service, input: {} }
  if (
    ![
      'skypilot.launch',
      'skypilot.stop',
      'skypilot.config.save',
      'skypilot.test.live',
      'skypilot.test.cua',
    ].includes(service) ||
    typeof operationId !== 'string'
  )
    return
  const params = { extension, service, operationId }
  if (!validateMethod('_agnes/v1/extension.readOperation', 'params', params).ok) return
  return read ? { ...params, includeApprovalStatus: true } : { ...params, input: {} }
}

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
  dataDir: string
  attest?(digest: string): Promise<void>
  origin: string
  profile: string
  initialize(): Promise<unknown>
  body(request: IncomingMessage): Promise<Record<string, unknown> | undefined>
  reply(response: ServerResponse, status: number, value: unknown): void
}) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', input.origin)
    const composer = url.pathname === '/api/fusion/selection'
    const companion = url.pathname === '/api/skypilot/companion'
    if (!composer && !companion && url.pathname !== '/api/client-modules/profile') return false
    if (
      request.method !== 'POST' ||
      url.search ||
      request.headers.host !== new URL(input.origin).host ||
      request.headers.origin !== input.origin ||
      // Published workbenches rewrite Origin and Host but strip private x-agnes-* headers.
      (companion &&
        (url.origin !== input.origin ||
          url.hostname !== '127.0.0.1' ||
          request.socket.remoteAddress !== '127.0.0.1' ||
          request.headers['x-agnes-companion-local'] !== '1' ||
          Object.keys(request.headers).some((name) =>
            /^(forwarded$|x-forwarded-|x-real-ip$|via$)/.test(name),
          )))
    ) {
      request.resume()
      input.reply(response, 403, { error: httpRpcError(403, 'CAPABILITY_DENIED') })
      return true
    }
    const body = await input.body(request)
    if (composer || companion) {
      const params = body && (companion ? companionCall(body) : composerSelection(body))
      if (!body || !params) {
        input.reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
        return true
      }
      if (companion && body.profile !== input.profile) {
        input.reply(response, 403, { error: httpRpcError(403, 'CAPABILITY_DENIED') })
        return true
      }
      try {
        await input.initialize()
        if (companion) {
          const { entries } = await input.client.call<PluginUiEntriesResult>(
            '_agnes/v1/clientModules.uiEntries',
            {
              profile: input.profile,
            },
          )
          if (
            !entries.some(
              (entry) =>
                entry.companion === 'skypilot' &&
                entry.packageId === '@yuzigewmy/skypilot' &&
                entry.rowId === companionRow &&
                entry.integrity === body.integrity &&
                entry.id === 'desktop-companion' &&
                entry.placement === 'sidebar',
            )
          ) {
            input.reply(response, 403, { error: httpRpcError(403, 'CAPABILITY_DENIED') })
            return true
          }
          if (params.service === 'skypilot.config.save' && 'input' in params) {
            const save = prepareCompanionSave(
              input,
              body.integrity as string,
              params.operationId as string,
              body.input as CompanionSave,
            )
            if (!save) {
              input.reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
              return true
            }
            // The managed service atomically claims only the credentials it commits.
            // A refusal, replay or lost response must not leave an unclaimed key behind.
            try {
              const result = await input.client.call('_agnes/v1/extension.callScoped', {
                ...params,
                input: save.input,
              })
              input.reply(response, 200, result)
            } finally {
              save.discard()
            }
            return true
          }
          if (params.service === 'skypilot.launch' && 'input' in params) {
            const proof = await input.client.call<{ output: { digest: string } }>(
              '_agnes/v1/extension.callScoped',
              { extension: params.extension, service: 'skypilot.companion.attest', input: {} },
            )
            await (input.attest ?? attestDesktopLaunch)(proof.output.digest)
          }
        }
        const method =
          'input' in params ? '_agnes/v1/extension.callScoped' : '_agnes/v1/extension.readOperation'
        input.reply(response, 200, await input.client.call(method, params))
      } catch (error) {
        const code = (error as { data?: { code?: string } })?.data?.code
        if (companion && code === 'CAPABILITY_DENIED')
          input.reply(response, 403, { error: httpRpcError(403, 'CAPABILITY_DENIED') })
        else if (companion && (code === 'ID_CONFLICT' || code === 'INVALID_PARAMS'))
          input.reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
        else input.reply(response, 503, { error: httpRpcError(503, 'UNAVAILABLE') })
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
