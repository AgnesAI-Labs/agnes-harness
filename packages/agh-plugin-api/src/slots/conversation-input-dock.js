/**
 * Capability: tool:conversation.input.dock
 *
 * 能力名：tool:conversation.input.dock
 * 做什么：允许插件在输入框卡片正上方注册一个全宽 dock 行，并在会话空闲、输入框为空时渲染；
 *         该行接收 sessionId、inputActions、useInput、useSessionStatus、runtime 与 t，
 *         可参与候选插入、键盘处理和请求取消。
 * 源码里的调用形态：
 *   window.__ModuleLoader__.load({
 *     id: '@vfvrpq/dsh-baton',
 *     factory(require) {
 *       return {
 *         slots: {
 *           'conversation.input.dock': {
 *             id: 'baton',
 *             order: 15,
 *             component: CandidateRow,
 *           },
 *         },
 *       }
 *     },
 *   })
 * 为什么现有插件面替代不了：现有 composer toolbar/status 槽位位于输入卡片内部或与发送控件绑定，
 *   无法提供“卡片上方独立全宽行”，也无法在空输入、空闲会话条件下与候选批量生命周期和
 *   键盘插入逻辑对齐；必须新增同名 slot 并向插件暴露上述上下文。
 */

export const CAPABILITY = 'tool:conversation.input.dock'
export const CONVERSATION_INPUT_DOCK_SLOT = 'conversation.input.dock'
export const CONVERSATION_INPUT_DOCK_DEFAULT_ORDER = 15

export const conversationInputDockCapability = Object.freeze({
  name: CAPABILITY,
  slot: CONVERSATION_INPUT_DOCK_SLOT,
  defaultOrder: CONVERSATION_INPUT_DOCK_DEFAULT_ORDER,
})

/**
 * @typedef {object} ConversationInputDockProps
 * @property {string} sessionId
 * @property {object} inputActions
 * @property {Function} useInput
 * @property {Function} useSessionStatus
 * @property {object} runtime
 * @property {Function} t
 */

/**
 * @typedef {object} ConversationInputDockEntry
 * @property {string} id
 * @property {number} [order]
 * @property {(props: ConversationInputDockProps) => unknown} component
 */

/**
 * Normalize a client contribution before it reaches the dock renderer.
 * Keeping this check beside the capability prevents malformed third-party
 * modules from taking down the composer tree.
 *
 * @param {ConversationInputDockEntry} entry
 * @returns {ConversationInputDockEntry}
 */
export function normalizeConversationInputDockEntry(entry) {
  if (entry === null || typeof entry !== 'object') {
    throw new TypeError('conversation.input.dock entry must be an object')
  }
  if (typeof entry.id !== 'string' || entry.id.trim() === '') {
    throw new TypeError('conversation.input.dock entry.id must be a non-empty string')
  }
  if (typeof entry.component !== 'function') {
    throw new TypeError('conversation.input.dock entry.component must be a React component')
  }
  const order = Number.isFinite(entry.order) ? entry.order : CONVERSATION_INPUT_DOCK_DEFAULT_ORDER
  return {
    ...entry,
    id: entry.id.trim(),
    order,
    component: entry.component,
  }
}

/**
 * Register one conversation input dock contribution.
 *
 * @param {{ registerSlot: (slot: string, entry: ConversationInputDockEntry) => void }} registry
 * @param {ConversationInputDockEntry} entry
 * @returns {ConversationInputDockEntry}
 */
export function registerConversationInputDock(registry, entry) {
  if (registry === null || typeof registry !== 'object' || typeof registry.registerSlot !== 'function') {
    throw new TypeError('conversation.input.dock requires a slot registry with registerSlot()')
  }
  const normalized = normalizeConversationInputDockEntry(entry)
  registry.registerSlot(CONVERSATION_INPUT_DOCK_SLOT, normalized)
  return normalized
}
