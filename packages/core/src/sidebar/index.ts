/**
 * 能力名：tool:sidebar.panellist
 *
 * 它做什么：
 *   汇总导出侧边栏面板清单服务，宿主启动时通过 installSidebarPanelList(ctx)
 *   或 apply(ctx) 挂载为 ctx.sidebar.panellist。
 *
 * 源码里的调用形态：
 *   import { apply } from '@agh/core/sidebar'
 *   apply(ctx)
 *   ctx.sidebar.panellist.register({ id: 'chat-import', title: 'Import sessions' })
 *
 * 为什么现有插件面替代不了：
 *   ctx.tools.register 不提供 UI 扩展点，社区包无法在宿主侧边栏创建入口；
 *   该能力必须由宿主源码暴露，不能作为工具或事件由社区包补出。
 */

import { installSidebarPanelList } from './panel-list'
import type { SidebarCapableContext } from './panel-list'

export {
  SidebarPanelListService,
  createSidebarPanelList,
  installSidebarPanelList,
} from './panel-list'

export type {
  SidebarPanelDefinition,
  SidebarPanelDisposer,
  SidebarPanelList,
  SidebarHostBag,
  SidebarCapableContext,
} from './panel-list'

export const name = 'sidebar-panellist'

export function apply(ctx: SidebarCapableContext): void {
  installSidebarPanelList(ctx)
}
