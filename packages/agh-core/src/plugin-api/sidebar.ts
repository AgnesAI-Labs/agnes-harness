/**
 * capability: tool:sidebar
 *
 * 能力名: tool:sidebar
 * 做什么: 为 AGH 插件上下文提供 Web 侧栏插槽注册表。插件可以按插槽名（例如
 *   `sidebar.footer.action`）注册 React 组件，并声明顺序、注入依赖和启用条件；
 *   宿主侧栏渲染时按插槽名读取已启用组件，插件卸载时可释放注册项。
 * 源码调用形态:
 *   ctx.sidebar.register(
 *     { name: 'sidebar.footer.action', id: 'cost-meter', order: 0, inject: () => ({ hooks: ctx.hooks.cost }) },
 *     SidebarFooter,
 *   )
 *   ctx.sidebar.inject('sidebar.footer.action', () =>
 *     ctx.sidebar.register({ name: 'sidebar.footer.action', id: 'cost-meter-peak-alert', order: 1 }, PeakAlert),
 *   )
 * 为什么现有插件面替代不了:
 *   ctx.tools.register 只向模型注册可调用工具，不暴露任何 UI 插槽注册表；AGH
 *   社区包的 apply(ctx) 没有 sidebar 命名空间。插件无法在宿主侧栏挂载卡片，只能
 *   直接操作 DOM（违反插槽契约、拿不到宿主生命周期）或在社区包内重建侧栏（拿不到
 *   宿主布局与主题）。因此需要独立的 tool:sidebar 能力面。
 */

import type { ComponentType } from 'react'
import type { PluginContext } from '../plugin.js'

export interface SidebarSlotRegistration {
  /** 插槽名，例如 sidebar.footer.action。 */
  name: string
  /** 同一插槽内稳定的注册 id，用于更新与卸载。 */
  id: string
  /** 升序排序，默认 0。 */
  order?: number
  /** 渲染前求值；返回 false 时不渲染但仍保留注册。 */
  enabled?: () => boolean
  /** 延迟求值注入对象，避免插件装配阶段读取尚未就绪的宿主服务。 */
  inject?: () => unknown
}

export interface SidebarSlotHandle {
  readonly name: string
  readonly id: string
  dispose(): void
}

export interface SidebarSlotEntry extends SidebarSlotRegistration {
  component: ComponentType<any>
  seq: number
}

/**
 * 侧栏插槽注册表。一个宿主实例一份，由 installSidebarCapability 挂到 ctx.sidebar。
 */
export class SidebarRegistry {
  private readonly entries = new Map<string, SidebarSlotEntry[]>()
  private seq = 0

  register(
    options: SidebarSlotRegistration,
    component: ComponentType<any>,
  ): SidebarSlotHandle {
    if (!options.name || !options.id) {
      throw new TypeError('sidebar.register requires non-empty name and id')
    }
    const entry: SidebarSlotEntry = {
      ...options,
      component,
      seq: this.seq++,
    }
    const list = this.entries.get(options.name) ?? []
    const existing = list.findIndex((item) => item.id === entry.id)
    if (existing >= 0) list.splice(existing, 1, entry)
    else list.push(entry)
    list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.seq - b.seq)
    this.entries.set(options.name, list)
    return this.handle(options.name, options.id)
  }

  /** 注册工厂：用于把一组注册包在同一个上下文里，返回首个句柄或空句柄。 */
  inject(name: string, factory: () => SidebarSlotHandle | void): SidebarSlotHandle {
    const handle = factory()
    return handle ?? { name, id: '', dispose: () => {} }
  }

  /** 读取某插槽当前应渲染的条目，已按 order/seq 排序并过滤 enabled=false。 */
  list(name: string): SidebarSlotEntry[] {
    return (this.entries.get(name) ?? []).filter(
      (entry) => entry.enabled?.() !== false,
    )
  }

  has(name: string, id?: string): boolean {
    const list = this.entries.get(name)
    if (!list) return false
    return id === undefined ? list.length > 0 : list.some((entry) => entry.id === id)
  }

  remove(name: string, id: string): void {
    const list = this.entries.get(name)
    if (!list) return
    const next = list.filter((entry) => entry.id !== id)
    if (next.length) this.entries.set(name, next)
    else this.entries.delete(name)
  }

  private handle(name: string, id: string): SidebarSlotHandle {
    return {
      name,
      id,
      dispose: () => this.remove(name, id),
    }
  }
}

/** 把侧栏能力挂到插件上下文；宿主在创建插件上下文时调用一次。 */
export function installSidebarCapability(ctx: PluginContext): SidebarRegistry {
  const registry = new SidebarRegistry()
  Object.defineProperty(ctx, 'sidebar', {
    configurable: true,
    enumerable: true,
    value: registry,
  })
  return registry
}

declare module '../plugin.js' {
  interface PluginContext {
    /** capability: tool:sidebar 暴露给插件的侧栏插槽注册表。 */
    sidebar: SidebarRegistry
  }
}
