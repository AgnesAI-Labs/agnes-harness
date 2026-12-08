/**
 * capability: tool:settings.plugins.tab
 *
 * 能力名：tool:settings.plugins.tab
 * 做什么：把注册表里的页签真正画到“设置 → 插件”页上：一条页签条加一块面板，切换页签时
 *        卸载上一个插件的界面、挂载下一个插件的界面，并保证插件抛错只影响它自己的页签。
 * 源码里的调用形态：
 *        <SettingsPluginsTabsView registry={capability.registry} host={host} client={{ locale, theme }} />
 *        // 页签内容由插件注册时给的 mount 决定：
 *        mount: ({ container, host, client }) => {
 *          container.append(myRoot)
 *          return () => myRoot.remove()
 *        }
 * 为什么现有插件面替代不了：
 *        ctx.tools.register 没有任何渲染副作用，设置页不会因为多了一个工具而多出界面；
 *        宿主内置设置页只按编译期清单渲染自己的页签，社区包的界面无处可挂。没有这项
 *        能力，插件只能自己找侧边栏或命令入口，页签位置、选中态与卸载清理都拿不到。
 */

import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import type {
  SettingsPluginsTabClientInfo,
  SettingsPluginsTabHost,
  SettingsPluginsTabRegistry,
  SettingsPluginsTabSummary,
} from './registry.js';

export interface SettingsPluginsTabsViewProps {
  registry: SettingsPluginsTabRegistry;
  host: SettingsPluginsTabHost;
  client: SettingsPluginsTabClientInfo;
  className?: string;
  stripClassName?: string;
  panelClassName?: string;
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

/**
 * 只负责社区插件注册的页签；宿主自己的“已安装”页签仍由设置页原样渲染，
 * 两者拼在一起才是完整的页签条。
 */
export function SettingsPluginsTabsView(props: SettingsPluginsTabsViewProps): ReactElement | null {
  const { registry, host, client, className, stripClassName, panelClassName } = props;
  const version = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  const tabs = useMemo<SettingsPluginsTabSummary[]>(() => registry.list(), [registry, version]);
  const activeId = useSyncExternalStore(
    registry.subscribe,
    registry.getActiveId,
    registry.getActiveId,
  );
  const containerRef = useRef<HTMLDivElement | null>(null);
  const locale = client.locale;
  const theme = client.theme;

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return undefined;
    container.replaceChildren();
    if (activeId === '') return undefined;
    const descriptor = registry.get(activeId);
    if (descriptor === undefined) return undefined;

    let cleanup: void | (() => void);
    try {
      cleanup = descriptor.mount({
        tabId: activeId,
        container,
        host,
        client: { locale, theme },
        isActive: () => registry.getActiveId() === activeId,
      });
    } catch (error) {
      host.notify(`设置页签 ${activeId} 挂载失败：${messageOf(error)}`, 'error');
      cleanup = undefined;
    }

    return () => {
      try {
        if (typeof cleanup === 'function') cleanup();
      } catch (error) {
        host.notify(`设置页签 ${activeId} 清理失败：${messageOf(error)}`, 'warn');
      }
      container.replaceChildren();
    };
  }, [registry, host, activeId, locale, theme]);

  if (tabs.length === 0) return null;

  return (
    <div className={className} data-agh-settings-plugins-tabs="">
      <div className={stripClassName} role="tablist" data-agh-settings-plugins-tab-strip="">
        {tabs.map((tab) => {
          const selected = tab.id === activeId;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`agh-settings-plugins-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`agh-settings-plugins-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              title={tab.description ?? tab.title}
              data-agh-settings-plugins-tab={tab.id}
              onClick={() => {
                registry.open(tab.id);
              }}
            >
              <span>{tab.title}</span>
              {tab.badge === undefined ? null : (
                <span data-agh-settings-plugins-tab-badge={tab.id}>{tab.badge}</span>
              )}
            </button>
          );
        })}
      </div>
      <div
        ref={containerRef}
        role="tabpanel"
        id={`agh-settings-plugins-panel-${activeId}`}
        aria-labelledby={`agh-settings-plugins-tab-${activeId}`}
        data-agh-settings-plugins-tab-panel={activeId}
        className={panelClassName}
      />
    </div>
  );
}
