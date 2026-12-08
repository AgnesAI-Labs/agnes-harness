/**
 * Capability: ctx.webServer
 * 能力名：ctx.webServer。
 * 它做什么：为宿主和插件提供按 pathname 注册 exact/prefix HTTP 路由的 Web 服务器服务，支持 native handler、Web Response resource、重复注册容错、忽略 query 匹配、resource 仅 GET/HEAD，并能附加到现有 node:http Server 上。
 * 源码里的调用形态：
 *   const dispose = ctx.webServer.register({
 *     kind: 'exact',
 *     path: '/dsh-script-runner/scripts',
 *     auth: 'required',
 *     handler(req, res) { ... },
 *   })
 *   ctx.webServer.register({ kind: 'exact', path: '/...', resource: () => new Response('ok') })
 * 为什么现有插件面替代不了：插件只能通过 client slots 渲染页面，不能从浏览器侧挂载同源宿主 HTTP 路由；ctx.subprocess 只能起子进程，不能注册 /run、/stream、/scripts 这些需要宿主认证、生命周期回收和现有 HTTP 监听器复用的接口。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Service, type Context } from 'cordis'
import { WebServerRegistry } from './registry'
import { dispatchNodeRequest } from './node-adapter'
import type {
  WebAuthVerifier,
  WebRegisteredRoute,
  WebRouteOptions,
  WebServerServiceOptions,
} from './types'

declare module 'cordis' {
  interface Context {
    webServer: WebServerService
  }
}

type RequestListener = (req: IncomingMessage, res: ServerResponse) => void

export class WebServerService extends Service {
  static inject = []

  private readonly registry = new WebServerRegistry()
  private readonly attachments = new Map<Server, { original: RequestListener[]; dispose: () => void }>()
  private authVerifier: WebAuthVerifier
  private readonly cacheControl: string
  private ownedServer?: Server

  constructor(ctx: Context, options: WebServerServiceOptions = {}) {
    super(ctx, 'webServer')
    this.authVerifier = options.authVerifier ?? (() => true)
    this.cacheControl = options.cacheControl ?? 'no-store'
    if (options.server) this.attach(options.server)
    if (options.port !== undefined) {
      const server = createServer()
      this.attach(server)
      this.ownedServer = server
      server.listen(options.port, options.host ?? '127.0.0.1')
    }
    ctx.on('dispose', () => {
      void this.close()
    })
  }

  register(options: WebRouteOptions): () => void {
    return this.registry.register(options)
  }

  match(pathname: string): WebRegisteredRoute | undefined {
    return this.registry.match(pathname)
  }

  setAuthVerifier(verifier: WebAuthVerifier): void {
    this.authVerifier = verifier
  }

  createServer(): Server {
    const server = createServer()
    this.attach(server)
    return server
  }

  attach(server: Server): () => void {
    const existing = this.attachments.get(server)
    if (existing) return existing.dispose
    const original = server.listeners('request') as RequestListener[]
    server.removeAllListeners('request')
    const listener: RequestListener = (req, res) => {
      let pathname = '/'
      try {
        pathname = new URL(req.url ?? '/', 'http://agh.local').pathname
      } catch {
        pathname = '/'
      }
      if (this.registry.match(pathname)) {
        void dispatchNodeRequest(this.registry, req, res, this.authVerifier, this.cacheControl)
        return
      }
      if (original.length === 0) {
        if (!res.headersSent) {
          res.statusCode = 404
          res.setHeader('content-type', 'text/plain; charset=utf-8')
          res.setHeader('cache-control', this.cacheControl)
        }
        res.end('Not Found')
        return
      }
      for (const handler of original) handler(req, res)
    }
    server.on('request', listener)
    const dispose = () => {
      server.off('request', listener)
      for (const handler of original) server.on('request', handler)
      this.attachments.delete(server)
    }
    this.attachments.set(server, { original, dispose })
    return dispose
  }

  async close(): Promise<void> {
    this.registry.clear()
    for (const { dispose } of [...this.attachments.values()]) dispose()
    this.attachments.clear()
    if (this.ownedServer) {
      const server = this.ownedServer
      this.ownedServer = undefined
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
