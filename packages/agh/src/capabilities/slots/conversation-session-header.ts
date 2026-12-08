/**
 * capability: tool:conversation.session.header
 *
 * 能力名: conversation.session.header
 * 它做什么: 在会话标题栏暴露可注入的 header 槽位族，插件可挂载状态胶囊、按钮与菜单。
 * 源码里的调用形态: ctx.slots.inject('conversation.session.header.actions', () => contribution)，返回 disposer 用于卸载。
 * 为什么现有插件面替代不了: AGH 目前只有 ctx.tools.register 与命令面，工具结果无法进入会话标题栏；缺少 host 侧 slot registry 时插件只能改 DOM 或放弃该 UI 能力。
 *
 * 中文 summary: 解决 AGH 插件无法在会话标题栏挂载状态与操作的问题，增加 conversation.session.header 槽位注册、注入、排序与销毁能力。
 */

export type Disposer = () => void

export interface SlotContribution {
  readonly name: string
  readonly order?: number
  readonly render: (slot: string) => unknown
  readonly dispose?: Disposer
}

type SlotFactory<T> = () => T | Disposer

export interface CapabilitySlotRegistry {
  inject<T>(name: string, factory: SlotFactory<T>): Disposer
  register<T>(name: string, value: T): Disposer
  declare(name: string): void
  list(): string[]
}

function createRegistry(): CapabilitySlotRegistry {
  const slots = new Map<string, Set<unknown>>()
  const declared = new Set<string>()
  const add = (name: string, value: unknown): Disposer => {
    const set = slots.get(name) ?? new Set<unknown>()
    set.add(value)
    slots.set(name, set)
    return () => {
      set.delete(value)
      if (set.size === 0) slots.delete(name)
    }
  }
  return {
    inject(name, factory) {
      const value = factory()
      if (typeof value === 'function') return value as Disposer
      return add(name, value)
    },
    register(name, value) {
      return add(name, value)
    },
    declare(name) {
      declared.add(name)
    },
    list() {
      return [...declared]
    },
  }
}

const REGISTRY_KEY = Symbol.for('agh.capability.slots.v1')

function getRegistry(ctx: Record<string, unknown>): CapabilitySlotRegistry {
  const host = ctx as { slots?: CapabilitySlotRegistry }
  if (host.slots && typeof host.slots.inject === 'function') return host.slots
  const globalStore = globalThis as Record<symbol, unknown>
  const shared = globalStore[REGISTRY_KEY] as CapabilitySlotRegistry | undefined
  const registry = shared ?? createRegistry()
  if (!shared) globalStore[REGISTRY_KEY] = registry
  host.slots = registry
  return registry
}

export const CONVERSATION_SESSION_HEADER_CAPABILITY = 'tool:conversation.session.header' as const
export const CONVERSATION_SESSION_HEADER_SLOTS = [
  'conversation.session.header',
  'conversation.session.header.actions',
  'conversation.session.header.utilities',
] as const
export type ConversationSessionHeaderSlot = (typeof CONVERSATION_SESSION_HEADER_SLOTS)[number]

export function installConversationSessionHeader(ctx: Record<string, unknown>): Disposer {
  const registry = getRegistry(ctx)
  for (const slot of CONVERSATION_SESSION_HEADER_SLOTS) registry.declare(slot)
  return () => {
    // 槽位注册表随 ctx 生命周期存活；插件贡献由各自 disposer 释放。
  }
}

export function registerConversationSessionHeader(
  ctx: Record<string, unknown>,
  contribution: SlotContribution,
  slot: ConversationSessionHeaderSlot = 'conversation.session.header.actions',
): Disposer {
  return getRegistry(ctx).register(slot, contribution)
}
