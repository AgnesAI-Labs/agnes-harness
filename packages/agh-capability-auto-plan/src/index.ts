/**
 * capability: tool:auto_plan
 *
 * 1) 能力名：tool:auto_plan
 * 2) 它做什么：给插件一个「自动规划」能力面。插件向宿主登记一个规划工具，宿主接收
 *    { mode, task, plan: { steps: [{ id, tool, args, dependsOn, retrySafe, timeoutMs }] } }，
 *    按三种执行模式决策：
 *      - suggest    ：只出计划与预期，不执行任何步骤（默认）；
 *      - auto-read  ：只执行只读工具，计划里出现写工具即整单拒绝；
 *      - auto-safe  ：全量执行，但写工具必须逐个经宿主审批回调，未批准则停在
 *                     awaiting-approval 并可从该步继续。
 *    同时负责依赖调度、每步超时、以及「失败后去掉失败工具降级重试一次」。
 * 3) 源码里的调用形态（dsh 侧）：插件在 cordis 插件里注册 plugin_console_auto_plan，
 *    ctx.tools.register({ name, description, parameters, execute })，execute 收到的参数
 *    就是上面那个 { mode, task, plan }。本文件把这条调用收敛成宿主能力面：
 *    ctx.tools.autoPlan.register(definition)，由宿主统一执行。
 * 4) 为什么现有插件面替代不了：ctx.tools.register 只能登记「一次调用 = 一个工具」，
 *    没有执行模式、没有宿主审批回调、没有依赖调度与超时、没有失败降级；
 *    插件只能在自己进程里手搓一个调度器，写操作绕开宿主审批，AGH 侧既无法审计
 *    也无法统一限流，且每个插件各写一份、行为互不一致。
 */

export type AutoPlanMode = 'suggest' | 'auto-read' | 'auto-safe';

export interface AutoPlanStep {
  id: string;
  tool: string;
  args?: Record<string, unknown>;
  dependsOn?: string[];
  retrySafe?: boolean;
  timeoutMs?: number;
}

export interface AutoPlanRequest {
  task: string;
  mode?: AutoPlanMode;
  agentId?: string;
  sessionId?: string;
  plan: { steps: AutoPlanStep[] };
}

export interface AutoPlanStepResult {
  id: string;
  tool: string;
  status: 'ok' | 'failed' | 'skipped' | 'awaiting-approval' | 'rejected' | 'timeout';
  output?: unknown;
  error?: string;
  durationMs: number;
}

export interface AutoPlanResult {
  mode: AutoPlanMode;
  status: 'ok' | 'partial' | 'failed' | 'awaiting-approval' | 'rejected';
  steps: AutoPlanStepResult[];
  degraded: boolean;
  message?: string;
}

export interface AutoPlanDefinition {
  /** 工具名，宿主内唯一，冲突时拒绝注册而不是覆盖 */
  name: string;
  description?: string;
  /** 计划里允许出现的工具名白名单；缺省 = 使用宿主当前可见工具集 */
  allowTools?: string[];
  /** 视为写操作的���具名；auto-read 拒绝、auto-safe 需审批 */
  writeTools?: string[];
  /** 单次计划最多步数，缺省 32 */
  maxSteps?: number;
}

export interface ApprovalRequest {
  tool: string;
  args: Record<string, unknown>;
  task: string;
  agentId?: string;
  sessionId?: string;
}

export interface ToolRuntimeLike {
  has(name: string): boolean;
  call(
    name: string,
    args: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<unknown>;
}

export interface AutoPlanHostOptions {
  runtime: ToolRuntimeLike;
  /** 写操作审批回调；返回 false 表示拒绝该步 */
  approve?: (request: ApprovalRequest) => Promise<boolean>;
  /** 审计回调：每一步执行前后都会调用，宿主据此落盘 */
  audit?: (event: Record<string, unknown>) => void;
  now?: () => number;
}

const DEFAULT_MAX_STEPS = 32;

export class AutoPlanError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'unregistered-tool'
      | 'invalid-plan'
      | 'too-many-steps'
      | 'cycle'
      | 'write-in-read-mode'
      | 'conflict',
  ) {
    super(message);
    this.name = 'AutoPlanError';
  }
}

function orderSteps(steps: AutoPlanStep[]): AutoPlanStep[] {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const done = new Set<string>();
  const ordered: AutoPlanStep[] = [];
  let guard = steps.length * steps.length + steps.length;

  while (ordered.length < steps.length) {
    const ready = steps.filter(
      (step) =>
        !done.has(step.id) &&
        (step.dependsOn ?? []).every((dep) => done.has(dep) && byId.has(dep)),
    );
    if (ready.length === 0 || guard-- <= 0) {
      throw new AutoPlanError('plan contains a dependency cycle', 'cycle');
    }
    for (const step of ready) {
      done.add(step.id);
      ordered.push(step);
    }
  }
  return ordered;
}

/**
 * 宿主侧执行器：一次请求 = 一次完整计划执行。
 * 该函数不抛异常给模型，所有失败都收敛在 AutoPlanResult.steps 里。
 */
export async function runAutoPlan(
  definition: AutoPlanDefinition,
  request: AutoPlanRequest,
  options: AutoPlanHostOptions,
): Promise<AutoPlanResult> {
  const mode: AutoPlanMode = request.mode ?? 'suggest';
  const steps = request.plan?.steps;
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new AutoPlanError('plan.steps must be a non-empty array', 'invalid-plan');
  }
  const maxSteps = definition.maxSteps ?? DEFAULT_MAX_STEPS;
  if (steps.length > maxSteps) {
    throw new AutoPlanError(
      `plan has ${steps.length} steps, limit is ${maxSteps}`,
      'too-many-steps',
    );
  }

  const allow = definition.allowTools ? new Set(definition.allowTools) : null;
  const writes = new Set(definition.writeTools ?? []);
  for (const step of steps) {
    if (!options.runtime.has(step.tool)) {
      throw new AutoPlanError(`unknown tool in plan: ${step.tool}`, 'unregistered-tool');
    }
    if (allow && !allow.has(step.tool)) {
      throw new AutoPlanError(`tool not allowed by definition: ${step.tool}`, 'unregistered-tool');
    }
  }
  if (mode === 'auto-read' && steps.some((step) => writes.has(step.tool))) {
    throw new AutoPlanError(
      'auto-read mode refuses plans containing write-capable tools',
      'write-in-read-mode',
    );
  }

  const ordered = orderSteps(steps);
  const results: AutoPlanStepResult[] = [];
  const now = options.now ?? Date.now;

  if (mode === 'suggest') {
    return {
      mode,
      status: 'ok',
      degraded: false,
      message: 'suggest mode: plan validated, nothing executed',
      steps: ordered.map((step) => ({
        id: step.id,
        tool: step.tool,
        status: 'skipped' as const,
        durationMs: 0,
      })),
    };
  }

  const failedTools = new Set<string>();
  let degraded = false;

  for (const step of ordered) {
    const started = now();
    const emit = (status: string, extra: Record<string, unknown> = {}) =>
      options.audit?.({ capability: 'tool:auto_plan', tool: step.tool, step: step.id, status, ...extra });

    if (writes.has(step.tool) && mode === 'auto-safe') {
      const approved = options.approve
        ? await options.approve({
            tool: step.tool,
            args: step.args ?? {},
            task: request.task,
            agentId: request.agentId,
            sessionId: request.sessionId,
          })
        : false;
      if (!approved) {
        emit('awaiting-approval');
        results.push({
          id: step.id,
          tool: step.tool,
          status: 'awaiting-approval',
          durationMs: now() - started,
        });
        return { mode, status: 'awaiting-approval', steps: results, degraded };
      }
    }

    try {
      emit('start');
      const output = await options.runtime.call(step.tool, step.args ?? {}, {
        timeoutMs: step.timeoutMs,
      });
      results.push({ id: step.id, tool: step.tool, status: 'ok', output, durationMs: now() - started });
      emit('ok');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const timedOut = /timeout/i.test(message);
      results.push({
        id: step.id,
        tool: step.tool,
        status: timedOut ? 'timeout' : 'failed',
        error: message,
        durationMs: now() - started,
      });
      emit(timedOut ? 'timeout' : 'failed', { error: message });
      failedTools.add(step.tool);

      // 降级重试：把失败工具从计划里摘掉，重置结果后整单再跑一次（只一次）。
      if (!degraded && step.retrySafe !== false) {
        degraded = true;
        const pruned = ordered.filter((item) => !failedTools.has(item.tool));
        if (pruned.length > 0 && pruned.length < ordered.length) {
          emit('degrade', { removedTools: [...failedTools] });
          const retry = await runAutoPlan(
            definition,
            { ...request, plan: { steps: pruned } },
            options,
          );
          return { ...retry, degraded: true };
        }
      }
      return { mode, status: 'partial', steps: results, degraded };
    }
  }

  return { mode, status: 'ok', steps: results, degraded };
}

export interface AutoPlanFacade {
  register(definition: AutoPlanDefinition): { ok: true; name: string } | { ok: false; reason: string };
  unregister(name: string): void;
  list(): string[];
  run(name: string, request: AutoPlanRequest): Promise<AutoPlanResult>;
}

/**
 * 建面：宿主启动时调用一次，把能力挂到 ctx.tools.autoPlan 上。
 * 工具名冲突时返回 ok:false，绝不覆盖已有工具（与 dsh 侧「注册前查冲突」一致）。
 */
export function createAutoPlanFacade(
  options: AutoPlanHostOptions,
  existingTools: () => string[],
): AutoPlanFacade {
  const registry = new Map<string, AutoPlanDefinition>();
  return {
    register(definition) {
      if (existingTools().includes(definition.name) || registry.has(definition.name)) {
        return { ok: false, reason: `tool already registered: ${definition.name}` };
      }
      registry.set(definition.name, definition);
      return { ok: true, name: definition.name };
    },
    unregister(name) {
      registry.delete(name);
    },
    list() {
      return [...registry.keys()];
    },
    async run(name, request) {
      const definition = registry.get(name);
      if (!definition) {
        throw new AutoPlanError(`auto plan not registered: ${name}`, 'unregistered-tool');
      }
      return runAutoPlan(definition, request, options);
    },
  };
}

export interface ContextLike {
  tools: Record<string, unknown> & { autoPlan?: AutoPlanFacade };
}

/** AGH 插件侧 apply：只装配能力面，不注册任何具体计划工具。 */
export function apply(ctx: ContextLike, options: AutoPlanHostOptions): void {
  const existingTools = () =>
    Object.keys(ctx.tools).filter((key) => key !== 'autoPlan' && key !== 'register');
  ctx.tools.autoPlan = createAutoPlanFacade(options, existingTools);
}
