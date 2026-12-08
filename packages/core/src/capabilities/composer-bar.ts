/**
 * 能力名：tool:conversation.composer.bar
 *
 * 它做什么：
 *   给会话输入区的那一行（模型选择器旁边、输入框上下的共享工具行）开一个插件可注册的座位：
 *   插件登记条目，宿主把「会话 id / 当前选中的供应商与模型」交给插件，插件返回要画的节点，
 *   点击节点时通过宿主给的 actions 打开自己的浮层或跳到设置页里的某一段。宿主保证：会话一变
 *   就重画；模型不属于本插件时按插件声明的 providerIds 直接不画；条目按 order 排在内建控件之后；
 *   注销立刻生效（不是渲染成 null 留一个点得动却看不见的按钮）。
 *
 * 源码里的调用形态：
 *   export const inject = ['composerBar']
 *   export function apply(ctx) {
 *     ctx.composerBar.register({
 *       id: 'trae-credits',
 *       order: 120,
 *       providerIds: ['trae', 'trae-enterprise', 'trae-global'],
 *       render: (view) => ({
 *         type: 'button',
 *         id: 'trae-credits',
 *         label: 'Trae CN · 1520',
 *         onClick: (actions) => actions.openPanel('credits'),
 *       }),
 *     })
 *   }
 *   宿主侧：const entries = ctx.composerBar.entries({ sessionId, providerId, modelId })
 *
 * 为什么现有插件面替代不了：
 *   - ctx.tools.register 是给模型看的工具，不是给人看的座位，画不到输入区；
 *   - ctx.settings 只能在设置页里画表单，进不了会话；
 *   - 侧边栏那一行是全局的、每个会话都一样的根行，不能按「本会话选的是谁」作用域化，而这块读数
 *     必须只在会话选中的模型属于本插件时出现，否则两个连接件插件会抢同一行，谁都可能被挤掉；
 *   - cordis.patch.yml 是源侧改动，迁出成 AGH 社区包之后没有这一面。
 *   缺了它，插件的余额/积分读数无处安放，插件只能退化成设置页里的一个只读面板。
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'

export const CONVERSATION_COMPOSER_BAR_CAPABILITY = 'tool:conversation.composer.bar' as const

const ITEM_ID_PATTERN = /^[a-z][a-z0-9]*(?:[-._][a-z0-9]+)*$/

export interface ComposerBarSessionView {
  sessionId: string
  /** 当前会话选中的供应商；还没选模型时缺省 */
  providerId?: string
  modelId?: string
}

export interface ComposerBarActions {
  /** 打开插件自己的浮层，panelId 由插件定义 */
  openPanel(panelId: string): void
  /** 跳到设置页里的一段；宿主没有该段时只是不跳，不报错 */
  openSettings(sectionId?: string): void
}

export type ComposerBarNode =
  | { type: 'text'; text: string; title?: string }
  | {
      type: 'button'
      id: string
      label: string
      title?: string
      busy?: boolean
      onClick(actions: ComposerBarActions): void
    }
  | { type: 'group'; children: ComposerBarNode[]; gap?: number }

export interface ComposerBarItem {
  id: string
  /** 越小越靠左；宿主内建控件占 0..90，默认 100 排在内建控件之后 */
  order?: number
  /** 只在会话选中的供应商属于这里时渲染；缺省或空数组表示不限 */
  providerIds?: string[]
  /** 纯函数：每次宿主重画都会调用，禁止在这里发上游请求 */
  render(view: ComposerBarSessionView): ComposerBarNode | null
}

export interface ComposerBarEntry {
  id: string
  order: number
  node: ComposerBarNode
}

export type Unregister = () => void

/**
 * 宿主侧服务：座位注册表 + 每次渲染时的解析。只在宿主进程里存在一份，
 * 插件通过 ctx.composerBar 拿到同一个实例。
 */
export class ConversationComposerBarService extends Service {
  readonly capability = CONVERSATION_COMPOSER_BAR_CAPABILITY

  /** 内建控件占用的最大序号，插件条目默认排在它之后，不被内建控件遮住 */
  static readonly BUILTIN_ORDER_MAX = 90
  static readonly DEFAULT_ORDER = 100

  private readonly items = new Map<string, ComposerBarItem>()
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context) {
    super(ctx, 'composerBar')
  }

  register(item: ComposerBarItem): Unregister {
    const id = item?.id
    if (typeof id !== 'string' || !ITEM_ID_PATTERN.test(id)) {
      throw new TypeError(`composerBar: 非法的条目 id ${JSON.stringify(id)}`)
    }
    if (typeof item.render !== 'function') {
      throw new TypeError(`composerBar: 条目 "${id}" 缺少 render`)
    }
    if (this.items.has(id)) {
      throw new Error(`composerBar: 条目 "${id}" 已经注册过，先 dispose 再重注册`)
    }
    const order = Number.isFinite(item.order)
      ? (item.order as number)
      : ConversationComposerBarService.DEFAULT_ORDER
    this.items.set(id, { ...item, order })
    this.changed()

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (!this.items.has(id)) return
      this.items.delete(id)
      this.changed()
    }
  }

  /**
   * 宿主渲染这一行时调用：先按 providerIds 过滤（会话选中的供应商不属于本插件就不画），
   * 再调用 render，最后按 order、id 排序。render 抛异常的条目被跳过，不让一个插件把整行弄空。
   */
  entries(view: ComposerBarSessionView): ComposerBarEntry[] {
    const entries: ComposerBarEntry[] = []
    for (const item of this.items.values()) {
      if (item.providerIds?.length && (!view.providerId || !item.providerIds.includes(view.providerId))) {
        continue
      }
      let node: ComposerBarNode | null = null
      try {
        node = item.render(view)
      } catch {
        node = null
      }
      if (!node) continue
      entries.push({
        id: item.id,
        order: item.order ?? ConversationComposerBarService.DEFAULT_ORDER,
        node,
      })
    }
    entries.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return entries
  }

  /** 注册/注销时通知宿主立刻重画这一行，不必等下一次会话切换 */
  subscribe(listener: () => void): Unregister {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private changed(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // 监听方的异常不打断注册流程
      }
    }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    composerBar: ConversationComposerBarService
  }
}

/** capability 装载入口；宿主启动时按能力表装载一次 */
export const name = 'capability:conversation-composer-bar'
export const inject: string[] = []

export function apply(ctx: Context): void {
  ctx.plugin(ConversationComposerBarService)
}

export default ConversationComposerBarService
