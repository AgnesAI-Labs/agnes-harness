/**
 * capability: tool:sidebar.right.pane.tab
 *
 * 能力名：tool:sidebar.right.pane.tab
 *
 * 做什么：允许插件把自定义标签页（pane tab）注册到 AGH Harness 工作台
 * 右侧边栏，并在标签页挂载时接管自身渲染、在卸载时释放资源。
 *
 * 源码里的调用形态：DSH 侧的插件通过 cordis 注入
 * `@deepseek-ai/dsh-client-ui-sidebar-right` 与
 * `@deepseek-ai/dsh-client-ui-slots` 后调用
 * `ctx.slots.register('sidebar.right.pane.tab', contribution)`。
 * AGH 侧提供同形接口：
 * `ctx.slots.register(SIDEBAR_RIGHT_PANE_TAB_SLOT, contribution)` 与
 * `registerSidebarRightPaneTab(ctx, contribution)`。
 *
 * 为什么现有插件面替代不了：现有 `ctx.tools.register` 只能注册对话
 * 工具，无法向工作台 UI 贡献右侧边栏标签页；若不新增该槽位，
 * dsh-workflow-canvas 的可视化画布在 AGH 中无挂载点，只能退化成
 * 无 UI 的工具集，用户失去画布与执行复盘能力。
 */

export const SIDEBAR_RIGHT_PANE_TAB_SLOT = 'sidebar.right.pane.tab' as const;

export type SidebarRightPaneTabSlot = typeof SIDEBAR_RIGHT_PANE_TAB_SLOT;

export interface Disposable {
  dispose(): void;
}

export interface SidebarRightPaneTabHost {
  /** 宿主提供的挂载根节点，由插件自行决定具体渲染方式。 */
  readonly root: unknown;
  /** 当前工作台会话标识，供标签页按会话隔离状态。 */
  readonly sessionId?: string;
  /** 标签页卸载时中止，插件可据此释放异步资源。 */
  readonly signal?: AbortSignal;
}

export type SidebarRightPaneTabCleanup = void | Disposable | (() => void);

export interface SidebarRightPaneTabContribution {
  /** 标签页唯一标识，同一槽位内不可重复。 */
  readonly id: string;
  /** 标签页标题，显示在右侧边栏顶部。 */
  readonly title: string;
  /** 可选图标名或内联 SVG。 */
  readonly icon?: string;
  /** 排序权重，数值越小越靠前，缺省排在最后。 */
  readonly order?: number;
  /** 标签页挂载入口，返回清理函数或 Disposable。 */
  mount(host: SidebarRightPaneTabHost): SidebarRightPaneTabCleanup;
}
