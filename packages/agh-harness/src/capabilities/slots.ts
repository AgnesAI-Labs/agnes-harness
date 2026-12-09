/**
 * capability: ctx.slots
 *
 * 能力名: ctx.slots
 *
 * 做什么:
 *   声明具名 UI 插槽（如对话行操作区、输入框、设置页卡片位）并暴露给插件；
 *   插件按插槽名注入渲染贡献，带排序与 id，宿主组件按序渲染；贡献可随时撤销。
 *   每条用户消息旁的 ↶ 回退按钮就挂在行操作插槽上。
 *
 * 源码里的调用形态:
 *   ctx.slots.declare('conversation.row.actions')
 *   const off = ctx.slots.inject('conversation.row.actions', {
 *     id: 'rewind.button', order: 10, render: props => <RewindButton {...props} />,
 *   })
 *   ctx.slots.contributions('conversation.row.actions')   // 宿主渲染用
 *
 * 为什么现有插件面替代不了:
 *   现有插件面只给整页/设置卡片级挂载，行级 action 行没有稳定标识与渲染宿主，
 *   插件只能靠 DOM 选择器旁挂节点：滚动重建即丢、与虚拟列表冲突、无法参与排序，
 *   也无法在卸载时清理，属于不可维护的界面 hack。
 */

export const capability = 'ctx.slots' as const

export const summary =
  '解决插件无法在对话行操作区、输入框等位置挂载 UI 的问题，增加具名插槽声明、贡献注入、排序与渲染宿主的能力。'

export interface SlotProps {
  readonly sessionId?: string
  readonly messageId?: string
  readonly [key: string]: unknown
}

export interface SlotContribution<P extends SlotProps = SlotProps> {
  readonly id: string
  readonly order?: number
  readonly render: (props: P) => unknown
}

export interface SlotDeclaration {
  readonly name: string
  readonly description?: string
}

export interface SlotsService {
  declare(name: string, description?: string): () => void
  known(): readonly SlotDeclaration[]
  has(name: string): boolean
  inject<P extends SlotProps>(slot: string, contribution: SlotContribution<P>): () => void
  contributions(slot: string): readonly SlotContribution[]
}

export class UnknownSlotError extends Error {
  constructor(readonly slot: string) {
    super(`ctx.slots: slot not declared: ${slot}`)
    this.name = 'UnknownSlotError'
  }
}

export function createSlotsService(): SlotsService {
  const declared = new Map<string, SlotDeclaration>()
  const pending = new Map<string, SlotContribution[]>()

  const bucket = (slot: string): SlotContribution[] => {
    const existing = pending.get(slot)
    if (existing) return existing
    const created: SlotContribution[] = []
    pending.set(slot, created)
    return created
  }

  return {
    declare(name, description) {
      declared.set(name, { name, description })
      return () => {
        declared.delete(name)
        pending.delete(name)
      }
    },

    known() {
      return [...declared.values()]
    },

    has(name) {
      return declared.has(name)
    },

    inject(slot, contribution) {
      if (!declared.has(slot)) throw new UnknownSlotError(slot)
      const list = bucket(slot)
      const entry = contribution as SlotContribution
      list.push(entry)
      list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      return () => {
        const current = pending.get(slot)
        if (!current) return
        const index = current.indexOf(entry)
        if (index >= 0) current.splice(index, 1)
      }
    },

    contributions(slot) {
      if (!declared.has(slot)) throw new UnknownSlotError(slot)
      return [...bucket(slot)]
    },
  }
}
