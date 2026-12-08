/**
 * capability: web_slot:settings.nav.icon
 *
 * 能力名：web_slot:settings.nav.icon（设置左侧导航图标槽位）
 * 它做什么：给设置外壳开一个按分区声明的导航图标槽位，注册方用 sectionId 提供 render(props)，
 *   外壳按「槽位贡献 → settings.section.icon 字段 → 默认齿轮」解析图标。
 * 源码里的调用形态：lib/client.js 的 installNavBell() 完全绕过插件面 —— 等设置面板渲染后用
 *   MutationObserver 跟随重渲染，按本地化标签匹配到自己那一行的导航按钮，把宿主生成的 svg 换成品牌线稿，
 *   并沿用宿主给的 icon class；宿主一换结构就静默放弃。
 * 为什么现有插件面替代不了：settings.section 账本里没有图标字段，设置外壳按分区 id 硬编码图标
 *   （account / models / agent-presets / plugins / archived-sessions，其余一律默认齿轮），插件既拿不到稳定
 *   注册点也拿不到 icon class，只能打 DOM 补丁。
 */

export const SETTINGS_NAV_ICON_SLOT = 'settings.nav.icon' as const

export type SettingsNavIconSize = 16 | 20 | 24

export interface SettingsNavIconProps {
  sectionId: string
  label: string
  size: SettingsNavIconSize
  active: boolean
  /** 宿主给导航按钮的图标 class，贡献方必须沿用，否则线宽/配色会跟其它分区不一致 */
  className?: string
}

export interface SettingsNavIconContribution {
  /** 贡献方唯一 id，重复注册直接报错 */
  id: string
  /** 只接管这一个分区 */
  sectionId: string
  /** 同一分区多个贡献方时取最小，缺省 100 */
  order?: number
  render(props: SettingsNavIconProps): unknown
}

export interface SettingsSectionDescriptor {
  id: string
  label: string
  /** 分区自带的图标；槽位没有贡献方时用它，最后才回落默认齿轮 */
  icon?: unknown
  order?: number
}

export const DEFAULT_SETTINGS_NAV_ICON = 'settings-outline' as const
export const DEFAULT_SETTINGS_NAV_ICON_ORDER = 100
