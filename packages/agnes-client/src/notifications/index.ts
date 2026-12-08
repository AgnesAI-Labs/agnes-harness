/**
 * capability: client_api:notifications
 *
 * 能力名：client_api:notifications（客户端 API 注册入口）
 * 它做什么：把通知服务挂到 ctx.client.notifications 上，并在页面重新可见时按策略撤回离开期间的通知。
 * 源码里的调用形态：lib/client.js 没有可注册的宿主面，只能自己在 document 上加 visibilitychange /
 *   focus 监听，自己维护「离开时到达的通知」数组并在回来时逐条 close()；插件卸载时也无人回收。
 * 为什么现有插件面替代不了：插件面不提供客户端 API 注册点，两个插件各装一份监听会重复撤回、重复计数；
 *   注册点缺失时插件只能靠 window 全局约定（源码里的 window.__dshNotifyMe）互相踩。
 */

import { NotificationsService, type NotificationsServiceOptions } from './service.js'
import type { NotificationsClientApi } from './types.js'

export * from './types.js'
export { NotificationsService } from './service.js'
export type { NotificationsHostBridge, NotificationsServiceOptions } from './service.js'

export const CLIENT_API_NAME = 'notifications' as const

export interface ClientApiHostContext {
  clientApi: { provide(name: string, factory: (ctx: unknown) => unknown): void }
  dispose(fn: () => void): void
}

type DocumentLike = {
  visibilityState?: string
  addEventListener?: (type: string, listener: () => void) => void
  removeEventListener?: (type: string, listener: () => void) => void
}

/** 供社区包 apply(ctx) 调用：ctx.clientApi 提供 notifications，返回同一实例 */
export function apply(ctx: ClientApiHostContext, options: NotificationsServiceOptions = {}): NotificationsClientApi {
  const service = new NotificationsService(options)
  ctx.clientApi.provide(CLIENT_API_NAME, () => service)

  const doc = (globalThis as { document?: DocumentLike }).document
  const onVisibilityChange = (): void => {
    if (doc?.visibilityState === 'visible') void service.drain()
  }
  doc?.addEventListener?.('visibilitychange', onVisibilityChange)

  ctx.dispose(() => {
    doc?.removeEventListener?.('visibilitychange', onVisibilityChange)
    void service.withdrawAll()
  })

  return service
}
