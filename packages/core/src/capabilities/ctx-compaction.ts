/**
 * capability: ctx.compaction
 *
 * 能力名：ctx.compaction
 *
 * 它做什么：
 *   在插件上下文中暴露统一的上下文压缩服务。插件可以注册具名压缩策略，宿主在
 *   token 预算超限时按优先级调用策略，得到替换后的消息数组；服务负责校验结果、
 *   隔离单个策略的失败，并把本次节省的 token 数和采用的策略名回报给调用方。
 *
 * 源码里的调用形态：
 *   const dispose = ctx.compaction.register({ name, priority, compact });
 *   const outcome = await ctx.compaction.compact({
 *     messages,
 *     tokenBudget: 65536,
 *     retainTokens: 8192,
 *     reason: 'turn-end',
 *     signal,
 *   });
 *   ctx.compaction.unregister(name);
 *   ctx.compaction.estimateTokens(messages);
 *
 * 为什么现有插件面替代不了：
 *   现有插件只能通过宿主私有的 compaction-basic / compaction 包或轮末钩子间接
 *   影响压缩，无法在 ctx 上注册第三方策略，也拿不到“预算 + 保留窗口 + 取消信号”
 *   这一组稳定契约；不同宿主的钩子签名不一致，插件只能各自适配，不能组合多个
 *   压缩器，也无法在某个压缩器失败时安全回退到原消息。因此需要独立的
 *   ctx.compaction 能力面。
 */

export type CompactionMessages = readonly unknown[];

export interface CompactionRequest {
  readonly messages: CompactionMessages;
  readonly tokenBudget: number;
  readonly retainTokens?: number;
  readonly reason?: string;
  readonly signal?: AbortSignal;
}

export interface CompactionOutcome {
  readonly messages: CompactionMessages;
  readonly removed: number;
  readonly savedTokens: number;
  readonly strategy: string;
}

export interface CompactionStrategy {
  readonly name: string;
  readonly priority?: number;
  compact(
    request: CompactionRequest,
    api: CompactionService,
  ): Promise<CompactionOutcome | null> | CompactionOutcome | null;
}

export interface CompactionService {
  register(strategy: CompactionStrategy): () => void;
  unregister(name: string): boolean;
  has(name: string): boolean;
  list(): readonly string[];
  estimateTokens(messages: CompactionMessages): number;
  compact(request: CompactionRequest): Promise<CompactionOutcome | null>;
}

export interface CtxCompactionOptions {
  readonly defaultRetainTokens?: number;
  readonly onStrategyError?: (error: unknown, strategy: string) => void;
}

const DEFAULT_RETAIN_TOKENS = 8192;
const DEFAULT_PRIORITY = 100;

function assertBudget(value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError('ctx.compaction: tokenBudget must be a positive finite number');
  }
}

export function estimateMessageTokens(messages: CompactionMessages): number {
  try {
    const text = JSON.stringify(messages);
    return Math.ceil((text?.length ?? 0) / 4);
  } catch {
    let size = 0;
    for (const message of messages) {
      try {
        size += String(message).length;
      } catch {
        size += 1;
      }
    }
    return Math.ceil(size / 4);
  }
}

export function splitRetained(
  messages: CompactionMessages,
  retainTokens: number,
): { compactable: CompactionMessages; retained: CompactionMessages } {
  if (!Number.isFinite(retainTokens) || retainTokens <= 0) {
    return { compactable: messages, retained: [] };
  }
  let used = 0;
  let index = messages.length;
  while (index > 0) {
    const size = estimateMessageTokens([messages[index - 1]]);
    if (used + size > retainTokens && index < messages.length) break;
    used += size;
    index -= 1;
  }
  return {
    compactable: messages.slice(0, index),
    retained: messages.slice(index),
  };
}

export function createCtxCompaction(options: CtxCompactionOptions = {}): CompactionService {
  const strategies = new Map<string, CompactionStrategy>();
  const defaultRetainTokens = options.defaultRetainTokens ?? DEFAULT_RETAIN_TOKENS;

  const ordered = (): CompactionStrategy[] =>
    [...strategies.values()].sort(
      (left, right) =>
        (left.priority ?? DEFAULT_PRIORITY) - (right.priority ?? DEFAULT_PRIORITY),
    );

  const service: CompactionService = {
    register(strategy) {
      if (!strategy || typeof strategy.name !== 'string' || strategy.name.trim() === '') {
        throw new TypeError('ctx.compaction.register: strategy.name must be a non-empty string');
      }
      if (typeof strategy.compact !== 'function') {
        throw new TypeError('ctx.compaction.register: strategy.compact must be a function');
      }
      if (strategies.has(strategy.name)) {
        throw new Error(`ctx.compaction.register: strategy already registered: ${strategy.name}`);
      }
      strategies.set(strategy.name, strategy);
      return () => {
        service.unregister(strategy.name);
      };
    },

    unregister(name) {
      return strategies.delete(name);
    },

    has(name) {
      return strategies.has(name);
    },

    list() {
      return ordered().map((strategy) => strategy.name);
    },

    estimateTokens(messages) {
      return estimateMessageTokens(messages);
    },

    async compact(request) {
      if (!request || !Array.isArray(request.messages)) {
        throw new TypeError('ctx.compaction.compact: messages must be an array');
      }
      assertBudget(request.tokenBudget);
      if (request.signal?.aborted) {
        throw new DOMException('ctx.compaction: aborted', 'AbortError');
      }

      const currentTokens = estimateMessageTokens(request.messages);
      if (currentTokens <= request.tokenBudget) {
        return null;
      }

      const normalized: CompactionRequest = {
        messages: request.messages,
        tokenBudget: request.tokenBudget,
        retainTokens: request.retainTokens ?? defaultRetainTokens,
        reason: request.reason,
        signal: request.signal,
      };

      for (const strategy of ordered()) {
        if (normalized.signal?.aborted) {
          throw new DOMException('ctx.compaction: aborted', 'AbortError');
        }

        let outcome: CompactionOutcome | null;
        try {
          outcome = await strategy.compact(normalized, service);
        } catch (error) {
          options.onStrategyError?.(error, strategy.name);
          continue;
        }

        if (outcome == null) continue;
        if (!Array.isArray(outcome.messages)) {
          options.onStrategyError?.(
            new TypeError('ctx.compaction: strategy returned non-array messages'),
            strategy.name,
          );
          continue;
        }

        const nextTokens = estimateMessageTokens(outcome.messages);
        if (nextTokens > normalized.tokenBudget) {
          options.onStrategyError?.(
            new RangeError(
              `ctx.compaction: strategy ${strategy.name} did not reach tokenBudget`,
            ),
            strategy.name,
          );
          continue;
        }

        return {
          messages: outcome.messages,
          removed: Math.max(0, outcome.removed ?? 0),
          savedTokens: Math.max(0, currentTokens - nextTokens),
          strategy: strategy.name,
        };
      }

      return null;
    },
  };

  return service;
}

export interface CtxCompactionHost {
  compaction?: CompactionService;
}

export function ensureCtxCompaction(
  ctx: CtxCompactionHost,
  options: CtxCompactionOptions = {},
): CompactionService {
  if (ctx.compaction) return ctx.compaction;
  ctx.compaction = createCtxCompaction(options);
  return ctx.compaction;
}
