/**
 * capability: tool:conversation.composer.dock
 *
 * 能力名：tool:conversation.composer.dock —— 宿主对话输入区（composer）里的插件停靠位。
 *
 * 它做什么：让插件往宿主输入框上方/旁边挂一枚自己的常驻小件（状态胶囊、开关、计数），
 * 由宿主负责排序、渲染与点击派发。插件在任何时刻返回 null 即表示此刻不占位（例如学习
 * 面板处于休眠态），宿主不渲染空壳，也不留白。注册返回幂等注销函数。
 *
 * 源码里的调用形态（插件 apply(ctx) 内）：
 *   ctx.conversation.composer.dock({
 *     id: 'lookatstudy.stats',
 *     order: 10,
 *     render: (host) => host.active
 *       ? host.h('button', { class: 'lks-dock', action: 'open' }, [
 *           `${host.due} 待复习`,
 *         ])
 *       : null,
 *     onAction: (action, host) => {
 *       if (action === 'open') host.openPanel?.('lookatstudy')
 *     },
 *   })
 *
 * 为什么现有插件面替代不了：AGH 现有输入区由宿主独占，插件侧没有插入点；插件唯一能
 * 影响对话的路径是 ctx.tools.register 产出的工具结果，那是回合结束后的一段文本，既不能
 * 常驻、也不能在用户打字时刷新。想在宿主输入区显示「到期数量 / 连击 / 等级」这类活状态，
 * 插件只能自建一块面板代替宿主对话，用户被迫在两个输入框之间切。缺这条能力，dsh 插件
 * 里 conversation.composer.dock 的那一半只能丢弃。
 */

export const CAPABILITY = 'tool:conversation.composer.dock' as const;

/** 最简节点树：宿主渲染成真实界面，插件不接触 DOM。 */
export type ComposerDockNode =
  | string
  | number
  | boolean
  | null
  | undefined
  | ComposerDockNode[]
  | { tag: string; props?: Record<string, unknown>; children?: ComposerDockNode[] };

/** 渲染函数拿到的宿主句柄。 */
export interface ComposerDockHost {
  readonly locale: string;
  /** 当前会话 id；新会话未落库时为 null。 */
  readonly sessionId: string | null;
  readonly workspaceId: string | null;
  /** 插件自身是否已激活（休眠插件应返回 null 而不占位）。 */
  readonly active: boolean;
  /** 宿主是否正在流式生成回复。 */
  readonly streaming: boolean;
  t(key: string, vars?: Record<string, string | number>): string;
  h(
    tag: string,
    props?: Record<string, unknown> | null,
    children?: ComposerDockNode[],
  ): ComposerDockNode;
}

export interface ComposerDockDefinition {
  /** 全局唯一 dock id，小写，允许 . _ -。 */
  id: string;
  /** 停靠位排序；缺省 100，小的更靠近输入区中心。 */
  order?: number;
  /** 返回 null 表示此刻不占位。 */
  render: (host: ComposerDockHost) => ComposerDockNode | null;
  /** 节点 props.action 被点击时回传。 */
  onAction?: (action: string, host: ComposerDockHost) => void;
  /** 注销时的额外清理。 */
  dispose?: () => void;
}

/** 宿主实际渲染的一项。 */
export interface ComposerDockEntry {
  id: string;
  order: number;
  node: ComposerDockNode;
}

export interface ComposerDockRegistry {
  register(definition: ComposerDockDefinition): () => void;
  ids(): string[];
  entries(host: ComposerDockHost): ComposerDockEntry[];
  dispatch(id: string, action: string, host: ComposerDockHost): boolean;
  subscribe(listener: () => void): () => void;
}

/** 挂在插件 ctx 上的能力面。 */
export interface ComposerDockCapabilityFace {
  readonly capability: typeof CAPABILITY;
  dock(definition: ComposerDockDefinition): () => void;
  list(): string[];
}

export interface ComposerDockCapabilityContext {
  conversation?: Record<string, unknown>;
  effect?: (callback: () => (() => void) | void) => unknown;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FALLBACK_ORDER = 100;

export function createComposerDockRegistry(): ComposerDockRegistry {
  const docks = new Map<string, ComposerDockDefinition>();
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // 订阅者异常不能拖垮输入区。
      }
    }
  };

  const register = (definition: ComposerDockDefinition): (() => void) => {
    if (definition === null || typeof definition !== 'object') {
      throw new TypeError(`${CAPABILITY}: dock() 需要停靠位定义对象`);
    }
    if (typeof definition.id !== 'string' || !ID_PATTERN.test(definition.id)) {
      throw new TypeError(`${CAPABILITY}: 非法停靠位 id ${String(definition.id)}`);
    }
    if (docks.has(definition.id)) {
      throw new Error(`${CAPABILITY}: 停靠位 ${definition.id} 已被注册，先注销再重注册`);
    }
    if (typeof definition.render !== 'function') {
      throw new TypeError(`${CAPABILITY}: 停靠位 ${definition.id} 的 render 必须是函数`);
    }
    if (definition.onAction !== undefined && typeof definition.onAction !== 'function') {
      throw new TypeError(`${CAPABILITY}: 停靠位 ${definition.id} 的 onAction 必须是函数`);
    }
    const order = definition.order ?? FALLBACK_ORDER;
    if (!Number.isFinite(order)) {
      throw new TypeError(`${CAPABILITY}: 停靠位 ${definition.id} 的 order 必须是有限数`);
    }

    const record: ComposerDockDefinition = { ...definition, order };
    docks.set(record.id, record);
    notify();

    let disposed = false;
    return (): void => {
      if (disposed) return;
      disposed = true;
      if (docks.get(record.id) !== record) return;
      docks.delete(record.id);
      try {
        record.dispose?.();
      } catch {
        // 注销阶段不抛出。
      }
      notify();
    };
  };

  return {
    register,
    ids: () => [...docks.keys()].sort(),
    entries: (host) => {
      const out: ComposerDockEntry[] = [];
      for (const record of docks.values()) {
        let node: ComposerDockNode | null = null;
        try {
          node = record.render(host);
        } catch {
          node = null;
        }
        if (node === null || node === undefined) continue;
        out.push({ id: record.id, order: record.order ?? FALLBACK_ORDER, node });
      }
      out.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return out;
    },
    dispatch: (id, action, host) => {
      const record = docks.get(id);
      if (!record || typeof record.onAction !== 'function') return false;
      try {
        record.onAction(action, host);
      } catch {
        return false;
      }
      return true;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * 把 tool:conversation.composer.dock 装到插件上下文的
 * ctx.conversation.composer.dock 上，与既有 ctx.tools.register 同为
 * 「注册即得注销函数」的形态。
 */
export function installConversationComposerDockCapability(
  ctx: ComposerDockCapabilityContext,
  registry: ComposerDockRegistry = createComposerDockRegistry(),
): ComposerDockCapabilityFace {
  const face: ComposerDockCapabilityFace = {
    capability: CAPABILITY,
    dock: (definition) => {
      const off = registry.register(definition);
      if (typeof ctx.effect === 'function') {
        try {
          ctx.effect(() => off);
        } catch {
          // effect 不可用时由插件自行在 dispose 里调用 off。
        }
      }
      return off;
    },
    list: () => registry.ids(),
  };

  const conversation = (ctx.conversation ??= {});
  const composer = (conversation.composer ??= {}) as Record<string, unknown>;
  composer.capability = CAPABILITY;
  composer.dock = face.dock;
  composer.list = face.list;
  return face;
}
