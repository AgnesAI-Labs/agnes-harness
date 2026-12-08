/**
 * capability: tool:conversation-ui
 *
 * 能力名：tool:conversation-ui
 * 做什么：把会话界面原语（消息块、面板、模态层、悬浮层、动作回执）注册成 AGH 工具，
 *        让插件在对话里渲染结构化界面，而不是只能输出纯文本。
 * 源码调用形态：cordis 插件在 apply(ctx) 中用 ctx.tools.register 注册名称为 conversation_ui 的工具；
 *        模型直接调用，或插件通过 ctx.tools.call('conversation_ui', 参数) 主动触发。
 * 为什么现有插件面替代不了：ctx.tools.register 只承载通用函数工具，返回值只能变成文本或 JSON，
 *        没有任何通道驱动宿主渲染面板、模态层或悬浮层，dsh 侧的 ui-host-primitives、
 *        ui-orbit-popover 与 client.js 的界面原语在 AGH 上无处落地。
 */

export const inject = ['tools']

const KINDS = ['message-block', 'panel', 'modal', 'tooltip', 'orbit-popover', 'action-receipt']
const STYLES = ['primary', 'secondary', 'danger', 'link']

let seq = 0
const nextId = () => `cui_${Date.now().toString(36)}_${(++seq).toString(36)}`

export function apply(ctx) {
  const emit = (channel, payload) => {
    if (typeof ctx.emit !== 'function') {
      throw new Error('conversation-ui: host did not provide an event bus (ctx.emit)')
    }
    ctx.emit(channel, payload)
  }

  ctx.tools.register({
    name: 'conversation_ui',
    description: 'Render a structured conversation surface in the active session: message block, panel, modal, tooltip, orbit popover or action receipt.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'payload'],
      properties: {
        kind: { type: 'string', enum: KINDS },
        sessionId: { type: 'string' },
        payload: { type: 'object' },
        actions: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'label'],
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              style: { type: 'string', enum: STYLES }
            }
          }
        }
      }
    },
    async execute(args, execCtx) {
      const kind = args?.kind
      if (!KINDS.includes(kind)) throw new Error(`conversation_ui: unknown kind "${kind}"`)
      const payload = args?.payload
      if (payload == null || typeof payload !== 'object') throw new Error('conversation_ui: payload must be an object')
      const actions = args?.actions ?? []
      if (!Array.isArray(actions)) throw new Error('conversation_ui: actions must be an array')
      for (const action of actions) {
        if (!action || typeof action.id !== 'string' || typeof action.label !== 'string') {
          throw new Error('conversation_ui: each action needs string id and label')
        }
        if (action.style != null && !STYLES.includes(action.style)) {
          throw new Error(`conversation_ui: unknown action style "${action.style}"`)
        }
      }
      const id = nextId()
      const sessionId = args?.sessionId ?? execCtx?.sessionId
      emit('conversation-ui:render', { id, kind, sessionId, payload, actions })
      return { ok: true, id, kind, sessionId, message: `Rendered ${kind} (${id})` }
    }
  })
}
