/**
 * capability: tool:settings.plugins.tab
 *
 * 能力名：tool:settings.plugins.tab
 * 做什么：给社区插件一个注册入口，把自己的标签页挂到宿主的“设置 → 插件”页里，与内置的
 *        “已安装”页签并列。宿主负责排序、选中态、角标刷新、挂载与卸载清理，插件只提供
 *        标题、可选角标和一个挂载函数；插件被停用或卸载时，它注册的页签随之消失。
 * 源码里的调用形态：
 *        const capability = createSettingsPluginsTabCapability('dshmarket')
 *        const off = ctx.settings.plugins.registerTab({
 *          id: 'market',
 *          title: '插件市场',
 *          order: 20,
 *          badge: () => 3,
 *          mount: ({ container, host }) => {
 *            const view = renderMarket(container, host)
 *            return () => view.destroy()
 *          },
 *        })
 *        ctx.settings.plugins.listTabs()
 *        ctx.settings.plugins.openTab('market')
 *        off()   // 撤销注册
 * 为什么现有插件面替代不了：
 *        ctx.tools.register 注册的是给模型调用的工具，只影响模型能调什么，不产生任何设置页
 *        界面；宿主设置页只列出编译期写死的页签，社区包没有任何入口把自己插进页签条。
 *        没有这项能力，插件只能另开侧边栏条目或命令入口，拿不到与“已安装”并列的页签
 *        位置，也无法参与宿主的页签切换、角标刷新和插件卸载时的清理。
 */

export const SETTINGS_PLUGINS_TAB_CAPABILITY = 'tool:settings.plugins.tab';

const TAB_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RESERVED_TAB_IDS: ReadonlySet<string> = new Set(['installed']);
const DEFAULT_ORDER = 100;

/** 宿主提供给挂载函数的少量能力，避免插件直接去摸宿主内部对象。 */
export interface SettingsPluginsTabHost {
  openExternal(url: string): void | Promise<void>;
  requestReload(): void;
  notify(message: string, level?: 'info' | 'warn' | 'error'): void;
}

/** 挂载时告诉插件当前的界面语言与主题，插件据此决定自己渲染什么。 */
export interface SettingsPluginsTabClientInfo {
  locale: string;
  theme: 'light' | 'dark';
}

export interface SettingsPluginsTabMountContext {
  readonly tabId: string;
  readonly container: HTMLElement;
  readonly host: SettingsPluginsTabHost;
  readonly client: SettingsPluginsTabClientInfo;
  isActive(): boolean;
}

export type SettingsPluginsTabCleanup = void | (() => void);

export type SettingsPluginsTabMount = (
  context: SettingsPluginsTabMountContext,
) => SettingsPluginsTabCleanup;

export interface SettingsPluginsTabDescriptor {
  id: string;
  title: string;
  order?: number;
  description?: string;
  badge?: () => string | number | undefined;
  mount: SettingsPluginsTabMount;
}

export interface SettingsPluginsTabSummary {
  id: string;
  title: string;
  description?: string;
  order: number;
  owner: string;
  badge?: string | number;
}

interface RegisteredSettingsPluginsTab {
  descriptor: SettingsPluginsTabDescriptor;
  owner: string;
  order: number;
  sequence: number;
}

export class SettingsPluginsTabError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsPluginsTabError';
  }
}

function normalizeId(id: unknown): string {
  if (typeof id !== 'string' || !TAB_ID_PATTERN.test(id)) {
    throw new SettingsPluginsTabError(
      `设置页签 id 必须是 1-64 位小写 [a-z0-9._-] 字符串，收到 ${JSON.stringify(id)}`,
    );
  }
  return id;
}

function normalizeOrder(order: unknown): number {
  return typeof order === 'number' && Number.isFinite(order) ? order : DEFAULT_ORDER;
}

function readBadge(descriptor: SettingsPluginsTabDescriptor): string | number | undefined {
  if (typeof descriptor.badge !== 'function') return undefined;
  try {
    const value = descriptor.badge();
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value !== '') return value;
    return undefined;
  } catch {
    // 角标只是装饰，插件算挂了不能把整个设置页拖下水。
    return undefined;
  }
}

/**
 * 设置页插件页签的注册表。宿主只持有一个实例，插件通过能力面写进来，
 * 设置页读出去渲染；注册、撤销、切换都会触发一次订阅回调。
 */
export class SettingsPluginsTabRegistry {
  #tabs = new Map<string, RegisteredSettingsPluginsTab>();
  #listeners = new Set<() => void>();
  #sequence = 0;
  #version = 0;
  #activeId = '';

  register = (owner: string, descriptor: SettingsPluginsTabDescriptor): (() => void) => {
    if (descriptor === null || typeof descriptor !== 'object') {
      throw new SettingsPluginsTabError('设置页签描述必须是一个对象');
    }
    const tabId = normalizeId(descriptor.id);
    if (RESERVED_TAB_IDS.has(tabId)) {
      throw new SettingsPluginsTabError(`设置页签 id "${tabId}" 由宿主保留`);
    }
    if (this.#tabs.has(tabId)) {
      throw new SettingsPluginsTabError(`设置页签 id "${tabId}" 已被注册`);
    }
    if (typeof descriptor.title !== 'string' || descriptor.title.trim() === '') {
      throw new SettingsPluginsTabError(`设置页签 "${tabId}" 缺少标题`);
    }
    if (typeof descriptor.mount !== 'function') {
      throw new SettingsPluginsTabError(`设置页签 "${tabId}" 缺少 mount 函数`);
    }

    const record: RegisteredSettingsPluginsTab = {
      descriptor: { ...descriptor, id: tabId, title: descriptor.title.trim() },
      owner,
      order: normalizeOrder(descriptor.order),
      sequence: ++this.#sequence,
    };
    this.#tabs.set(tabId, record);
    if (this.#activeId === '') this.#activeId = tabId;
    this.#emit();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = this.#tabs.get(tabId);
      // 同 id 可能已被后一次注册顶掉，只撤自己那一次。
      if (current === undefined || current.sequence !== record.sequence) return;
      this.#tabs.delete(tabId);
      if (this.#activeId === tabId) this.#activeId = this.#firstTabId();
      this.#emit();
    };
  };

  list = (): SettingsPluginsTabSummary[] => {
    return [...this.#tabs.values()]
      .sort((a, b) => (a.order === b.order ? a.sequence - b.sequence : a.order - b.order))
      .map(({ descriptor, owner, order }) => {
        const badge = readBadge(descriptor);
        const summary: SettingsPluginsTabSummary = {
          id: descriptor.id,
          title: descriptor.title,
          owner,
          order,
        };
        if (descriptor.description !== undefined) summary.description = descriptor.description;
        if (badge !== undefined) summary.badge = badge;
        return summary;
      });
  };

  get = (id: string): SettingsPluginsTabDescriptor | undefined => this.#tabs.get(id)?.descriptor;

  has = (id: string): boolean => this.#tabs.has(id);

  open = (id: string): boolean => {
    if (!this.#tabs.has(id)) return false;
    if (this.#activeId === id) return true;
    this.#activeId = id;
    this.#emit();
    return true;
  };

  getActiveId = (): string => {
    if (this.#activeId !== '' && this.#tabs.has(this.#activeId)) return this.#activeId;
    return this.#firstTabId();
  };

  getSnapshot = (): number => this.#version;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  disposeOwner = (owner: string): void => {
    const removed = [...this.#tabs.values()].filter((record) => record.owner === owner);
    if (removed.length === 0) return;
    for (const record of removed) this.#tabs.delete(record.descriptor.id);
    if (!this.#tabs.has(this.#activeId)) this.#activeId = this.#firstTabId();
    this.#emit();
  };

  dispose = (): void => {
    if (this.#tabs.size === 0 && this.#activeId === '') return;
    this.#tabs.clear();
    this.#activeId = '';
    this.#emit();
  };

  #firstTabId(): string {
    const first = [...this.#tabs.values()].sort((a, b) =>
      a.order === b.order ? a.sequence - b.sequence : a.order - b.order,
    )[0];
    return first === undefined ? '' : first.descriptor.id;
  }

  #emit(): void {
    this.#version += 1;
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch (error) {
        console.error('[capability:tool:settings.plugins.tab] 订阅回调抛错', error);
      }
    }
  }
}
