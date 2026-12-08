/**
 * capability: tool:conversation.view
 *
 * 能力名：tool:conversation.view（沿用评估里的缺口标识，不改写成别的能力面）。
 *
 * 它做什么：
 *   把会话视图登记表挂到插件上下文上（ctx.conversation.view），并提供幂等安装与卸载；
 *   插件 apply(ctx) 之后即可用 ctx.conversation.view.register 登记自己的浏览器视图。
 *
 * 源码里的调用形态：
 *   AGH 插件 apply(ctx) 首行调用 installConversationView(ctx)，随后
 *   ctx.conversation.view.register({ id, title, plugin, order, entry }) 登记；
 *   卸载或热重载时 uninstallConversationView(ctx) 收回槽位。
 *
 * 为什么现有插件面替代不了：
 *   ctx.tools.register 的条目会进模型工具清单并被工具执行器消费，无法承载槽位 id、
 *   渲染入口与视图排序；cordis.patch 属于宿主补丁面，按平台画像是缺口本身。
 */

import { ConversationViewRegistry } from './conversation-view.js'

/** 安装会话视图贡献点所需的最小上下文形状（cordis 插件上下文的结构子集）。 */
export interface ConversationViewContext {
  conversation?: {
    view?: ConversationViewRegistry
  }
}

/** 幂等安装：已有登记表则原样返回，避免重复安装丢失已登记视图。 */
export function installConversationView(ctx: ConversationViewContext): ConversationViewRegistry {
  const existing = ctx.conversation?.view
  if (existing) return existing
  const registry = new ConversationViewRegistry()
  if (ctx.conversation) {
    ctx.conversation.view = registry
  } else {
    ctx.conversation = { view: registry }
  }
  return registry
}

/** 卸载：只收回槽位本身，是否逐条回收已登记视图由调用方的卸载流程决定。 */
export function uninstallConversationView(ctx: ConversationViewContext): boolean {
  if (!ctx.conversation?.view) return false
  ctx.conversation.view = undefined
  return true
}
