/**
 * capability: web_slot:sidebar.session.menu.item
 *
 * 能力名：web_slot:sidebar.session.menu.item（会话行右键菜单项槽位）
 * 它做什么：让插件往侧边栏会话行的右键菜单里加一行，拿到会话快照与本地化函数，点完自动收起菜单。
 * 源码里的调用形态：lib/client.js 只能注宿主旧的 sidebar.workspaces.session.menu.item，源码注释与
 *   README 都写明「宿主不声明这个槽位时菜单里就没有这一行」；菜单项的文案、图标、按下状态全靠插件自己
 *   拼，还要兼容宿主自带的 MenuItemButton 与回落按钮。
 * 为什么现有插件面替代不了：AGH 侧边栏没有声明会话菜单槽位，插件面里也没有会话行的上下文（session id /
 *   标题 / 运行状态），插件只能拿到整棵树后自己按 DOM 结构找菜单容器。
 */

export const SESSION_MENU_ITEM_SLOT = 'sidebar.session.menu.item' as const

/** 旧宿主遗留的槽位名，声明出来让按旧名写的插件仍能挂载 */
export const LEGACY_SESSION_MENU_ITEM_SLOT = 'sidebar.workspaces.session.menu.item' as const

export interface SessionRef {
  id: string
  title: string
  /** 会话当前是否有运行中的状态点 */
  running: boolean
  muted?: boolean
  subagent?: boolean
  archived?: boolean
}

export interface SessionMenuContext {
  session: SessionRef
  locale: string
  /** 宿主文案；插件没带自己的语言包时用它 */
  t(key: string, fallback: string): string
}

export interface SessionMenuItemContribution {
  /** 唯一 id，重复注册直接报错 */
  id: string
  /** 越小越靠前，缺省 1000；宿主内置项在 0 附近 */
  order?: number
  /** true = 危险动作，渲染成红色 */
  danger?: boolean
  label(ctx: SessionMenuContext): string
  icon?(ctx: SessionMenuContext): unknown
  /** 开关型菜单项（如「静音此会话」）返回当前按下状态 */
  checked?(ctx: SessionMenuContext): boolean
  visible?(ctx: SessionMenuContext): boolean
  onSelect(ctx: SessionMenuContext): void | Promise<void>
}

export const DEFAULT_SESSION_MENU_ITEM_ORDER = 1000

export interface SessionMenuEntry {
  id: string
  order: number
  danger: boolean
  label: string
  icon?: unknown
  checked: boolean
  select(): Promise<void>
}
