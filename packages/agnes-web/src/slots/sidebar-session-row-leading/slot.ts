/**
 * capability: web_slot:sidebar.session.row.leading
 *
 * 能力名：web_slot:sidebar.session.row.leading（会话行 leading 区槽位）
 * 它做什么：让多个插件同时在会话标题前渲染小标记（静音铃铛、状态点、徽标），按 order 并排显示，
 *   互不占位。
 * 源码里的调用形态：lib/client.js 把静音标记注在宿主的 sidebar.session.row.leading 上一个自定义组件里；
 *   宿主在「这条会话有运行状态」时用状态点占住该槽位，标记就不渲染 —— README 与 CHANGELOG 都把这条列成
 *   已知限制，插件只能等会话停下再显示。
 * 为什么现有插件面替代不了：该槽位是单占位语义（一个贡献方渲染一个节点），没有多贡献方并存的声明，
 *   插件没法表达「我只是加一个标记，不要替代状态点」，只能接受被占用或去抢 DOM。
 */

export const SESSION_ROW_LEADING_SLOT = 'sidebar.session.row.leading' as const

export interface SessionRowLeadingContext {
  session: {
    id: string
    title: string
    running: boolean
    muted?: boolean
    subagent?: boolean
  }
  locale: string
}

export interface SessionRowLeadingContribution {
  /** 唯一 id，重复注册直接报错 */
  id: string
  /** 越小越靠左，缺省 500；宿主状态点在 100 附近，插件标记默认排在它右边 */
  order?: number
  /** 返回节点；返回 null/undefined/false 表示这一帧不画 */
  render(ctx: SessionRowLeadingContext): unknown
  visible?(ctx: SessionRowLeadingContext): boolean
}

export const DEFAULT_SESSION_ROW_LEADING_ORDER = 500

export interface SessionRowLeadingPart {
  id: string
  order: number
  node: unknown
}
