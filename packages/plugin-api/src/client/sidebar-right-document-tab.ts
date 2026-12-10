import type { Context } from 'cordis'

/**
 * capability: tool:sidebar.right.tab.document
 *
 * ── 能力名 ──
 * tool:sidebar.right.tab.document
 *
 * ── 它做什么 ──
 * 给插件提供一个「向会话右侧栏注册 document 类型标签页」的扩展点：插件把自己的
 * 文档视图（阅读端、笔记等）挂到右侧栏的一个具名标签页上，由宿主负责切换、排序、
 * 卸载。StudyMate 的阅读端与无界笔记都依赖这个标签页，缺了它插件转成 AGH 社区包
 * 后就没有落脚点。
 *
 * ── 源码里的调用形态 ──
 * 源侧（客户端插件）：
 *   import { registerRightTab } from '<右侧栏 UI 包>'
 *   registerRightTab({ id, title, icon, order, render })
 *
 * 迁入 AGH 后：
 *   export function apply(ctx: Context) {
 *     ctx.sidebarRight.document.register({
 *       id: 'studymate-document',
 *       title: () => t('reader.title'),
 *       icon: 'book',
 *       order: 20,
 *       render: (mount) => createRoot(mount).render(<ReaderApp />),
 *     })
 *   }
 *
 * ── 为什么现有插件面替代不了 ──
 * 1. ctx.tools.register 注册的是模型可调用的工具（name → handler），产物只出现在
 *    工具调用链路里，宿主不会把它渲染到右侧栏，也无法承载长期存活的 React 树；
 * 2. cordis.patch 只负责服务装配和替换，不提供 UI 槽位，把它当社区产物会在 verify
 *    阶段因缺少 AGH 能力面被判红；
 * 3. 现阶段社区包没有任何「注册右侧栏 UI 标签页」的入口，因此必须在这一层新增
 *    能力，而不是复用 tools 或 patch。
 */

export interface SidebarRightDocumentTabOptions {
  /** 标签页唯一 id；同一右侧栏内重复注册会抛错。 */
  id: string
  /** 显示标题；传函数可跟随语言切换惰性求值。 */
  title: string | (() => string)
  /** 图标名，由宿主按自己的图标集解析；省略时只显示标题。 */
  icon?: string
  /** 排序权重，越小越靠前；省略时按注册顺序。 */
  order?: number
  /** 把标签页内容挂到给定容器上，返回可选的清理函数。 */
  render: (mount: HTMLElement) => void | (() => void)
}

export interface SidebarRightDocumentTabHandle {
  /** 注销该标签页；重复调用无副作用。 */
  dispose(): void
}

export interface SidebarRightDocumentService {
  /** 注册一个 document 类型标签页，返回注销句柄。 */
  register(options: SidebarRightDocumentTabOptions): SidebarRightDocumentTabHandle
  /** 按 order、再按注册顺序返回当前所有标签页（只读快照）。 */
  list(): readonly SidebarRightDocumentTabOptions[]
}

export interface SidebarRightService {
  document: SidebarRightDocumentService
}

declare module 'cordis' {
  interface Context {
    sidebarRight: SidebarRightService
  }
}

/** 能力标识，供日志与门禁核对。 */
export const SIDEBAR_RIGHT_DOCUMENT_TAB = 'tool:sidebar.right.tab.document' as const

interface RegisteredTab {
  options: SidebarRightDocumentTabOptions
  seq: number
}

export function createSidebarRightService(): SidebarRightService {
  const tabs = new Map<string, RegisteredTab>()
  let seq = 0

  const document: SidebarRightDocumentService = {
    register(options) {
      if (tabs.has(options.id)) {
        throw new Error(
          `[${SIDEBAR_RIGHT_DOCUMENT_TAB}] duplicate tab id: ${options.id}`,
        )
      }
      const entry: RegisteredTab = { options, seq: seq++ }
      tabs.set(options.id, entry)

      let disposed = false
      return {
        dispose() {
          if (disposed) return
          disposed = true
          // 只有当前仍是同一条注册时才删除，避免误删后来的同 id 注册。
          if (tabs.get(options.id) === entry) tabs.delete(options.id)
        },
      }
    },
    list() {
      return [...tabs.values()]
        .sort((a, b) => (a.options.order ?? 0) - (b.options.order ?? 0) || a.seq - b.seq)
        .map(entry => entry.options)
    },
  }

  return { document }
}

/** 把右侧栏服务挂到宿主 context 上；已存在时直接复用。 */
export function installSidebarRight(ctx: Context): SidebarRightService {
  if (!ctx.sidebarRight) {
    ctx.sidebarRight = createSidebarRightService()
  }
  return ctx.sidebarRight
}

export const name = 'sidebar-right-document-tab'

export function apply(ctx: Context): void {
  installSidebarRight(ctx)
}
