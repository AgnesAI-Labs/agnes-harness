/**
 * capability: tool:settings.plugins.tab
 *
 * 能力名：tool:settings.plugins.tab
 * 做什么：把设置页签注册表包成一份按插件归属的能力面：宿主装配时创建一次，插件拿到
 *        的 ctx.settings.plugins.registerTab 就写进这张表；插件卸载时调用 disposeOwner，
 *        它注册的页签与界面一起消失，不会在设置页留下空白页签。
 * 源码里的调用形态：
 *        const capability = createSettingsPluginsTabCapability('dshmarket')
 *        const unbind = bindSettingsPluginsTabCapability(ctx, capability)
 *        ctx.settings.plugins.registerTab({ id: 'market', title: '插件市场', mount })
 *        ctx.settings.plugins.openTab('market')
 *        unbind()   // 插件停用：撤销能力面并清掉本插件注册的页签
 * 为什么现有插件面替代不了：
 *        ctx.tools.register 只往模型的工具表里加条目，设置页不会因为多了一个工具而多出
 *        一个页签；宿主也没有第二个“往设置页挂界面”的入口。缺这项能力时，插件只能
 *        退化成侧边栏条目或命令，页签位置、切换与角标都由宿主统一管理，插件侧无法
 *        自己模拟出与“已安装”并列的效果。
 */

import {
  SettingsPluginsTabError,
  SettingsPluginsTabRegistry,
  type SettingsPluginsTabDescriptor,
  type SettingsPluginsTabSummary,
} from './registry.js';

export * from './registry.js';
export { SettingsPluginsTabsView } from './view.js';
export type { SettingsPluginsTabsViewProps } from './view.js';

/** 宿主侧持有的能力面：一个注册表 + 一组给插件与设置页用的小方法。 */
export interface SettingsPluginsTabCapability {
  readonly registry: SettingsPluginsTabRegistry;
  registerTab(descriptor: SettingsPluginsTabDescriptor): () => void;
  listTabs(): SettingsPluginsTabSummary[];
  openTab(id: string): boolean;
  onDidChangeTabs(listener: () => void): () => void;
  dispose(): void;
}

/**
 * 为某个插件（owner）创建一份页签能力。owner 会写进每条注册记录，停用插件时按它清理。
 */
export function createSettingsPluginsTabCapability(owner: string): SettingsPluginsTabCapability {
  const registry = new SettingsPluginsTabRegistry();
  return {
    registry,
    registerTab: (descriptor) => registry.register(owner, descriptor),
    listTabs: () => registry.list(),
    openTab: (id) => registry.open(id),
    onDidChangeTabs: (listener) => registry.subscribe(listener),
    dispose: () => registry.disposeOwner(owner),
  };
}

/** 插件在 apply(ctx) 里看到的那一小块能力面。 */
export interface SettingsPluginsTabPluginFace {
  registerTab(descriptor: SettingsPluginsTabDescriptor): () => void;
  listTabs(): SettingsPluginsTabSummary[];
  openTab(id: string): boolean;
}

export interface SettingsPluginsTabPluginContext {
  settings?: { plugins?: SettingsPluginsTabPluginFace | undefined } | undefined;
}

/**
 * 把能力面装到插件上下文上：ctx.settings.plugins.registerTab(...)。
 * 返回的函数用于插件停用时撤销能力面并清掉它注册的全部页签。
 */
export function bindSettingsPluginsTabCapability(
  ctx: SettingsPluginsTabPluginContext,
  capability: SettingsPluginsTabCapability,
): () => void {
  const settings = ctx.settings ?? (ctx.settings = {});
  if (settings.plugins !== undefined) {
    throw new SettingsPluginsTabError('ctx.settings.plugins 已被占用，无法再次挂载页签能力');
  }
  const face: SettingsPluginsTabPluginFace = {
    registerTab: (descriptor) => capability.registerTab(descriptor),
    listTabs: () => capability.listTabs(),
    openTab: (id) => capability.openTab(id),
  };
  settings.plugins = face;

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    capability.dispose();
    if (settings.plugins === face) delete settings.plugins;
  };
}
