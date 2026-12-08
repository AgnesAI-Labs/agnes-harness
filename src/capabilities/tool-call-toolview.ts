/**
 * capability: tool:tool.call.toolview
 *
 * 能力名：tool:tool.call.toolview —— 对话里工具调用的按名专用渲染。
 *
 * 它做什么：插件为自己的工具（例如 study_record_answer、study_lesson）注册一个视图，
 * 宿主在对话流里渲染这次工具调用时不再倾倒 JSON，而是调用插件给的 render，并按
 * summary 生成折叠态的一行摘要；流式、完成、报错三种状态都把完整快照交给插件。没注册
 * 的工具名照旧走宿主默认视图，互不影响。注册返回幂等注销函数。
 *
 * 源码里的调用形态（插件 apply(ctx) 内）：
 *   ctx.tool.call.toolview({
 *     tool: 'study_record_answer',
 *     order: 10,
 *     summary: (call) => (call.state === 'done' ? '已判分' : '判分中'),
 *     render: (call, host) => host.h('div', { class: 'lks-toolview' }, [
 *       host.h('span', null, [String(call.args ?? '')]),
 *     ]),
 *   })
 *
 * 为什么现有插件面替代不了：AGH 现有插件面里，工具经 ctx.tools.register 注册后只把结果
 * 交回模型，对话侧一律用宿主通用视图渲染；插件没有任何钩子能改一次工具调用的呈现，也
 * 没法把结构化结果（对错、概念、星级）压成一眼可读的卡片，只能把富信息塞进工具结果的
 * 纯文本里让模型转述。缺这条能力，dsh 插件里 tool.call.toolview 的那几个键控视图只能
 * 丢弃。
 */

export const CAPABILITY = 'tool:tool.call.toolview' as const;

/** 最简节点树：宿主渲染成真实界面，插件不接触 DOM。 */
export type ToolCallViewNode =
  | string
  | number
  | boolean
  | null
  | undefined
  | ToolCallViewNode[]
  | { tag: string; props?: Record<string, unknown>; children?: ToolCallViewNode[] };

export type ToolCallState = 'pending' | 'streaming' | 'done' | 'error';

/** 一次工具调用的完整快照，宿主在状态变化时重新交给插件。 */
export interface ToolCallSnapshot {
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
  readonly state: ToolCallState;
  /** 本次调用发生在哪个会话里。 */
  readonly sessionId: string | null;
}

/** 渲染函数拿到的宿主句柄。 */
export interface ToolCallViewHost {
  readonly locale: string;
  t(key: string, vars?: Record<string, string | number>): string;
  h(
    tag: string,
    props?: Record<string, unknown> | null,
    children?: ToolCallViewNode[],
  ): ToolCallViewNode;
}

export interface ToolCallViewDefinition {
  /** 工具名，与 ctx.tools.register 注册时同名。 */
  tool: string;
  /** 同名视图冲突时 order 小的胜出；缺省 100。 */
  order?: number;
  /** 主体渲染；返回 null 表示这一次不用插件视图，退回宿主默认视图。 */
  render: (
    call: ToolCallSnapshot,
    host: ToolCallViewHost,
  ) => ToolCallViewNode | null;
  /** 折叠态一行摘要。 */
  summary?: (call: ToolCallSnapshot, host: ToolCallViewHost) => string | null;
  /** 注销时的额外清理。 */
  dispose?: () => void;
}

export interface ToolCallViewRegistry {
  register(definition: ToolCallViewDefinition): () => void;
  tools(): string[];
  /** 取本次调用该用的视图定义，没有则 undefined。 */
  resolve(tool: string): ToolCallViewDefinition | undefined;
  render(call: ToolCallSnapshot, host: ToolCallViewHost): ToolCallViewNode | null;
  summarize(call: ToolCallSnapshot, host: ToolCallViewHost): string | null;
  subscribe(listener: () => void): () => void;
}

/** 挂在插件 ctx 上的能力面。 */
export interface ToolCallToolviewCapabilityFace {
  readonly capability: typeof CAPABILITY;
  toolview(definition: ToolCallViewDefinition): () => void;
  list(): string[];
}

export interface ToolCallToolviewCapabilityContext {
  tool?: Record<string, unknown>;
  effect?: (callback: () => (() => void) | void) => unknown;
}

const TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FALLBACK_ORDER = 100;

interface StoredView {
  seq: number;
  definition: ToolCallViewDefinition;
}

export function createToolCallViewRegistry(): ToolCallViewRegistry {
  const views = new Map<string, StoredView[]>();
  const listeners = new Set<() => void>();
  let seq = 0;

  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // 订阅者异常不能拖垮对话流。
      }
    }
  };

  const resolve = (tool: string): ToolCallViewDefinition | undefined => {
    const stored = views.get(tool);
    if (!stored || stored.length === 0) return undefined;
    let best = stored[0];
    for (const entry of stored) {
      const a = entry.definition.order ?? FALLBACK_ORDER;
      const b = best.definition.order ?? FALLBACK_ORDER;
      if (a < b || (a === b && entry.seq < best.seq)) best = entry;
    }
    return best.definition;
  };

  const register = (definition: ToolCallViewDefinition): (() => void) => {
    if (definition === null || typeof definition !== 'object') {
      throw new TypeError(`${CAPABILITY}: toolview() 需要视图定义对象`);
    }
    if (
      typeof definition.tool !== 'string' ||
      !TOOL_NAME_PATTERN.test(definition.tool)
    ) {
      throw new TypeError(`${CAPABILITY}: 非法工具名 ${String(definition.tool)}`);
    }
    if (typeof definition.render !== 'function') {
      throw new TypeError(`${CAPABILITY}: 工具 ${definition.tool} 的 render 必须是函数`);
    }
    if (definition.summary !== undefined && typeof definition.summary !== 'function') {
      throw new TypeError(`${CAPABILITY}: 工具 ${definition.tool} 的 summary 必须是函数`);
    }
    const order = definition.order ?? FALLBACK_ORDER;
    if (!Number.isFinite(order)) {
      throw new TypeError(`${CAPABILITY}: 工具 ${definition.tool} 的 order 必须是有限数`);
    }

    const record: ToolCallViewDefinition = { ...definition, order };
    const entry: StoredView = { seq: seq++, definition: record };
    const bucket = views.get(record.tool);
    if (bucket) bucket.push(entry);
    else views.set(record.tool, [entry]);
    notify();

    let disposed = false;
    return (): void => {
      if (disposed) return;
      disposed = true;
      const current = views.get(record.tool);
      if (!current) return;
      const index = current.indexOf(entry);
      if (index < 0) return;
      current.splice(index, 1);
      if (current.length === 0) views.delete(record.tool);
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
    tools: () => [...views.keys()].sort(),
    resolve,
    render: (call, host) => {
      const definition = resolve(call.name);
      if (!definition) return null;
      try {
        return definition.render(call, host);
      } catch {
        return null;
      }
    },
    summarize: (call, host) => {
      const definition = resolve(call.name);
      if (!definition || typeof definition.summary !== 'function') return null;
      try {
        const text = definition.summary(call, host);
        return typeof text === 'string' && text.trim() !== '' ? text : null;
      } catch {
        return null;
      }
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
 * 把 tool:tool.call.toolview 装到插件上下文的 ctx.tool.call.toolview 上，
 * 与既有 ctx.tools.register 并列，形态同为「注册即得注销函数」。
 */
export function installToolCallToolviewCapability(
  ctx: ToolCallToolviewCapabilityContext,
  registry: ToolCallViewRegistry = createToolCallViewRegistry(),
): ToolCallToolviewCapabilityFace {
  const face: ToolCallToolviewCapabilityFace = {
    capability: CAPABILITY,
    toolview: (definition) => {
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
    list: () => registry.tools(),
  };

  const tool = (ctx.tool ??= {});
  const call = (tool.call ??= {}) as Record<string, unknown>;
  call.capability = CAPABILITY;
  call.toolview = face.toolview;
  call.list = face.list;
  return face;
}
