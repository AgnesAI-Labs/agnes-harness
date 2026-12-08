/**
 * capability: web_slot:sidebar.session.row.leading
 *
 * 能力名：web_slot:sidebar.session.row.leading（leading 区组合器）
 * 它做什么：把同一会话的所有 leading 贡献方按 order 组合成一排，贡献方画崩或返回空值只跳过它自己，
 *   状态点与插件标记可以同时在场。
 * 源码里的调用形态：lib/client.js 的静音标记是一个整体组件，宿主有运行状态时它整块不渲染；没有组合器，
 *   插件也没法知道「这一格是否已被别人占用」。
 * 为什么现有插件面替代不了：单占位语义下谁后注册谁覆盖，插件之间无法共存；没有组合器就没有顺序、
 *   去重、空值跳过与异常隔离，一个渲染失败会让整行 leading 区变空。
 */

import {
  DEFAULT_SESSION_ROW_LEADING_ORDER,
  type SessionRowLeadingContext,
  type SessionRowLeadingContribution,
  type SessionRowLeadingPart,
} from './slot.js'

export class SessionRowLeadingRegistry {
  private readonly contributions = new Map<string, SessionRowLeadingContribution>()
  private readonly listeners = new Set<() => void>()

  register(contribution: SessionRowLeadingContribution): () => void {
    if (this.contributions.has(contribution.id)) {
      throw new Error(`[web_slot:sidebar.session.row.leading] duplicate contribution id: ${contribution.id}`)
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

  /** 多个贡献方并排渲染，顺序稳定，失败只影响自己 */
  compose(ctx: SessionRowLeadingContext): SessionRowLeadingPart[] {
    const parts: SessionRowLeadingPart[] = []

    for (const contribution of this.contributions.values()) {
      if (!this.isVisible(contribution, ctx)) continue

      let node: unknown
      try {
        node = contribution.render(ctx)
      } catch {
        // 单个贡献方画崩不能连带其它标记
        continue
      }
      if (node === null || node === undefined || node === false) continue

      parts.push({
        id: contribution.id,
        order: contribution.order ?? DEFAULT_SESSION_ROW_LEADING_ORDER,
        node,
      })
    }

    return parts.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  }

  /** 这一行是否需要包一层容器（有贡献才包，没有就保持宿主原样） */
  hasContributions(ctx: SessionRowLeadingContext): boolean {
    return this.compose(ctx).length > 0
  }

  private isVisible(contribution: SessionRowLeadingContribution, ctx: SessionRowLeadingContext): boolean {
    if (!contribution.visible) return true
    try {
      return contribution.visible(ctx) !== false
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
