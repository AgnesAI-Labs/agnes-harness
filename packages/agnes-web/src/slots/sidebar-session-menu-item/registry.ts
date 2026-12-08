/**
 * capability: web_slot:sidebar.session.menu.item
 *
 * 能力名：web_slot:sidebar.session.menu.item（会话菜单项收集器）
 * 它做什么：收集所有插件注册的会话菜单项，按会话求值可见性/按下状态/文案，排序后交给菜单渲染，
 *   单个贡献方异常只影响它自己那一行。
 * 源码里的调用形态：lib/client.js 里菜单项的 label 与 onSelect 都是插件内联闭包，没有收集器；
 *   宿主不声明槽位时整行消失，插件内部也无从知道「有没有成功挂上」。
 * 为什么现有插件面替代不了：没有收集器就没有稳定的顺序、去重与异常隔离，两个插件各自往同一个容器 push
 *   菜单行会互相覆盖，也拿不到「这一行当前是否被静音」这类共享状态。
 */

import {
  DEFAULT_SESSION_MENU_ITEM_ORDER,
  type SessionMenuContext,
  type SessionMenuEntry,
  type SessionMenuItemContribution,
} from './slot.js'

export class SessionMenuItemRegistry {
  private readonly contributions = new Map<string, SessionMenuItemContribution>()
  private readonly listeners = new Set<() => void>()

  register(contribution: SessionMenuItemContribution): () => void {
    if (this.contributions.has(contribution.id)) {
      throw new Error(`[web_slot:sidebar.session.menu.item] duplicate contribution id: ${contribution.id}`)
    }
    this.contributions.set(contribution.id, contribution)
    this.emit()
    return () => {
      this.contributions.delete(contribution.id)
      this.emit()
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 单个会话当前该显示的菜单项 */
  entries(ctx: SessionMenuContext): SessionMenuEntry[] {
    const entries: SessionMenuEntry[] = []

    for (const contribution of this.contributions.values()) {
      if (!this.isVisible(contribution, ctx)) continue

      entries.push({
        id: contribution.id,
        order: contribution.order ?? DEFAULT_SESSION_MENU_ITEM_ORDER,
        danger: contribution.danger === true,
        label: this.safeText(() => contribution.label(ctx), contribution.id),
        icon: this.safeIcon(contribution, ctx),
        checked: this.safeChecked(contribution, ctx),
        select: async () => {
          try {
            await contribution.onSelect(ctx)
          } catch {
            // 单个菜单项失败不能让菜单卡住
          }
        },
      })
    }

    return entries.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  }

  private isVisible(contribution: SessionMenuItemContribution, ctx: SessionMenuContext): boolean {
    if (!contribution.visible) return true
    try {
      return contribution.visible(ctx) !== false
    } catch {
      return false
    }
  }

  private safeText(produce: () => string, id: string): string {
    try {
      const label = produce()
      return typeof label === 'string' && label.length > 0 ? label : id
    } catch {
      return id
    }
  }

  private safeIcon(contribution: SessionMenuItemContribution, ctx: SessionMenuContext): unknown {
    if (!contribution.icon) return undefined
    try {
      return contribution.icon(ctx)
    } catch {
      return undefined
    }
  }

  private safeChecked(contribution: SessionMenuItemContribution, ctx: SessionMenuContext): boolean {
    if (!contribution.checked) return false
    try {
      return contribution.checked(ctx) === true
    } catch {
      return false
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // 订阅方异常不影响其它订阅方
      }
    }
  }
}
