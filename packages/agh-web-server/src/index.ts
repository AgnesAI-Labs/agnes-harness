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
import type { Context } from 'cordis'
import { WebServerService } from './service'
import type { WebServerServiceOptions } from './types'

export { WebServerService } from './service'
export { WebServerRegistry } from './registry'
export { dispatchNodeRequest } from './node-adapter'
export type {
  WebAuthVerifier,
  WebRegisteredRoute,
  WebRouteAuth,
  WebRouteContext,
  WebRouteHandler,
  WebRouteKind,
  WebRouteOptions,
  WebRouteResource,
  WebServerServiceOptions,
} from './types'

export const name = 'agh-web-server'
export const inject = []

export function apply(ctx: Context, options: WebServerServiceOptions = {}): void {
  ctx.plugin(WebServerService, options)
}

export default apply
