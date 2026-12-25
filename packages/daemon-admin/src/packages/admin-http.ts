import type { IncomingMessage, ServerResponse } from 'node:http'
import { httpRpcError, normalizeRpcError, type RpcError } from '@agnes/protocol'
import { backendCause } from './admin-failure.js'

export async function readBody(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
    throw new Error('request')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > 1_048_576) throw new Error('request')
    chunks.push(bytes)
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw new Error('request')
  }
}

export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function reply(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}
export const error = (
  response: ServerResponse,
  status: number,
  code: string,
  _message: string,
  diagnosticCause?: string,
): void => reply(response, status, { error: httpRpcError(status, code, diagnosticCause) })

/** The rpc-bearing catch blocks share this status mapping; only a 502 is an admin failure. */
export function replyRpc(response: ServerResponse, rpc: RpcError, failure: unknown): void {
  const status = rpc.code === -32006 ? 403 : rpc.code === -32011 ? 409 : 502
  reply(response, status, {
    error: normalizeRpcError(rpc, status === 502 ? backendCause(failure) : undefined),
  })
}
