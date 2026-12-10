/**
 * capability: tool:sidebar
 *
 * 能力名：tool:sidebar
 * 它做什么：允许插件向 AGH Harness 工作台左侧栏注册入口（标题 / 图标 / 排序 / 分组 / 角标 / 分组 / 面板地址），
 *   用户点击后在宿主主区域打开插件面板，并支持运行时更新、隐藏与注销。
 * 源码里的调用形态：源侧插件在 package.json 的 dsh.client.inject 声明
 *   ['@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-sidebar']，
 *   在 client.js 里用 ctx.sidebar.addItem({ id, title, icon, order, url }) 挂入口，
 *   面板由 server.js 以同源路径提供（例如 '/'）。
 * 为什么现有插件面替代不了：AGH 现有插件面只有 ctx.tools.register（暴露给模型调用的工具）
 *   与静态资源 / HTTP 路由，没有任何向宿主 UI 侧栏注册入口的接口；缺这一面时插件装上后
 *   工具在、面板入口不在，用户无法打开插件的可视化面板。
 */

export type SidebarEntryId = string

export interface SidebarRenderContext {
  locale: string
  openExternal: (url: string) => void | Promise<void>
}

export interface SidebarEntry {
  id: SidebarEntryId
  title: string
  titleLocales?: Record<string, string>
  icon?: string
  order?: number
  group?: string
  url?: string
  render?: (context: SidebarRenderContext) => unknown
  badge?: () => string | number | undefined
  visible?: () => boolean
  metadata?: Record<string, unknown>
}

export interface SidebarSnapshot {
  entries: SidebarEntry[]
  activeId?: SidebarEntryId
}

export interface SidebarService {
  register: (entry: SidebarEntry) => () => void
  update: (id: SidebarEntryId, patch: Partial<Omit<SidebarEntry, 'id'>>) => void
  remove: (id: SidebarEntryId) => void
  list: () => SidebarEntry[]
  open: (id: SidebarEntryId) => void
  close: () => void
  getActive: () => SidebarEntryId | undefined
  subscribe: (listener: (snapshot: SidebarSnapshot) => void) => () => void
  clear: () => void
}
