/**
 * capability: tool:conversation.session
 *
 * 【能力名】tool:conversation.session
 *
 * 【它做什么】给工具插件一份按会话（conversation）隔离的存储与生命周期句柄：
 *   - 键值读写只落在当前会话，别的会话读不到同一份状态，也不会因为同名键互相覆盖；
 *   - 状态跨回合存活（工具调用 → 回合结束 → 下一次工具调用仍在），会话结束或空闲超时后自动释放；
 *   - 提供 onTurnEnd / onDispose 回调与 disposed 标记，插件据此归还探针、串口、调试会话等独占资源，
 *     而不是把释放时机交给进程退出；
 *   - 同时保留的会话数有上限并按最近使用淘汰，长时间运行的进程不会积压无主状态。
 *
 * 【源码里的调用形态】
 *   ctx.tools.register({
 *     name: 'stm32_serial',
 *     async execute(toolCtx, args) {
 *       const session = ctx.conversation.session(conversationIdOf(toolCtx));
 *       session.set('stm32.serial', { path: args.port, baud: 115200 });
 *       const port = session.get<SerialState>('stm32.serial');
 *       session.onTurnEnd(() => port?.close());     // 回合结束归还串口
 *       session.onDispose(() => releaseProbe());    // 会话结束释放探针
 *     },
 *   });
 *
 * 【为什么现有插件面替代不了】AGH 现在只有 ctx.tools.register：注册出来的工具是进程级单例，
 *   execute 拿到的上下文只带参数，不带会话身份，也没有 turn/end 与会话结束的事件面。
 *   插件要实现「同一会话内记住串口 / 探针租约」只能用模块级变量或自建全局 Map：
 *   - 模块级变量会被下一个会话直接复用，A 会话打开的 COM5 在 B 会话里仍显示「已打开」；
 *   - 自建 Map 没有宿主给的会话结束信号，键只增不减，进程内越攒越多；
 *   - 靠参数传会话 id 也不行：宿主不注入，插件没有可信来源，编造的 id 会让两个会话撞进同一份状态。
 *   这三点都不是换一种工具注册写法能解决的，必须由宿主提供会话作用域的存储与生命周期。
 */

export type ConversationSessionListener = (session: ConversationSession) => void | Promise<void>;

export interface ConversationSession {
  /** 会话 id，由宿主在工具调用上下文里注入；插件不得自行编造。 */
  readonly conversationId: string;
  /** 会话首次被取用的时间戳（毫秒）。 */
  readonly createdAt: number;
  /** 最近一次读写/回调的时间戳（毫秒），空闲超时按它计算。 */
  readonly lastTouchedAt: number;
  /** 已释放的会话保留读语义；写入会抛错，避免静默丢数据。 */
  readonly disposed: boolean;

  /** 读一个键；键不存在时返回 fallback；命中后刷新空闲计时。 */
  get<T = unknown>(key: string): T | undefined;
  get<T = unknown>(key: string, fallback: T): T;

  /** 写一个键并返回写入值；已释放的会话写入会抛错。 */
  set<T = unknown>(key: string, value: T): T;

  has(key: string): boolean;
  delete(key: string): boolean;
  keys(): string[];
  clear(): void;

  /** 手动刷新空闲计时：长时间运行的异步任务在回调里调用。 */
  touch(): void;

  /** 注册回合结束回调，返回取消订阅函数。 */
  onTurnEnd(listener: ConversationSessionListener): () => void;
  /** 注册会话释放回调（会话结束、空闲超时、进程退出都会触发），返回取消订阅函数。 */
  onDispose(listener: ConversationSessionListener): () => void;

  /** 由宿主在回合结束时调用；插件只读，不主动调。 */
  endTurn(): void;
}

export interface ConversationSessionOptions {
  /** 空闲多久后释放会话（毫秒）；0 表示不按空闲释放。默认 30 分钟。 */
  idleTimeoutMs?: number;
  /** 清理定时器间隔（毫秒）；0 表示不开定时器，只在访问时惰性清理。 */
  sweepIntervalMs?: number;
  /** 同时保留的会话上限，超出按最近使用淘汰。默认 200。 */
  maxSessions?: number;
  /** 可注入时钟，测试用。 */
  now?: () => number;
  /** 回调抛错时的处理；缺省写到 console.error，不打断其它回调。 */
  onError?: (error: unknown, phase: 'turn-end' | 'dispose') => void;
}
