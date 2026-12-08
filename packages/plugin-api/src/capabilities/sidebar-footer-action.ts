/**
 * capability: tool:sidebar.footer.action
 *
 * 能力名：tool:sidebar.footer.action
 * 它做什么：允许插件在 AGH Harness 工作台的侧边栏页脚注册一个可点击的动作入口；
 *   宿主负责按钮渲染、排序、可访问性名称与点击派发，插件只提交声明和回调。
 * 源码里的调用形态：
 *   const handle = ctx.sidebar.footer.registerAction({
 *     id: 'flowx',
 *     label: 'FlowX',
 *     icon: 'workflow',
 *     order: 100,
 *     onActivate: () => ctx.shell.overlay.open({ id: 'flowx', title: 'FlowX', side: 'left', mount }),
 *   });
 *   // 插件停用时宿主调用 handle.dispose()，入口随插件一起消失。
 * 为什么现有插件面替代不了：ctx.tools.register 只登记 agent 可调用的工具，
 *   不会在工作台界面生成任何入口；cordis.patch 是 DSH 源侧补丁格式，
 *   AGH 宿主没有对应解析面，无法把按钮挂到侧边栏页脚，也没有点击事件的宿主派发通道。
 *
 * 中文 summary：解决插件无法在侧边栏页脚提供工作台入口的问题，新增 sidebar.footer.registerAction 宿主能力。
 */

export const CAPABILITY = 'tool:sidebar.footer.action' as const;

export interface Disposable {
  dispose(): void;
}

export interface SidebarFooterActionEvent {
  /** 触发方式，便于插件区分鼠标、键盘与程序化调用。 */
  source: 'pointer' | 'keyboard' | 'programmatic';
  /** 当前窗口是否处于窄屏布局，宿主据此先收起导航抽屉。 */
  narrow: boolean;
}

export interface SidebarFooterAction {
  /** 插件内唯一的稳定标识；重复注册会被拒绝。 */
  id: string;
  /** 按钮可见文案，同时作为可访问性名称。 */
  label: string;
  /** 可选图标名，由宿主图标注册表解析；未知图标回退为文字。 */
  icon?: string;
  /** 排序权重，数值越小越靠前；缺省为 0，相同权重按注册顺序。 */
  order?: number;
  /** 宿主在入口被激活时调用；异常被隔离并记录，不影响其他入口。 */
  onActivate(event: SidebarFooterActionEvent): void | Promise<void>;
}

export interface SidebarFooterSurface {
  registerAction(action: SidebarFooterAction): Disposable;
  listActions(): ReadonlyArray<SidebarFooterAction>;
}

export interface SidebarFooterOptions {
  /** 动作集合变化时通知宿主重绘页脚。 */
  notify?: (actions: ReadonlyArray<SidebarFooterAction>) => void;
  logger?: { warn(message: string): void };
  /** 测试或多实例场景可注入既有 surface。 */
  surface?: SidebarFooterSurface;
}

export function createSidebarFooterSurface(
  options: SidebarFooterOptions = {},
): SidebarFooterSurface {
  if (options.surface) return options.surface;

  const actions = new Map<string, SidebarFooterAction>();
  const snapshot = (): ReadonlyArray<SidebarFooterAction> =>
    [...actions.values()]
      .map((action) => ({ ...action, order: action.order ?? 0 }))
      .sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
  const emit = (): void => {
    options.notify?.(snapshot());
  };

  return {
    registerAction(action: SidebarFooterAction): Disposable {
      if (!action || typeof action.id !== 'string' || action.id.trim() === '') {
        throw new TypeError('sidebar.footer.registerAction 需要非空的 id');
      }
      if (typeof action.label !== 'string' || action.label.trim() === '') {
        throw new TypeError(`侧边栏页脚入口 ${action.id} 需要非空的 label`);
      }
      if (typeof action.onActivate !== 'function') {
        throw new TypeError(`侧边栏页脚入口 ${action.id} 需要 onActivate 回调`);
      }
      if (actions.has(action.id)) {
        throw new Error(`侧边栏页脚入口重复注册：${action.id}`);
      }
      actions.set(action.id, { ...action, order: action.order ?? 0 });
      emit();
      let disposed = false;
      return {
        dispose(): void {
          if (disposed) return;
          disposed = true;
          if (actions.delete(action.id)) emit();
        },
      };
    },
    listActions: snapshot,
  };
}

export async function invokeSidebarFooterAction(
  surface: SidebarFooterSurface,
  id: string,
  event: SidebarFooterActionEvent,
  logger?: { warn(message: string): void },
): Promise<boolean> {
  const action = surface.listActions().find((item) => item.id === id);
  if (!action) return false;
  try {
    await action.onActivate(event);
  } catch (error) {
    logger?.warn(`侧边栏页脚入口 ${id} 执行失败：${(error as Error).message}`);
  }
  return true;
}

export interface SidebarFooterAttachTarget {
  sidebar?: { footer?: SidebarFooterSurface };
}

export function attachSidebarFooterAction(
  ctx: SidebarFooterAttachTarget,
  options: SidebarFooterOptions = {},
): SidebarFooterSurface {
  const surface = options.surface ?? createSidebarFooterSurface(options);
  ctx.sidebar = { ...(ctx.sidebar ?? {}), footer: surface };
  return surface;
}
