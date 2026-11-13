import type { IncomingMessage, ServerResponse } from 'node:http'
import { httpRpcError, normalizeRpcError, type RpcError, validateMethod } from '@agnes/protocol'
import { DaemonUnavailableError, daemonUnavailableBody } from './daemon-link.js'

const operations = [
  'get',
  'configure',
  'activate',
  'revoke',
  'enrollContinuation',
  'enrollPolicy',
  'usagePage',
  'status',
  'rebuild',
  'discard',
] as const
export type ObserverAdminOperation = (typeof operations)[number]
export type ObserverAdminInvoker = (operation: ObserverAdminOperation, input: unknown) => Promise<unknown>
/** Exact-origin allowlist; all owner, session, revision and receiver decisions stay in the backend. */
export function observerAdmin(origin: string, invoke: ObserverAdminInvoker) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', origin)
    if (url.pathname !== '/api/observer') return false
    const reply = (status: number, body: unknown) => {
      response.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      response.end(JSON.stringify(body))
    }
    if (
      request.method !== 'POST' ||
      url.origin !== origin ||
      url.search ||
      request.headers.host !== new URL(origin).host ||
      request.headers.origin !== origin ||
      (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')
    ) {
      request.resume()
      reply(403, { error: httpRpcError(403, 'E_ADMIN_ORIGIN') })
      return true
    }
    try {
      if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw Error('request')
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += bytes.length
        if (size > 65536) throw Error('request')
        chunks.push(bytes)
      }
      const value: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
      )
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.keys(value).sort().join() !== 'operation,params'
      )
        throw Error('request')
      const input = value as { operation: ObserverAdminOperation; params: unknown }
      if (
        !operations.includes(input.operation) ||
        !validateMethod(`_agnes/v1/admin.observer.${input.operation}`, 'params', input.params).ok
      )
        throw Error('request')
      reply(200, await invoke(input.operation, input.params))
    } catch (error) {
      if (error instanceof DaemonUnavailableError) {
        reply(503, daemonUnavailableBody())
        return true
      }
      const rpc = (error as { rpc?: RpcError })?.rpc
      reply(rpc?.code === -32006 ? 403 : 400, {
        error: rpc ? normalizeRpcError(rpc) : httpRpcError(400, 'E_ADMIN_REQUEST'),
      })
    }
    return true
  }
}
