/**
 * capability: tool:conversation.chat.turnTail
 *
 * 能力名：tool:conversation.chat.turnTail
 *
 * 它做什么：允许插件在某个会话的回合尾部追加一条用户消息，作为已发前缀之后的新内容投递。
 * 支持两种投递模式（进入回合时一次 / 每次模型步都追加），支持幂等键去重，支持撤销尚未投递的
 * 追加项。典型用途是把一份只讲一次的完整指引从 system 段搬到尾部，避免每步重发。
 *
 * 源码里的调用形态：
 *   const handle = ctx.conversation.chat.turnTail({
 *     sessionId,
 *     text: '进入计划模式：只读探索……',
 *     mode: 'once',
 *     idem: 'plan-mode-enter',
 *   })
 *   // 需要撤回时
 *   handle.revoke()
 *
 *   宿主在每步装配完成后调用 ctx['conversation.chat.turnTail'].drain(sessionId) 取走待投递项。
 *
 * 为什么现有插件面替代不了：现有插件面只能改 system prompt 段或工具描述，两者都位于请求前缀，
 * 一旦变动就让整份前缀缓存归零，且变长后每一步都要重发；消息 API 只在宿主内部拥有，不向插件
 * 开放追加尾部用户消息的入口。因此在「不破坏已发前缀」的前提下投递一次性指引这件事，
 * 现有能力面表达不出来。
 */

export type TurnTailMode = 'once' | 'every-step'

export interface TurnTailAppend {
  /** 目标会话 */
  sessionId: string
  /** 追加的文本内容 */
  text: string
  /** 投递模式，默认 once */
  mode?: TurnTailMode
  /** 幂等键：同一会话下同键只生效一次，重复追加被静默忽略 */
  idem?: string
}

export interface TurnTailHandle {
  readonly id: string
  /** 撤销这条追加项；已投递的不会再收回，但不会在后续步重复投递 */
  revoke(): void
}

export interface TurnTailEntry {
  id: string
  text: string
  mode: TurnTailMode
  idem?: string
  delivered: boolean
}

export class ConversationChatTurnTailService {
  static readonly name = 'conversation.chat.turnTail'

  private readonly entries = new Map<string, TurnTailEntry[]>()
  private readonly idemKeys = new Set<string>()
  private seq = 0

  /** 往回合尾部追加一条消息 */
  append(input: TurnTailAppend): TurnTailHandle {
    const mode: TurnTailMode = input.mode ?? 'once'
    if (input.idem) {
      const key = input.sessionId + '\u0000' + input.idem
      if (this.idemKeys.has(key)) {
        // 幂等命中：返回一个空操作句柄，调用方无需分支
        return { id: input.idem, revoke() {} }
      }
      this.idemKeys.add(key)
    }

    const entry: TurnTailEntry = {
      id: 'tail-' + ++this.seq,
      text: input.text,
      mode,
      idem: input.idem,
      delivered: false,
    }
    const list = this.entries.get(input.sessionId) ?? []
    list.push(entry)
    this.entries.set(input.sessionId, list)

    return {
      id: entry.id,
      revoke: () => this.remove(input.sessionId, entry.id),
    }
  }

  /** 宿主取走本步要投递的文本，按顺序返回；once 投递后出队，every-step 保留 */
  drain(sessionId: string): string[] {
    const list = this.entries.get(sessionId)
    if (!list || list.length === 0) return []

    const out: string[] = []
    const keep: TurnTailEntry[] = []
    for (const entry of list) {
      out.push(entry.text)
      entry.delivered = true
      if (entry.mode === 'every-step') keep.push(entry)
      else if (entry.idem) this.idemKeys.delete(sessionId + '\u0000' + entry.idem)
    }
    if (keep.length === 0) this.entries.delete(sessionId)
    else this.entries.set(sessionId, keep)
    return out
  }

  /** 会话结束时清空残留，避免幂等键泄漏 */
  clear(sessionId: string): void {
    const list = this.entries.get(sessionId)
    if (list) {
      for (const entry of list) {
        if (entry.idem) this.idemKeys.delete(sessionId + '\u0000' + entry.idem)
      }
    }
    this.entries.delete(sessionId)
  }

  private remove(sessionId: string, id: string): void {
    const list = this.entries.get(sessionId)
    if (!list) return
    const index = list.findIndex((entry) => entry.id === id)
    if (index === -1) return
    const [entry] = list.splice(index, 1)
    if (entry.idem) this.idemKeys.delete(sessionId + '\u0000' + entry.idem)
    if (list.length === 0) this.entries.delete(sessionId)
  }
}

/** cordis 插件入口：把服务挂到 ctx.conversation.chat.turnTail */
export function apply(ctx: any): void {
  const service = new ConversationChatTurnTailService()
  ctx.set('conversation.chat.turnTail', service)
  ctx.on('conversation/session-disposed', (sessionId: string) => service.clear(sessionId))
  ctx.on('dispose', () => {
    ctx.set('conversation.chat.turnTail', undefined)
  })
}
