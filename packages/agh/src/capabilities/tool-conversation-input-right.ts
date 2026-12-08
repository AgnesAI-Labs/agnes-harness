/**
 * capability: tool:conversation.input.right
 *
 * 能力名：tool:conversation.input.right
 * 它做什么：允许 AGH 插件在会话输入框右侧注册一个带会话上下文的 UI 插槽条目，
 *           插件据此拿到每会话的 sessionId 与 ctx，挂载推理等级滑条等客户端交互。
 * 源码里的调用形态：
 *   ctx.tools.register('conversation.input.right', {
 *     id: 'codex-effort-slider',
 *     order: 40,
 *     apply(ctx) { ... }
 *   })
 * 为什么现有插件面替代不了：现有 ctx.tools 只覆盖服务端工具注册，没有
 *   conversation.input.right 这个 UI 插槽能力面；cordis.patch 属于源侧组合包，
 *   迁出后不能作为 AGH 社区包产物，且会把 UI 插槽塞进补丁导致 verify 阶段缺能力面。
 */

export const TOOL_NAME = 'conversation.input.right'
export const CAPABILITY = 'tool:conversation.input.right'

export interface ConversationInputRightContext {
  sessionId: string
  tools: {
    register(name: string, registration: unknown): void
  }
  [key: string]: unknown
}

export interface ConversationInputRightRegistration {
  id: string
  order?: number
  apply(ctx: ConversationInputRightContext): void | Promise<void>
}

export interface ToolsSurface {
  register(name: string, registration: unknown): void
}

/**
 * 注册 conversation.input.right 插槽条目。
 * AGH 运行时在初始化时调用一次以声明能力面；插件侧可继续通过
 * ctx.tools.register(TOOL_NAME, registration) 追加每会话条目。
 */
export function registerConversationInputRight(
  ctx: { tools: ToolsSurface },
  registration: ConversationInputRightRegistration,
): void {
  ctx.tools.register(TOOL_NAME, registration)
}
