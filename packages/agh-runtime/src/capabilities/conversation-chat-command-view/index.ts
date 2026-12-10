/**
 * capability: tool:conversation.chat.commandview
 *
 * 1. 能力名：tool:conversation.chat.commandview
 * 2. 它做什么：让插件给某个对话命令注册一块自定义视图，宿主在用户输入该命令时把视图渲染到对话流里（输入框上方的字幕条、消息内联卡片或独立面板），并把会话 id、命令后的原始输入、投递与关闭回调交给插件；插件卸载或会话切换时回收视图。
 * 3. 源码里的调用形态：dsh-xiaomi-tts 通过 ctx.conversation.chat.commandview({ command: 'director', owner, slot: 'above-composer', render }) 注册 /director 与输入框上方的字幕/响应球挂载位——src/client/conversation/read-aloud.tsx、reading-caption-bar.tsx 决定挂什么，src/client/conversation/session-playback-observer.tsx 按会话驱动，录音棚面板则在同一挂载点里编排剧本。
 * 4. 为什么现有插件面替代不了：ctx.tools.register 只把能力注册成模型工具，模型可以调用 /director 背后的工具，但对话流里依然只有纯文本消息，出不来面板；clientModules.callService 是数据通道，返回值可序列化、无法承载渲染节点；settings.section 只往设置页挂分区，挂不到对话流。缺这一层，插件装进 AGH 后 /director 只剩一段文本回执，字幕条与录音棚交互全部丢失。
 */

import { Service, type Context } from '@deepseek-ai/cordis'

export const name = 'agh-conversation-chat-command-view'

export type LocalizedText = string | Readonly<Record<string, string>>

export type CommandViewSlot = 'above-composer' | 'inline-message' | 'panel'

export interface CommandViewProps {
  sessionId: string
  /** 命令名之后的原始输入，例如 /director 后面的文章或剧本名 */
  input: string
  locale: string
  slot: CommandViewSlot
  /** 把插件生成的文本或卡片重新投递到对话流 */
  submit: (content: unknown) => void
  /** 收起视图，例如录音棚面板关闭 */
  close: () => void
  /** 视图卸载或会话切走时触发 */
  signal: AbortSignal
}

export interface CommandViewDefinition {
  /** 命令名，不含斜杠，例如 director */
  command: string
  /** 归属插件包名，用于权限校验与卸载回收 */
  owner: string
  title?: LocalizedText
  slot?: CommandViewSlot
  order?: number
  /** 命中条件，缺省为该命令完全匹配 */
  match?: (input: { command: string; text: string }) => boolean
  render: (props: CommandViewProps) => unknown
}

export interface CommandViewSummary {
  command: string
  owner: string
  title: string
  slot: CommandViewSlot
  order: number
}

const COMMAND = /^[a-z][a-z0-9-]*$/

export class ConversationService extends Service {
  private readonly views = new Map<string, CommandViewDefinition>()
  private readonly listeners = new Set<() => void>()

  /** ctx.conversation.chat.commandview 的挂载点。 */
  readonly chat = {
    commandview: (definition: CommandViewDefinition): (() => void) => this.commandview(definition),
    resolve: (command: string, text = ''): CommandViewDefinition | undefined => this.resolve(command, text),
    list: (locale = 'zh-CN'): CommandViewSummary[] => this.list(locale),
    subscribe: (listener: () => void): (() => void) => this.subscribe(listener),
  }

  constructor(ctx: Context) {
    super(ctx, 'conversation')
  }

  /** 注册命令视图；返回的函数在卸载或热重载时摘掉视图。 */
  commandview(definition: CommandViewDefinition): () => void {
    const command = typeof definition?.command === 'string' ? definition.command.trim().toLowerCase() : ''
    if (!COMMAND.test(command)) {
      throw new Error(`conversation.chat.commandview: 命令名非法 ${JSON.stringify(definition?.command)}`)
    }
    if (typeof definition.owner !== 'string' || definition.owner.trim().length === 0) {
      throw new Error(`conversation.chat.commandview: ${command} 缺少 owner`)
    }
    if (typeof definition.render !== 'function') {
      throw new Error(`conversation.chat.commandview: ${command} 缺少 render`)
    }
    const existing = this.views.get(command)
    if (existing !== undefined) {
      throw new Error(`conversation.chat.commandview: /${command} 已被 ${existing.owner} 注册`)
    }
    this.views.set(command, { ...definition, command })
    this.notify()
    const dispose = (): void => {
      if (this.views.get(command) === undefined) return
      if (this.views.get(command)?.owner !== definition.owner) return
      this.views.delete(command)
      this.notify()
    }
    this.ctx.on('dispose', dispose)
    return dispose
  }

  /** 命中某个命令的视图；没有 match 时视为完全匹配。 */
  resolve(command: string, text = ''): CommandViewDefinition | undefined {
    const definition = this.views.get(command.trim().toLowerCase())
    if (definition === undefined) return undefined
    if (definition.match === undefined) return definition
    return definition.match({ command: definition.command, text }) ? definition : undefined
  }

  list(locale = 'zh-CN'): CommandViewSummary[] {
    const summaries: CommandViewSummary[] = []
    for (const definition of this.views.values()) {
      summaries.push({
        command: definition.command,
        owner: definition.owner,
        title: definition.title === undefined ? definition.command : pick(definition.title, locale),
        slot: definition.slot ?? 'above-composer',
        order: definition.order ?? 100,
      })
    }
    return summaries.sort((left, right) => left.order - right.order || left.command.localeCompare(right.command))
  }

  /** 插件卸载时按包名回收它注册的命令视图。 */
  disposeOwner(owner: string): void {
    for (const [command, definition] of [...this.views]) {
      if (definition.owner === owner) this.views.delete(command)
    }
    this.notify()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    conversation: ConversationService
  }
}

export function apply(ctx: Context): void {
  ctx.plugin(ConversationService)
}

function pick(text: LocalizedText, locale: string): string {
  if (typeof text === 'string') return text
  const language = locale.split('-')[0] ?? locale
  return text[locale] ?? text[language] ?? text['zh-CN'] ?? text.en ?? Object.values(text)[0] ?? ''
}
