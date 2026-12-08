/**
 * capability: tool:sidebar.right.pane.tab
 *
 * 对外入口：把通用槽位注册表挂到插件上下文，并提供右侧边栏标签页
 * 的类型化注册辅助函数，供 AGH 插件在 apply(ctx) 中直接调用。
 * 缺口的四要素说明见同目录 types.ts。
 */

import { InMemorySlotRegistry, type SlotRegistry } from './registry.js';
import {
  SIDEBAR_RIGHT_PANE_TAB_SLOT,
  type Disposable,
  type SidebarRightPaneTabContribution,
} from './types.js';

export * from './types.js';
export * from './registry.js';

export interface SlotsAwareContext {
  slots?: SlotRegistry;
}

export function ensureSlotRegistry(ctx: SlotsAwareContext): SlotRegistry {
  if (!ctx.slots) {
    ctx.slots = new InMemorySlotRegistry();
  }
  return ctx.slots;
}

export function registerSidebarRightPaneTab(
  ctx: SlotsAwareContext,
  contribution: SidebarRightPaneTabContribution,
): Disposable {
  return ensureSlotRegistry(ctx).register(SIDEBAR_RIGHT_PANE_TAB_SLOT, contribution);
}

export function listSidebarRightPaneTabs(
  ctx: SlotsAwareContext,
): readonly SidebarRightPaneTabContribution[] {
  return ensureSlotRegistry(ctx).list<SidebarRightPaneTabContribution>(SIDEBAR_RIGHT_PANE_TAB_SLOT);
}
