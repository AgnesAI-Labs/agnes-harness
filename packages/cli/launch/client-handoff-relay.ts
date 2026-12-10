import type { IncomingMessage, ServerResponse } from 'node:http'
import { httpRpcError, validateAgainst } from '@agnes/protocol'
import { ClientModuleHandoffParams, type ClientModuleHandoffResult } from '@agnes/protocol/gen/package-admin'

export function clientHandoffRelay(input: {
  call(params: ClientModuleHandoffParams): Promise<ClientModuleHandoffResult>
  origin: string
  profile: string
  body(request: IncomingMessage): Promise<Record<string, unknown> | undefined>
  reply(response: ServerResponse, status: number, value: unknown): void
}) {
  const host = new URL(input.origin).host
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', input.origin)
    if (url.pathname !== '/api/client-modules/handoffs') return false
    if (
      request.method !== 'POST' ||
      url.search ||
      request.headers.host !== host ||
      request.headers.origin !== input.origin
    ) {
      request.resume()
      input.reply(response, 403, { error: httpRpcError(403, 'CAPABILITY_DENIED') })
      return true
    }
    const body = await input.body(request)
    const params =
      body && !Object.hasOwn(body, 'profile')
        ? validateAgainst<ClientModuleHandoffParams>(ClientModuleHandoffParams, {
            ...body,
            profile: input.profile,
          })
        : undefined
    if (!params?.ok || (params.value.taskRef === undefined && params.value.locale !== undefined)) {
      input.reply(response, 400, { error: httpRpcError(400, 'INVALID_REQUEST') })
      return true
    }
    try {
      input.reply(response, 200, await input.call(params.value))
    } catch (error) {
      const data = error && typeof error === 'object' && 'data' in error ? error.data : undefined
      const code = data && typeof data === 'object' && 'code' in data ? data.code : undefined
      if (code === 'CAPABILITY_DENIED') input.reply(response, 200, { state: 'refused', code })
      else if (code === 'HANDOFF_AUTHORITY_UNAVAILABLE')
        input.reply(response, 200, { state: 'unknown', code })
      else input.reply(response, 200, { state: 'unknown', code: 'OUTCOME_UNKNOWN' })
    }
    return true
  }
}
