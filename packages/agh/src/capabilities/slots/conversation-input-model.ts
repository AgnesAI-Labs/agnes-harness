/**
 * capability: tool:conversation.input.model
 *
 * 能力名: conversation.input.model
 * 它做什么: 在会话输入区的模型选择器旁暴露槽位，插件可挂载额度指示、速度开关、模型徽标与 composer 按钮。
 * 源码里的调用形态: ctx.slots.inject('conversation.input.model', () => contribution)，返回 disposer 用于卸载；actions 子槽位挂按钮与菜单。
 * 为什么现有插件面替代不了: 现有工具面只能由模型在对话中调用，无法把 quota indicator 或 fast mode 按钮嵌进 composer；没有 host 侧 input model slot 时插件无法影响输入区 UI。
 *
 * 中文 summary: 解决 AGH 插件无法在模型选择器旁挂载额度指示与 composer 控件的问题，增加 conversation.input.model 槽位注册、注入与卸载能力。
 */

export type Disposer = () => void

export interface InputModelContribution {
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

export const CONVERSATION_INPUT_MODEL_CAPABILITY = 'tool:conversation.input.model' as const
export const CONVERSATION_INPUT_MODEL_SLOTS = [
  'conversation.input.model',
  'conversation.input.model.actions',
  'conversation.input.model.utilities',
] as const
export type ConversationInputModelSlot = (typeof CONVERSATION_INPUT_MODEL_SLOTS)[number]

export function installConversationInputModel(ctx: Record<string, unknown>): Disposer {
  const registry = getRegistry(ctx)
  for (const slot of CONVERSATION_INPUT_MODEL_SLOTS) registry.declare(slot)
  return () => {
    // composer 贡献由插件自身 disposer 释放；这里只声明槽位族。
  }
}

export function registerConversationInputModel(
  ctx: Record<string, unknown>,
  contribution: InputModelContribution,
  slot: ConversationInputModelSlot = 'conversation.input.model',
): Disposer {
  return getRegistry(ctx).register(slot, contribution)
}
