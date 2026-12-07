/**
 * capability: ctx.session
 *
 * 能力名: ctx.session
 *
 * 做什么:
 *   向插件暴露当前会话的日志读写面：读取会话快照与消息事件、以 append-only 方式
 *   追加事件（回退标记、插话、自定义事件）、订阅会话投影变化，并枚举可用会话。
 *   回退类插件依赖它把「空消息标记」写进当前会话日志，而不是另建会话。
 *
 * 源码里的调用形态:
 *   ctx.session.current()             // 当前会话快照 { id, events }
 *   ctx.session.append([ { type: 'rewind.marker', payload } ])
 *   ctx.session.subscribe(snapshot => { ... })   // 返回 dispose
 *   ctx.session.list()
 *
 * 为什么现有插件面替代不了:
 *   现有插件面只给出只读的会话视图（渲染层拿到的消息列表），既没有 append 通道，
 *   也没有「写后重放」的一致性保证；插件若靠 DOM 或 UI 状态侧写，日志不会被持久化，
 *   重开窗口即丢失，且无法参与 DSH 的日志重放/压缩/续接检查。
 */

export const capability = 'ctx.session' as const

export const summary =
  '解决插件无法在当前会话日志上追加回退标记、也无法订阅会话投影变化的问题，增加会话事件追加、消息读取与变更订阅的能力。'

export interface SessionEvent {
  readonly type: string
  readonly seq?: number
  readonly at?: number
  readonly payload?: unknown
}

export interface SessionSnapshot {
  readonly id: string
  readonly events: readonly SessionEvent[]
}

export interface SessionSummary {
  readonly id: string
  readonly title?: string
  readonly updatedAt?: number
}

export interface SessionAppendOptions {
  /** 乐观并发：调用方认为日志尾部仍是该 seq，否则拒绝追加。 */
  readonly expectTailSeq?: number
}

/** 内核提供的会话持久层；能力层只做面向插件的收敛视图。 */
export interface SessionStore {
  load(id: string): Promise<SessionSnapshot>
  append(
    id: string,
    events: readonly SessionEvent[],
    options?: SessionAppendOptions,
  ): Promise<SessionSnapshot>
  list(): Promise<readonly SessionSummary[]>
}

export interface SessionService {
  currentId(): string | undefined
  current(): SessionSnapshot | undefined
  append(
    events: readonly SessionEvent[],
    options?: SessionAppendOptions,
  ): Promise<SessionSnapshot>
  subscribe(listener: (snapshot: SessionSnapshot) => void): () => void
  list(): Promise<readonly SessionSummary[]>
}

export class NoActiveSessionError extends Error {
  constructor() {
    super('ctx.session: no active session')
    this.name = 'NoActiveSessionError'
  }
}

export function createSessionService(
  store: SessionStore,
  getCurrentId: () => string | undefined,
): SessionService {
  let snapshot: SessionSnapshot | undefined
  const listeners = new Set<(snapshot: SessionSnapshot) => void>()

  const publish = (next: SessionSnapshot): void => {
    snapshot = next
    for (const listener of [...listeners]) {
      try {
        listener(next)
      } catch {
        // 单个订阅者失败不影响其它订阅者与日志写入。
      }
    }
  }

  const requireId = (): string => {
    const id = getCurrentId()
    if (!id) throw new NoActiveSessionError()
    return id
  }

  return {
    currentId: () => getCurrentId(),

    current: () => snapshot,

    async append(events, options) {
      const id = requireId()
      const next = await store.append(id, events, options)
      publish(next)
      return next
    },

    subscribe(listener) {
      listeners.add(listener)
      if (snapshot) listener(snapshot)
      return () => {
        listeners.delete(listener)
      }
    },

    async list() {
      return store.list()
    },
  }
}

/** 会话切换时由内核调用，重新加载并广播快照。 */
export async function refreshSessionService(
  service: SessionService,
  store: SessionStore,
): Promise<void> {
  const id = service.currentId()
  if (!id) return
  await store.load(id)
}
