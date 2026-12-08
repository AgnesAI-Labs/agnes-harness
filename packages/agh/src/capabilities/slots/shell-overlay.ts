/**
 * capability: tool:shell.overlay
 *
 * 能力名: shell.overlay
 * 它做什么: 在应用外壳暴露全局覆盖层槽位，插件可挂载浮动 HUD、气泡、portal 容器与全局提示。
 * 源码里的调用形态: ctx.slots.inject('shell.overlay', () => overlayContribution)，返回 disposer 用于卸载；覆盖层贡献自行管理 portal 挂载点。
 * 为什么现有插件面替代不了: 现有 ctx.tools.register 只能在对话内返回文本或工具结果，无法把 draggable HUD 渲染到 shell 层；没有 host 侧 overlay slot 时插件不能创建跨页面浮层。
 *
 * 中文 summary: 解决 AGH 插件无法挂载浮动 HUD 与全局覆盖层的问题，增加 shell.overlay 槽位注册、portal 目标与卸载能力。
 */

export type Disposer = () => void

export interface OverlayContribution {
  readonly name: string
  readonly order?: number
  readonly mount: (host: HTMLElement) => Disposer | void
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

export const SHELL_OVERLAY_CAPABILITY = 'tool:shell.overlay' as const
export const SHELL_OVERLAY_SLOTS = [
  'shell.overlay',
  'shell.overlay.portal',
] as const
export type ShellOverlaySlot = (typeof SHELL_OVERLAY_SLOTS)[number]

export function installShellOverlay(ctx: Record<string, unknown>): Disposer {
  const registry = getRegistry(ctx)
  for (const slot of SHELL_OVERLAY_SLOTS) registry.declare(slot)
  return () => {
    // 覆盖层注册随 ctx 存活；每个 HUD 通过自身 disposer 释放。
  }
}

export function registerShellOverlay(
  ctx: Record<string, unknown>,
  contribution: OverlayContribution,
  slot: ShellOverlaySlot = 'shell.overlay',
): Disposer {
  return getRegistry(ctx).register(slot, contribution)
}
