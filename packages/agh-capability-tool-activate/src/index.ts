/**
 * capability: tool:tool_activate
 *
 * 1) 能力名：tool:tool_activate
 * 2) 它做什么：允许一次工具调用在「下一步」把当前被治理隐藏的工具重新暴露给模型。
 *    入参 { tools: string[], ttlSteps?: number, agentId?, sessionId? }，返回实际激活的、
 *    本来就在可见集的、以及不认识的名字。激活状态按会话（或 Agent）维度计步保存，
 *    走过 ttlSteps 步后自动失效；不改变全局注册表，不影响其他会话。
 * 3) 源码里的调用形态（dsh 侧）：插件注册 plugin_console_tool_activate，
 *    ctx.tools.register({ name, description, parameters, execute })；模型调用后，
 *    下一步的系统工具视图里出现这些工具（README 中的「activate hidden tools on the next step」）。
 *    本文件把它收敛成宿主能力面 ctx.tools.activate(request)，由宿主在组装每次请求时查询。
 * 4) 为什么现有插件面替代不了：ctx.tools.register 决定的是「注册时这个工具在不在」，
 *    粒度是全局的、进程级的；插件若要按请求改可见性，只能真的 register/unregister，
 *    会污染其他会话、打断并行请求，还要自己实现过期与回收。宿主侧没有可见性开关，
 *    插件无法把「下一步可见」这件事表达出来。
 */

export interface ToolActivateRequest {
  tools: string[];
  /** 激活保持的步数，缺省 1（仅下一步），上限 32 */
  ttlSteps?: number;
  agentId?: string;
  sessionId?: string;
}

export interface ToolActivateResult {
  activated: string[];
  alreadyVisible: string[];
  unknown: string[];
  /** 本次激活在第几步之后失效（宿主步计数） */
  expiresAfterStep: number;
}

export interface ToolActivationHostOptions {
  /** 当前全局已注册的工具名（用于区分「不认识」与「只是被隐藏」） */
  catalog: () => string[];
  /** 当前这一次请求默认可见的工具名；缺省 = catalog 全量 */
  visible?: (scope: { agentId?: string; sessionId?: string }) => string[];
  /** 冲突检查：返回 true 表示该名字已被别的插件占用，不得激活 */
  isReserved?: (name: string) => boolean;
  audit?: (event: Record<string, unknown>) => void;
  maxTtlSteps?: number;
}

const DEFAULT_TTL_STEPS = 1;
const DEFAULT_MAX_TTL_STEPS = 32;

interface ActivationEntry {
  tools: Set<string>;
  expiresAfterStep: number;
}

function scopeKey(request: { agentId?: string; sessionId?: string }): string {
  return `${request.sessionId ?? '-'}::${request.agentId ?? '-'}`;
}

/**
 * 激活登记表。宿主每推进一轮对话调用一次 advanceStep()，过期项就地清理。
 */
export class ToolActivationRegistry {
  private readonly entries = new Map<string, ActivationEntry>();
  private step = 0;

  constructor(private readonly options: ToolActivationHostOptions) {}

  get currentStep(): number {
    return this.step;
  }

  advanceStep(): void {
    this.step += 1;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAfterStep <= this.step) this.entries.delete(key);
    }
  }

  activate(request: ToolActivateRequest): ToolActivateResult {
    const catalog = new Set(this.options.catalog());
    const visible = new Set(
      this.options.visible
        ? this.options.visible({ agentId: request.agentId, sessionId: request.sessionId })
        : [...catalog],
    );
    const wanted = Array.isArray(request.tools) ? request.tools : [];
    const maxTtl = this.options.maxTtlSteps ?? DEFAULT_MAX_TTL_STEPS;
    const ttl = Math.min(Math.max(request.ttlSteps ?? DEFAULT_TTL_STEPS, 1), maxTtl);

    const activated: string[] = [];
    const alreadyVisible: string[] = [];
    const unknown: string[] = [];

    for (const raw of wanted) {
      const name = String(raw ?? '').trim();
      if (!name) continue;
      if (!catalog.has(name) || this.options.isReserved?.(name)) {
        unknown.push(name);
        continue;
      }
      if (visible.has(name)) {
        alreadyVisible.push(name);
        continue;
      }
      activated.push(name);
    }

    const key = scopeKey(request);
    const previous = this.entries.get(key);
    const tools = new Set(previous?.tools ?? []);
    for (const name of activated) tools.add(name);

    const expiresAfterStep = this.step + ttl;
    if (tools.size > 0) {
      this.entries.set(key, { tools, expiresAfterStep });
    }

    this.options.audit?.({
      capability: 'tool:tool_activate',
      sessionId: request.sessionId,
      agentId: request.agentId,
      activated,
      alreadyVisible,
      unknown,
      expiresAfterStep,
    });

    return { activated, alreadyVisible, unknown, expiresAfterStep };
  }

  /** 组装一次请求的工具视图时调用：默认可见 ∪ 未过期的激活项 */
  visibleFor(scope: { agentId?: string; sessionId?: string }): string[] {
    const catalog = this.options.catalog();
    const base = this.options.visible ? this.options.visible(scope) : catalog;
    const entry = this.entries.get(scopeKey(scope));
    if (!entry || entry.expiresAfterStep <= this.step) return [...base];
    const merged = new Set(base);
    for (const name of entry.tools) merged.add(name);
    return catalog.filter((name) => merged.has(name));
  }
}

export interface ToolActivateFacade {
  activate(request: ToolActivateRequest): ToolActivateResult;
  visibleFor(scope: { agentId?: string; sessionId?: string }): string[];
  advanceStep(): void;
}

export function createToolActivateFacade(options: ToolActivationHostOptions): ToolActivateFacade {
  const registry = new ToolActivationRegistry(options);
  return {
    activate: (request) => registry.activate(request),
    visibleFor: (scope) => registry.visibleFor(scope),
    advanceStep: () => registry.advanceStep(),
  };
}

export interface ContextLike {
  tools: Record<string, unknown> & { activate?: ToolActivateFacade };
}

/** AGH 插件侧 apply：只装配能力面，激活语义与过期策略由宿主统一负责。 */
export function apply(ctx: ContextLike, options: ToolActivationHostOptions): void {
  ctx.tools.activate = createToolActivateFacade(options);
}
