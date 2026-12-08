/**
 * capability: web_slot:settings.nav.icon
 *
 * 能力名：web_slot:settings.nav.icon（导航图标解析器）
 * 它做什么：收集各插件对某个设置分区的图标贡献，按序解析出最终图标，贡献方画崩或返回空值时自动回落。
 * 源码里的调用形态：lib/client.js 里换图标的补丁是「渲染后找按钮 → 匹配标签 → 替换 svg」，没有解析器；
 *   失败路径只能是「放弃补丁、留默认齿轮」，且要在插件里自带一份 MutationObserver 与结构特征判断。
 * 为什么现有插件面替代不了：没有槽位就没有收集与回落顺序，插件之间也无法表达「谁优先接管这个分区的图标」，
 *   只能各自抢同一个 DOM 节点。
 */

import {
  DEFAULT_SETTINGS_NAV_ICON,
  DEFAULT_SETTINGS_NAV_ICON_ORDER,
  type SettingsNavIconContribution,
  type SettingsNavIconProps,
  type SettingsSectionDescriptor,
} from './slot.js'

export type SettingsNavIconResolution =
  | { source: 'slot'; sectionId: string; contributionId: string; icon: unknown }
  | { source: 'section'; sectionId: string; icon: unknown }
  | { source: 'default'; sectionId: string; icon: typeof DEFAULT_SETTINGS_NAV_ICON; reason: string }

export class SettingsNavIconRegistry {
  private readonly bySection = new Map<string, SettingsNavIconContribution[]>()
  private readonly listeners = new Set<() => void>()

  register(contribution: SettingsNavIconContribution): () => void {
    const current = this.bySection.get(contribution.sectionId) ?? []
    if (current.some(item => item.id === contribution.id)) {
      throw new Error(`[web_slot:settings.nav.icon] duplicate contribution id: ${contribution.id}`)
    }
    const next = [...current, contribution].sort(
      (a, b) => (a.order ?? DEFAULT_SETTINGS_NAV_ICON_ORDER) - (b.order ?? DEFAULT_SETTINGS_NAV_ICON_ORDER),
    )
    this.bySection.set(contribution.sectionId, next)
    this.emit()
    return () => {
      const list = this.bySection.get(contribution.sectionId)
      if (!list) return
      const remaining = list.filter(item => item.id !== contribution.id)
      if (remaining.length > 0) this.bySection.set(contribution.sectionId, remaining)
      else this.bySection.delete(contribution.sectionId)
      this.emit()
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 解析顺序：槽位贡献 -> settings.section.icon -> 默认齿轮 */
  resolve(
    section: SettingsSectionDescriptor,
    overrides: Partial<SettingsNavIconProps> = {},
  ): SettingsNavIconResolution {
    const contributions = this.bySection.get(section.id)
    if (contributions && contributions.length > 0) {
      const chosen = contributions[0]
      const props: SettingsNavIconProps = {
        sectionId: section.id,
        label: section.label,
        size: 20,
        active: false,
        ...overrides,
      }
      try {
        const icon = chosen.render(props)
        if (icon !== undefined && icon !== null && icon !== false) {
          return { source: 'slot', sectionId: section.id, contributionId: chosen.id, icon }
        }
      } catch {
        // 贡献方画崩时继续往下回落，设置面板不能因为一个图标打不开
      }
    }

    if (section.icon !== undefined) {
      return { source: 'section', sectionId: section.id, icon: section.icon }
    }

    return {
      source: 'default',
      sectionId: section.id,
      icon: DEFAULT_SETTINGS_NAV_ICON,
      reason: 'no settings.nav.icon contribution and no settings.section.icon',
    }
  }

  resolveAll(sections: SettingsSectionDescriptor[]): Map<string, SettingsNavIconResolution> {
    return new Map(sections.map(section => [section.id, this.resolve(section)]))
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
