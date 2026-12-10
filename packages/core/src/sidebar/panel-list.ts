/**
 * 能力名：tool:sidebar.panellist
 *
 * 它做什么：
 *   在 AGH Harness 宿主侧边栏维护一份面板（panel）清单，插件可注册、移除、
 *   按 order 排序并取回自己贡献的面板条目；侧边栏渲染层据此生成入口按钮与
 *   面板内容。
 *
 * 源码里的调用形态：
 *   const dispose = ctx.sidebar.panellist.register({ id, title, icon, order, render })
 *   ctx.sidebar.panellist.list()
 *   ctx.sidebar.panellist.get(id)
 *   ctx.sidebar.panellist.remove(id)
 *   dispose()
 *
 * 为什么现有插件面替代不了：
 *   AGH 社区插件面目前只有 ctx.tools.register 这类无 UI 能力的注册点，没有
 *   任何向宿主侧边栏追加面板条目的入口。侧边栏属于宿主 UI 扩展面，社区包既
 *   不能伪造宿主按钮，也不能通过工具调用创建 UI；缺少该服务时插件装上后看
 *   不到入口。因此必须在宿主源码补齐，而不能塞进社区包。
 */

export interface SidebarPanelDefinition {
  /** 面板唯一标识，用于去重、更新和移除。 */
  id: string
  /** 侧边栏按钮 / 面板标题。 */
  title: string
  /** 图标资源：URL、data URI 或宿主约定的图标名。 */
  icon?: string
  /** 排序权重，数值越小越靠前；同值按注册顺序稳定排序。 */
  order?: number
  /** 面板渲染入口，由宿主侧边栏渲染层解析。 */
  render?: unknown
  /** 面板需要的权限 / 能力标记，交给宿主鉴权层处理。 */
  capability?: string
  /** 额外的插件自定义数据，宿主原样保留。 */
  meta?: Record<string, unknown>
}

export type SidebarPanelDisposer = () => void

export interface SidebarPanelList {
  /**
   * 注册一个侧边栏面板。
   * @returns 卸载函数；重复调用只生效一次。
   */
  register(panel: SidebarPanelDefinition): SidebarPanelDisposer
  /** register 的别名，兼容源码侧的调用写法。 */
  add(panel: SidebarPanelDefinition): SidebarPanelDisposer
  /** 按 id 移除面板，返回是否命中。 */
  remove(id: string): boolean
  /** 按 id 读取面板定义。 */
  get(id: string): SidebarPanelDefinition | undefined
  /** 返回当前全部面板快照，已按 order 稳定排序。 */
  list(): SidebarPanelDefinition[]
}

interface PanelRecord {
  panel: SidebarPanelDefinition
  seq: number
}

export class SidebarPanelListService implements SidebarPanelList {
  private readonly records = new Map<string, PanelRecord>()
  private seq = 0

  register(panel: SidebarPanelDefinition): SidebarPanelDisposer {
    if (!panel || typeof panel.id !== 'string' || panel.id.length === 0) {
      throw new TypeError('sidebar.panellist.register: panel.id 必须是非空字符串')
    }

    const record: PanelRecord = { panel: { ...panel }, seq: this.seq++ }
    this.records.set(panel.id, record)

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.records.get(record.panel.id)
      if (current && current.seq === record.seq) {
        this.records.delete(record.panel.id)
      }
    }
  }

  add(panel: SidebarPanelDefinition): SidebarPanelDisposer {
    return this.register(panel)
  }

  remove(id: string): boolean {
    return this.records.delete(id)
  }

  get(id: string): SidebarPanelDefinition | undefined {
    return this.records.get(id)?.panel
  }

  list(): SidebarPanelDefinition[] {
    return [...this.records.values()]
      .sort((left, right) => {
        const leftOrder = left.panel.order ?? 0
        const rightOrder = right.panel.order ?? 0
        if (leftOrder !== rightOrder) return leftOrder - rightOrder
        return left.seq - right.seq
      })
      .map((record) => record.panel)
  }
}

export function createSidebarPanelList(): SidebarPanelList {
  return new SidebarPanelListService()
}

export interface SidebarHostBag {
  panellist?: SidebarPanelList
}

export interface SidebarCapableContext {
  sidebar?: SidebarHostBag
}

/**
 * 把侧边栏面板清单服务挂到宿主上下文上，得到 ctx.sidebar.panellist。
 * 宿主启动阶段调用一次即可；重复调用复用已有实例。
 */
export function installSidebarPanelList(ctx: SidebarCapableContext): SidebarPanelList {
  const bag = (ctx.sidebar ??= {})
  if (bag.panellist) return bag.panellist
  const created = createSidebarPanelList()
  bag.panellist = created
  return created
}
