/**
 * capability: tool:conversation.composer
 *
 * 能力名：tool:conversation.composer（会话输入区扩展面）。
 *
 * 做什么：允许插件把一条斜杠命令注册成会话输入区（composer）的弹出式选择器。
 * 用户在聊天框敲下命令后，宿主在输入框上方弹出候选窗口，支持过滤、键盘上下选择
 * 与点击选择；选中项立刻回填给插件，由插件决定怎么落到自己的配置上（切换搜索引擎、
 * 切换模型等）。注册项还可在输入区挂一个徽章，显示当前生效值。
 *
 * 源码里的调用形态（dsh-free-search）：
 *   ctx.conversation.composer.register({
 *     id: 'dsh-free-search:engine',
 *     command: '/free-search-engine',
 *     title: { en: 'Search engine', 'zh-CN': '搜索引擎' },
 *     badge: () => currentEngineLabel(),
 *     items: () => listEngines().map((engine) => ({
 *       id: engine.id,
 *       label: engine.label,
 *       description: engine.free ? 'FREE' : 'API KEY',
 *       selected: engine.id === currentEngineId(),
 *     })),
 *     async onPick(item, pick) {
 *       await saveEngine(item.id) // 等效设置页切换 + 保存
 *       pick.close()
 *     },
 *   })
 *   对应 dsh 里「聊天框输入 /free-search-engine → 弹出引擎选择窗口 → 点选即切换」。
 *
 * 为什么现有插件面替代不了：
 *   1. ctx.tools.register 只注册 agent 可调用的服务端工具，不接触会话输入区的事件，
 *      也没法在用户提交之前把一个命令变成一次交互；
 *   2. ctx.settings.plugin.item 承载的是「已保存配置」的渲染，没有候选列表、
 *      键盘导航、选中回填和输入区徽章这些会话内的瞬时 UI；
 *   3. 侧栏 / 面板属于页面级 UI，与「边打字边选」的会话生命周期不在同一层。
 */

export const CAPABILITY = 'tool:conversation.composer' as const

export type ComposerLocale = 'en' | 'zh-CN'
export type ComposerText = string | Partial<Record<ComposerLocale, string>>

export function resolveComposerText(text: ComposerText | undefined, locale: ComposerLocale = 'en'): string {
  if (!text) return ''
  if (typeof text === 'string') return text
  return text[locale] ?? text.en ?? Object.values(text)[0] ?? ''
}

export interface ComposerPickerItem {
  /** 稳定 id，在同一个注册项内唯一。 */
  id: string
  label: string
  /** 次要说明，通常是费用档、额度或引擎来源。 */
  description?: string
  /** 右侧小徽章，例如 FREE / API KEY。 */
  badge?: string
  disabled?: boolean
  selected?: boolean
}

export interface ComposerPick {
  /** 本次选择所属的命令（已归一化，带前导斜杠）。 */
  readonly command: string
  readonly signal?: AbortSignal
  /** 关闭选择器，回到普通输入状态。 */
  close(): void
  /** 用一段文本替换输入框内容（例如回填带参数的命令）。 */
  setInput(text: string): void
}

export interface ComposerPicker {
  title: ComposerText
  placeholder?: ComposerText
  emptyText?: ComposerText
  items(input: { query: string; signal?: AbortSignal }): readonly ComposerPickerItem[] | Promise<readonly ComposerPickerItem[]>
  onPick(item: ComposerPickerItem, pick: ComposerPick): void | Promise<void>
  onCancel?(): void
}

export interface ComposerContribution {
  id: string
  /** 触发命令，可带或不带前导斜杠，内部统一转小写。 */
  command: string
  aliases?: readonly string[]
  description?: ComposerText
  /** 数字大的优先；同一命令被多个注册项占用时决定谁接管。 */
  priority?: number
  /** 输入区徽章文案，返回空串或 undefined 则不显示。 */
  badge?: () => string | undefined
  picker: ComposerPicker
}

export interface ComposerCommandMatch {
  contribution: ComposerContribution
  query: string
}

export interface ComposerOpenResult extends ComposerCommandMatch {
  title: string
  placeholder: string
  emptyText: string
  items: ComposerPickerItem[]
}

export class ComposerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ComposerError'
  }
}

export class ComposerRegistry {
  private readonly contributions = new Map<string, ComposerContribution>()
  private readonly listeners = new Set<() => void>()

  register(contribution: ComposerContribution): () => void {
    const normalized = normalizeContribution(contribution)
    if (this.contributions.has(normalized.id)) {
      throw new ComposerError('composer contribution already registered: ' + normalized.id)
    }
    this.contributions.set(normalized.id, normalized)
    this.emit()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.contributions.get(normalized.id) === normalized) {
        this.contributions.delete(normalized.id)
        this.emit()
      }
    }
  }

  get(id: string): ComposerContribution | undefined {
    return this.contributions.get(id)
  }

  list(): ComposerContribution[] {
    return [...this.contributions.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  /** 把输入框文本解析成「命中哪个注册项 + 命令后面的查询词」。 */
  match(input: string): ComposerCommandMatch | undefined {
    const text = input.trimStart()
    if (!text.startsWith('/')) return undefined
    const gap = text.search(/\s/)
    const name = (gap === -1 ? text : text.slice(0, gap)).toLowerCase()
    const query = gap === -1 ? '' : text.slice(gap + 1).trim()
    const candidates = this.list()
      .filter((item) => item.command === name || item.aliases?.includes(name))
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
    const contribution = candidates[0]
    return contribution ? { contribution, query } : undefined
  }

  async open(input: string, options: { signal?: AbortSignal; locale?: ComposerLocale } = {}): Promise<ComposerOpenResult | undefined> {
    const match = this.match(input)
    if (!match) return undefined
    const locale = options.locale ?? 'en'
    const picker = match.contribution.picker
    return {
      ...match,
      title: resolveComposerText(picker.title, locale),
      placeholder: resolveComposerText(picker.placeholder, locale) || resolveComposerText(picker.title, locale),
      emptyText: resolveComposerText(picker.emptyText, locale) || (locale === 'zh-CN' ? '没有匹配项' : 'No matches'),
      items: await this.items(match, options.signal),
    }
  }

  async items(match: ComposerCommandMatch, signal?: AbortSignal): Promise<ComposerPickerItem[]> {
    const raw = await match.contribution.picker.items({ query: match.query, signal })
    const seen = new Set<string>()
    const items: ComposerPickerItem[] = []
    for (const entry of raw ?? []) {
      if (!entry || !entry.id || seen.has(entry.id)) continue
      seen.add(entry.id)
      items.push({ ...entry })
    }
    return items.sort((a, b) => rankItem(a) - rankItem(b))
  }

  async pick(match: ComposerCommandMatch, itemId: string, pick: ComposerPick): Promise<boolean> {
    const items = await this.items(match, pick.signal)
    const item = items.find((entry) => entry.id === itemId)
    if (!item || item.disabled) return false
    await match.contribution.picker.onPick(item, pick)
    return true
  }

  cancel(match: ComposerCommandMatch): void {
    match.contribution.picker.onCancel?.()
  }

  badges(): Array<{ id: string; text: string }> {
    const out: Array<{ id: string; text: string }> = []
    for (const contribution of this.list()) {
      const text = contribution.badge?.()
      if (text) out.push({ id: contribution.id, text })
    }
    return out
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // 单个订阅者报错不影响其它订阅者（UI 重绘失败不该阻断注册 / 注销）。
      }
    }
  }
}

function rankItem(item: ComposerPickerItem): number {
  if (item.disabled) return 2
  return item.selected ? 0 : 1
}

function normalizeCommand(command: string): string {
  const trimmed = String(command ?? '').trim().toLowerCase()
  if (!trimmed) throw new ComposerError('composer command must not be empty')
  return trimmed.startsWith('/') ? trimmed : '/' + trimmed
}

function normalizeContribution(contribution: ComposerContribution): ComposerContribution {
  if (!contribution || !contribution.id) throw new ComposerError('composer contribution requires an id')
  const command = normalizeCommand(contribution.command)
  const aliases = (contribution.aliases ?? []).map(normalizeCommand).filter((alias) => alias !== command)
  if (typeof contribution.picker?.items !== 'function') {
    throw new ComposerError('composer contribution requires picker.items(): ' + contribution.id)
  }
  if (typeof contribution.picker?.onPick !== 'function') {
    throw new ComposerError('composer contribution requires picker.onPick(): ' + contribution.id)
  }
  return { ...contribution, command, aliases, priority: contribution.priority ?? 0 }
}
