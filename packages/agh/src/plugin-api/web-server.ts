/**
 * capability: sdk_export:webServer
 *
 * 能力名：webServer
 * 它做什么：为已安装的浏览器 UI 插件提供受信的 HTTP 前缀路由注册面。插件按 kind: 'prefix' 注册后，
 *   AGH 负责可信宿主鉴权、请求体大小限制、JSON 解析和 JSON RPC 响应；handler 收到 req、res、peer 和可选 body。
 * 源码里的调用形态：
 *   webCtx.webServer.register({ kind: 'prefix', path: channel, auth: 'required', handler: async (req, res, peer) => { ... } })
 * 为什么现有插件面替代不了：AGH 插件上下文没有面向已安装浏览器 UI bundle 的同源 HTTP 路由注册面，
 *   插件无法为模板选择器和生成进度提供接口。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Buffer } from 'node:buffer'

export type WebRouteAuth = 'required' | 'none'

export interface WebRoutePeer {
  principal: { kind: 'owner' | 'user' | 'anonymous'; id?: string }
}

export type WebRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  peer: WebRoutePeer,
  body?: unknown
) => Promise<void> | void

export interface WebRouteRegistration {
  kind: 'prefix'
  path: string
  auth: WebRouteAuth
  maxBodyBytes?: number
  handler: WebRouteHandler
}

export interface WebServerHost {
  mountPrefix(
    path: string,
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
  ): () => void
  authorize(req: IncomingMessage): Promise<WebRoutePeer | undefined> | WebRoutePeer | undefined
}

export interface WebServer {
  register(registration: WebRouteRegistration): () => void
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024
const BACKSLASH = String.fromCharCode(92)

class PayloadTooLargeError extends Error {}
class InvalidJsonError extends Error {}

function validPrefix(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') &&
    !value.includes(BACKSLASH) && !value.includes('?') && !value.includes('#') && !value.includes('..')
}

export async function readBoundedBody(req: IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBodyBytes) throw new PayloadTooLargeError()
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk)
    total += bytes.byteLength
    if (total > maxBodyBytes) throw new PayloadTooLargeError()
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}

export function respondJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(value))
}

export function respondRpc(res: ServerResponse, result: unknown, rpcId?: unknown): void {
  respondJson(res, 200, { type: 'server-response', rpcId, result })
}

async function parseBody(req: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  const bytes = await readBoundedBody(req, maxBodyBytes)
  if (bytes.byteLength === 0) return undefined
  const type = String(req.headers['content-type'] ?? '')
  if (type !== '' && !/^application\/json\b/i.test(type)) return bytes
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new InvalidJsonError()
  }
}

export function createWebServer(host: WebServerHost): WebServer {
  return {
    register(registration) {
      if (!registration || registration.kind !== 'prefix') throw new Error('webServer.register only supports kind prefix')
      if (!validPrefix(registration.path)) throw new Error('webServer.register path must be a safe absolute URL prefix')
      if (registration.auth !== 'required' && registration.auth !== 'none') throw new Error('webServer.register auth must be required or none')
      if (typeof registration.handler !== 'function') throw new Error('webServer.register handler must be a function')
      const maxBodyBytes = registration.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
      if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) throw new Error('maxBodyBytes must be a positive integer')
      return host.mountPrefix(registration.path, async (req, res) => {
        const method = (req.method ?? 'GET').toUpperCase()
        if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
          res.setHeader('Allow', 'GET, HEAD, POST')
          res.writeHead(405)
          res.end()
          return
        }
        let peer: WebRoutePeer | undefined
        try {
          peer = await host.authorize(req)
        } catch {
          res.writeHead(401)
          res.end()
          return
        }
        if (registration.auth === 'required') {
          if (peer === undefined || peer.principal.kind !== 'owner') {
            res.writeHead(403)
            res.end('forbidden')
            return
          }
        } else if (peer === undefined) {
          peer = { principal: { kind: 'anonymous' } }
        }
        let body: unknown
        if (method === 'POST') {
          try {
            body = await parseBody(req, maxBodyBytes)
          } catch (error) {
            if (error instanceof PayloadTooLargeError) {
              res.writeHead(413)
              res.end('payload too large')
            } else {
              res.writeHead(400)
              res.end('body is not JSON')
            }
            return
          }
        }
        try {
          await registration.handler(req, res, peer, body)
        } catch (error) {
          if (!res.writableEnded) {
            res.writeHead(500)
            res.end(error instanceof Error ? error.message : 'internal error')
          }
          return
        }
        if (!res.writableEnded) {
          res.writeHead(204)
          res.end()
        }
      })
    }
  }
}
