/**
 * capability: tool:conversation.session
 *
 * 【能力名】tool:conversation.session
 * 【它做什么】会话作用域存储的实现：按 conversationId 建条目、跨回合保留键值、回合结束回调、
 *   释放回调、空闲超时清理与 LRU 淘汰，并在释放时停止自身定时器。
 * 【源码里的调用形态】
 *   const store = new ConversationSessionStore({ idleTimeoutMs: 30 * 60 * 1000 });
 *   const session = store.resolve(toolCtx.conversationId);
 *   session.set('stm32.debug.lease', { pid, since: Date.now() });
 *   store.endTurn(toolCtx.conversationId);   // 回合结束：插件在这里释放探针
 *   store.release(toolCtx.conversationId);   // 会话结束：条目与定时器一并消失
 * 【为什么现有插件面替代不了】ctx.tools.register 只给注册点，不给「回合结束」「会话结束」这两个时刻；
 *   没有宿主提供的 release / sweep 时机，插件自己起的定时器无法随会话消失而停止，租约也就永远不归还。
 */

import type {
  ConversationSession,
  ConversationSessionListener,
  ConversationSessionOptions,
} from './types.js';

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000;
const DEFAULT_MAX_SESSIONS = 200;

interface TimerHandle {
  unref?: () => void;
}

const runtime = globalThis as unknown as {
  setInterval?: (handler: () => void, timeout: number) => TimerHandle;
  clearInterval?: (handle: TimerHandle) => void;
  console?: { error?: (...args: unknown[]) => void };
};

function normaliseDuration(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.floor(value);
}

function assertKey(key: string): string {
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError('tool:conversation.session 的键必须是非空字符串');
  }
  return key;
}

function assertConversationId(conversationId: string): string {
  if (typeof conversationId !== 'string' || conversationId.trim().length === 0) {
    throw new TypeError(
      'tool:conversation.session 需要非空的 conversationId（由宿主在工具调用上下文里注入，插件不要自己编）',
    );
  }
  return conversationId.trim();
}

class Session implements ConversationSession {
  readonly conversationId: string;
  readonly createdAt: number;

  private readonly values = new Map<string, unknown>();
  private readonly turnEndListeners = new Set<ConversationSessionListener>();
  private readonly disposeListeners = new Set<ConversationSessionListener>();
  private readonly clock: () => number;
  private readonly report: (error: unknown, phase: 'turn-end' | 'dispose') => void;
  private touchedAt: number;
  private isDisposed = false;

  constructor(
    conversationId: string,
    clock: () => number,
    onError: ConversationSessionOptions['onError'],
  ) {
    this.conversationId = conversationId;
    this.clock = clock;
    this.createdAt = clock();
    this.touchedAt = this.createdAt;
    this.report = (error, phase) => {
      if (onError) {
        onError(error, phase);
        return;
      }
      runtime.console?.error?.(
        `[tool:conversation.session] ${phase} 回调抛错（会话 ${conversationId}）`,
        error,
      );
    };
  }

  get lastTouchedAt(): number {
    return this.touchedAt;
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  touch(): void {
    this.touchedAt = this.clock();
  }

  get<T = unknown>(key: string): T | undefined;
  get<T = unknown>(key: string, fallback: T): T;
  get<T = unknown>(key: string, fallback?: T): T | undefined {
    assertKey(key);
    this.touch();
    if (this.values.has(key)) {
      return this.values.get(key) as T;
    }
    return fallback;
  }

  set<T = unknown>(key: string, value: T): T {
    assertKey(key);
    if (this.isDisposed) {
      throw new Error(`会话 ${this.conversationId} 已释放，不能再写入键 ${key}`);
    }
    this.values.set(key, value);
    this.touch();
    return value;
  }

  has(key: string): boolean {
    assertKey(key);
    return this.values.has(key);
  }

  delete(key: string): boolean {
    assertKey(key);
    this.touch();
    return this.values.delete(key);
  }

  keys(): string[] {
    return [...this.values.keys()];
  }

  clear(): void {
    this.values.clear();
    this.touch();
  }

  onTurnEnd(listener: ConversationSessionListener): () => void {
    if (this.isDisposed) {
      return () => {};
    }
    this.turnEndListeners.add(listener);
    return () => {
      this.turnEndListeners.delete(listener);
    };
  }

  onDispose(listener: ConversationSessionListener): () => void {
    if (this.isDisposed) {
      this.invoke(listener, 'dispose');
      return () => {};
    }
    this.disposeListeners.add(listener);
    return () => {
      this.disposeListeners.delete(listener);
    };
  }

  endTurn(): void {
    if (this.isDisposed) {
      return;
    }
    this.touch();
    for (const listener of [...this.turnEndListeners]) {
      this.invoke(listener, 'turn-end');
    }
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    for (const listener of [...this.disposeListeners]) {
      this.invoke(listener, 'dispose');
    }
    this.disposeListeners.clear();
    this.turnEndListeners.clear();
    this.values.clear();
    this.touch();
  }

  private invoke(listener: ConversationSessionListener, phase: 'turn-end' | 'dispose'): void {
    try {
      const result = listener(this);
      if (result && typeof (result as Promise<void>).then === 'function') {
        void (result as Promise<void>).catch((error: unknown) => this.report(error, phase));
      }
    } catch (error) {
      this.report(error, phase);
    }
  }
}

export class ConversationSessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly idleTimeoutMs: number;
  private readonly maxSessions: number;
  private readonly clock: () => number;
  private readonly onError: ConversationSessionOptions['onError'];
  private timer: TimerHandle | undefined;
  private isDisposed = false;

  constructor(options: ConversationSessionOptions = {}) {
    this.idleTimeoutMs = normaliseDuration(options.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
    this.maxSessions = Math.max(1, normaliseDuration(options.maxSessions, DEFAULT_MAX_SESSIONS));
    this.clock = options.now ?? (() => Date.now());
    this.onError = options.onError;

    const sweepIntervalMs = options.sweepIntervalMs === undefined
      ? (this.idleTimeoutMs > 0 ? Math.min(this.idleTimeoutMs, DEFAULT_SWEEP_INTERVAL_MS) : 0)
      : normaliseDuration(options.sweepIntervalMs, DEFAULT_SWEEP_INTERVAL_MS);
    if (sweepIntervalMs > 0) {
      this.startTimer(sweepIntervalMs);
    }
  }

  get size(): number {
    return this.sessions.size;
  }

  get conversationIds(): string[] {
    return [...this.sessions.keys()];
  }

  /** 取（必要时创建）一个会话；同一 conversationId 始终拿到同一份状态。 */
  resolve(conversationId: string): ConversationSession {
    if (this.isDisposed) {
      throw new Error('tool:conversation.session 的存储已释放，不能再创建会话');
    }
    const id = assertConversationId(conversationId);
    const existing = this.sessions.get(id);
    if (existing) {
      existing.touch();
      return existing;
    }
    this.sweep();
    this.evictIfNeeded();
    const created = new Session(id, this.clock, this.onError);
    this.sessions.set(id, created);
    return created;
  }

  /** 只读查看，不会创建、也不会刷新空闲计时。 */
  peek(conversationId: string): ConversationSession | undefined {
    return this.sessions.get(conversationId);
  }

  /** 回合结束：按会话触发 onTurnEnd 回调，插件在这里归还探针、串口等独占资源。 */
  endTurn(conversationId: string): void {
    this.sessions.get(conversationId)?.endTurn();
  }

  /** 会话结束：删除条目并触发 onDispose 回调。 */
  release(conversationId: string): boolean {
    const session = this.sessions.get(conversationId);
    if (!session) {
      return false;
    }
    this.sessions.delete(conversationId);
    session.dispose();
    return true;
  }

  /** 清理空闲超时的会话，返回本次释放的 conversationId 列表。 */
  sweep(now: number = this.clock()): string[] {
    if (this.idleTimeoutMs <= 0) {
      return [];
    }
    const released: string[] = [];
    for (const [id, session] of [...this.sessions]) {
      if (now - session.lastTouchedAt >= this.idleTimeoutMs) {
        this.sessions.delete(id);
        session.dispose();
        released.push(id);
      }
    }
    return released;
  }

  /** 宿主卸载插件时调用：停定时器、释放全部会话。 */
  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    this.stopTimer();
    for (const [id, session] of [...this.sessions]) {
      this.sessions.delete(id);
      session.dispose();
    }
  }

  private evictIfNeeded(): void {
    while (this.sessions.size >= this.maxSessions) {
      let oldestId: string | undefined;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [id, session] of this.sessions) {
        if (session.lastTouchedAt < oldestAt) {
          oldestAt = session.lastTouchedAt;
          oldestId = id;
        }
      }
      if (oldestId === undefined) {
        return;
      }
      this.release(oldestId);
    }
  }

  private startTimer(intervalMs: number): void {
    const setIntervalFn = runtime.setInterval;
    if (!setIntervalFn) {
      return;
    }
    const handle = setIntervalFn(() => {
      this.sweep();
    }, intervalMs);
    handle.unref?.();
    this.timer = handle;
  }

  private stopTimer(): void {
    if (this.timer === undefined) {
      return;
    }
    runtime.clearInterval?.(this.timer);
    this.timer = undefined;
  }
}
