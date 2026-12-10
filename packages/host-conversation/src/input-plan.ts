/**
 * capability: tool:conversation.input.plan
 *
 * 能力名：tool:conversation.input.plan
 *
 * 它做什么：把一次对话请求的输入装配结果暴露成可读可改的「计划对象」。宿主在渲染 system prompt
 * 之前装配出分段清单（persona、plan-mode、team:policy、工具说明等），本能力让插件在请求发送前
 * 按段身份读取、替换、删除、重排这些段，并决定某段是随 system prompt 每步重发，还是作为尾部
 * 用户消息只投递一次。
 *
 * 源码里的调用形态：
 *   // 插件侧注册钩子（cordis 插件 apply 内）
 *   ctx.conversation.input.plan((plan) => {
 *     const section = planUtil.get(plan, 'plan-mode')
 *     if (section) section.placement = 'tail'
 *     return plan
 *   })
 *
 *   // 宿主侧装配完成后、请求发出前调用
 *   const plan = await ctx['conversation.input.plan'].compose(buildPlan(session))
 *
 * 为什么现有插件面替代不了：现有插件面里的 system-prompt/assemble 事件只交出拼好的整段文本，
 * 拿不到分段的身份与顺序，任何改动都会让已发前缀整体失效；clientModules 侧只提供 UI 插槽与
 * 设置面板，不参与请求装配。二者都无法在「分段已成型、请求尚未发送」这个时点按段介入，
 * 也无法表达「这段改走尾部、不要每步重发」这一语义，因此需要新增本能力面。
 */

export interface InputPlanSection {
  /** 段的稳定身份，例如 'persona'、'plan-mode'、'team:policy' */
  id: string
  /** 排序权重，数值小的排在前；同权重保持装配顺序 */
  order: number
  /** 段的纯文本内容 */
  text: string
  /** system：随 system prompt 每步重发；tail：作为尾部用户消息投递 */
  placement: 'system' | 'tail'
  /** 该段是否进入本轮装配；false 表示被显式摘除，但仍在计划里留痕便于审计 */
  enabled: boolean
}

export interface InputPlanTail {
  /** 尾部追加的文本 */
  text: string
  /** once：进入本回合时投递一次；every-step：每次模型步都追加 */
  mode: 'once' | 'every-step'
}

export interface InputPlan {
  sessionId: string
  /** 回合序号，从 0 开始 */
  turn: number
  /** 分段清单 */
  sections: InputPlanSection[]
  /** 尾部追加消息，按投递顺序 */
  tail: InputPlanTail[]
}

export type InputPlanHook = (plan: InputPlan) => InputPlan | void | Promise<InputPlan | void>

/** 段级小工具，避免每个调用方重复手写 find/filter */
export const planUtil = {
  get(plan: InputPlan, id: string): InputPlanSection | undefined {
    return plan.sections.find((section) => section.id === id)
  },

  remove(plan: InputPlan, id: string): void {
    plan.sections = plan.sections.filter((section) => section.id !== id)
  },

  upsert(plan: InputPlan, section: InputPlanSection): void {
    const index = plan.sections.findIndex((item) => item.id === section.id)
    if (index === -1) plan.sections.push(section)
    else plan.sections[index] = section
  },

  /** 稳定排序 + 丢弃空段，保证同一批钩子跑完后的结果可复现 */
  normalize(plan: InputPlan): InputPlan {
    const sections = plan.sections
      .filter((section) => section.enabled && section.text.length > 0)
      .slice()
      .sort((a, b) => a.order - b.order)
    return { ...plan, sections }
  },
}

export class ConversationInputPlanService {
  static readonly name = 'conversation.input.plan'

  private hooks: InputPlanHook[] = []

  /** 注册一个装配钩子，返回撤销函数 */
  plan(hook: InputPlanHook): () => void {
    this.hooks.push(hook)
    return () => {
      const index = this.hooks.indexOf(hook)
      if (index !== -1) this.hooks.splice(index, 1)
    }
  }

  /** 顺序执行钩子并把结果归一化；单个钩子抛错只跳过该钩子，不中断整次装配 */
  async compose(plan: InputPlan): Promise<InputPlan> {
    let current = plan
    for (const hook of this.hooks.slice()) {
      try {
        const next = await hook(current)
        if (next) current = next
      } catch {
        // 钩子失败时保留上一版计划，装配继续
      }
    }
    return planUtil.normalize(current)
  }
}

/** cordis 插件入口：挂上服务，卸载时摘掉 */
export function apply(ctx: any): void {
  const service = new ConversationInputPlanService()
  ctx.set('conversation.input.plan', service)
  ctx.on('dispose', () => {
    ctx.set('conversation.input.plan', undefined)
  })
}
