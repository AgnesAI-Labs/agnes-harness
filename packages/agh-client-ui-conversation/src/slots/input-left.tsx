import { Component, useSyncExternalStore } from 'react'
import type { ErrorInfo, ReactNode } from 'react'

/**
 * @capability tool:conversation.input.left
 *
 * 能力名：tool:conversation.input.left —— 会话输入区左侧插槽。
 *
 * 它做什么：在会话输入框（composer）左侧声明一个有序、可插拔的 UI 插槽。客户端插件注册常驻
 * 控件（语音插件的麦克风按钮即是其一），宿主负责排序、按会话渲染、热重载替换和卸载清理，并把
 * 当前会话上下文交给控件。
 *
 * 源码里的调用形态：
 *   // 插件客户端（迁入 AGH 后的客户端入口）
 *   ctx.slots.register('conversation.input.left', {
 *     id: 'talk.mic',
 *     order: 40,
 *     title: 'Talk',
 *     render: ({ sessionId }) => <TalkMicButton sessionId={sessionId} />,
 *   })
 *   // 宿主会话输入区
 *   <ConversationInputLeftHost slot={conversationInputLeft} context={{ sessionId: session.id }} />
 *
 * 为什么现有插件面替代不了：现有插件面只有 ctx.tools.register（给模型用的工具）和 ctx.provide
 * （服务键），没有把 UI 挂到会话输入框这一具体位置的注册面。用工具或命令模拟只能产出文本，无法
 * 在输入框旁常驻按钮，也拿不到当前会话 id 与 composer 的禁用态。
 */

export const CONVERSATION_INPUT_LEFT = 'conversation.input.left' as const

export interface ConversationInputLeftContext {
  /** 当前会话 id；新会话尚未落盘时为空。 */
  readonly sessionId?: string
  /** composer 是否处于禁用态（例如会话正在运行）。 */
  readonly disabled?: boolean
}

export interface ConversationInputLeftEntry {
  /** 稳定 id，用于热重载替换与去重。 */
  readonly id: string
  /** 升序排列，缺省排最后。 */
  readonly order?: number
  /** 原生 title 提示。 */
  readonly title?: string
  /** 返回 false 时该控件本次不渲染。 */
  readonly when?: (context: ConversationInputLeftContext) => boolean
  readonly render: (context: ConversationInputLeftContext) => ReactNode
}

export interface ConversationInputLeftSlot {
  readonly key: typeof CONVERSATION_INPUT_LEFT
  readonly kind: 'list'
  register(entry: ConversationInputLeftEntry): () => void
  list(): readonly ConversationInputLeftEntry[]
  subscribe(listener: () => void): () => void
}

const DEFAULT_ORDER = 1000
const EMPTY: readonly ConversationInputLeftEntry[] = Object.freeze([])

export function createConversationInputLeftSlot(): ConversationInputLeftSlot {
  const entries = new Map<string, ConversationInputLeftEntry>()
  const listeners = new Set<() => void>()
  let snapshot: readonly ConversationInputLeftEntry[] = EMPTY

  const publish = () => {
    snapshot = Object.freeze(
      [...entries.values()].sort((a, b) => {
        const ao = a.order ?? DEFAULT_ORDER
        const bo = b.order ?? DEFAULT_ORDER
        if (ao !== bo) return ao - bo
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      }),
    )
    for (const listener of listeners) listener()
  }

  return {
    key: CONVERSATION_INPUT_LEFT,
    kind: 'list',
    register(entry) {
      if (typeof entry.id !== 'string' || entry.id.length === 0) {
        throw new Error(`[${CONVERSATION_INPUT_LEFT}] slot entry id must not be empty`)
      }
      if (typeof entry.render !== 'function') {
        throw new Error(`[${CONVERSATION_INPUT_LEFT}] slot entry "${entry.id}" must provide render(context)`)
      }
      const previous = entries.get(entry.id)
      entries.set(entry.id, entry)
      publish()
      return () => {
        if (entries.get(entry.id) !== entry) return
        if (previous === undefined) entries.delete(entry.id)
        else entries.set(entry.id, previous)
        publish()
      }
    },
    list: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

interface BoundaryProps {
  readonly entryId: string
  readonly children: ReactNode
}

interface BoundaryState {
  readonly failed: boolean
}

class SlotErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false }

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(`[${CONVERSATION_INPUT_LEFT}] slot entry "${this.props.entryId}" crashed`, error, info.componentStack)
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

export interface ConversationInputLeftHostProps {
  slot: ConversationInputLeftSlot
  context?: ConversationInputLeftContext
}

/** 会话输入区左侧插槽宿主：按 order 渲染已注册控件，单个控件崩溃不影响 composer。 */
export function ConversationInputLeftHost({ slot, context }: ConversationInputLeftHostProps) {
  const entries = useSyncExternalStore(slot.subscribe, slot.list, slot.list)
  const resolved: ConversationInputLeftContext = context ?? {}
  const visible = entries.filter((entry) => entry.when?.(resolved) ?? true)
  if (visible.length === 0) return null
  return (
    <span className="agh-composer__input-left" data-slot={CONVERSATION_INPUT_LEFT}>
      {visible.map((entry) => (
        <span key={entry.id} className="agh-composer__input-left-item" data-slot-entry={entry.id} title={entry.title}>
          <SlotErrorBoundary entryId={entry.id}>{entry.render(resolved)}</SlotErrorBoundary>
        </span>
      ))}
    </span>
  )
}
