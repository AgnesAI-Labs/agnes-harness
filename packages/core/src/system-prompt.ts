/**
 * capability: ctx.systemPrompt
 *
 * 能力名：ctx.systemPrompt
 * 它做什么：为 AGH 插件上下文提供 systemPrompt 服务，按唯一名称和 order 管理系统提示段；每次装配时用 agent.session 等上下文求值文本，并按 order 拼接成系统提示。
 * 源码里的调用形态：ctx.effect(() => ctx.systemPrompt.section({ name: 'scoundrel:persona', order: 10250, interpolate: false, text: context => enabled ? PERSONA : '' }), 'dsh-scoundrel: persona section')；section 返回取消注册函数。
 * 为什么现有插件面替代不了：命令、会话投影和客户端槽位只解决操作与展示，只有系统提示装配阶段的服务能让插件按会话状态向模型输入追加命名段落，现有插件面没有等价的提示段注册点。
 *
 * @module @agh/core/system-prompt
 */

export interface SystemPromptAgent {
  session?: unknown
}

export interface SystemPromptAssemblyContext {
  agent?: SystemPromptAgent | null
  [key: string]: unknown
}

export type SystemPromptText =
  | string
  | ((context: SystemPromptAssemblyContext) => string | null | undefined)

export interface SystemPromptSectionOptions {
  name: string
  order?: number
  interpolate?: boolean
  text: SystemPromptText
}

export interface SystemPromptSection {
  readonly name: string
  readonly order: number
  readonly interpolate: boolean
  readonly text: SystemPromptText
}

export interface SystemPromptService {
  section(options: SystemPromptSectionOptions): () => void
  has(name: string): boolean
  get(name: string): SystemPromptSection | undefined
  delete(name: string): boolean
  clear(): void
  render(context?: SystemPromptAssemblyContext): string
  readonly sections: readonly SystemPromptSection[]
  readonly size: number
}

const SECTION_SEPARATOR = String.fromCharCode(10, 10)

function normalizeOrder(order: number | undefined): number {
  return typeof order === 'number' && Number.isFinite(order) ? order : 0
}

function compareSections(left: SystemPromptSection, right: SystemPromptSection): number {
  if (left.order !== right.order) return left.order - right.order
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
}

class SystemPromptServiceImpl implements SystemPromptService {
  private readonly byName = new Map<string, SystemPromptSection>()

  public section(options: SystemPromptSectionOptions): () => void {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('systemPrompt.section: options must be an object')
    }
    const name = typeof options.name === 'string' ? options.name.trim() : ''
    if (name === '') {
      throw new TypeError('systemPrompt.section: name must be a non-empty string')
    }
    if (typeof options.text !== 'string' && typeof options.text !== 'function') {
      throw new TypeError('systemPrompt.section: text must be a string or a function')
    }
    if (this.byName.has(name)) {
      throw new Error(`systemPrompt.section: section '${name}' is already registered`)
    }
    const section: SystemPromptSection = Object.freeze({
      name,
      order: normalizeOrder(options.order),
      interpolate: options.interpolate !== false,
      text: options.text,
    })
    this.byName.set(name, section)
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.byName.get(name) === section) this.byName.delete(name)
    }
  }

  public has(name: string): boolean {
    return this.byName.has(name)
  }

  public get(name: string): SystemPromptSection | undefined {
    return this.byName.get(name)
  }

  public delete(name: string): boolean {
    return this.byName.delete(name)
  }

  public clear(): void {
    this.byName.clear()
  }

  public render(context: SystemPromptAssemblyContext = {}): string {
    const ordered = Array.from(this.byName.values()).sort(compareSections)
    const chunks: string[] = []
    for (const section of ordered) {
      let value: string | null | undefined
      try {
        value = typeof section.text === 'function' ? section.text(context) : section.text
      } catch {
        continue
      }
      if (typeof value !== 'string' || value.trim() === '') continue
      chunks.push(value)
    }
    return chunks.join(SECTION_SEPARATOR)
  }

  public get sections(): readonly SystemPromptSection[] {
    return Object.freeze(Array.from(this.byName.values()).sort(compareSections))
  }

  public get size(): number {
    return this.byName.size
  }
}

export function createSystemPromptService(): SystemPromptService {
  return new SystemPromptServiceImpl()
}

export interface SystemPromptHostContext {
  systemPrompt?: SystemPromptService
  get?: (name: string) => unknown
  provide?: (name: string, value: unknown) => void
  set?: (name: string, value: unknown) => void
  effect?: (callback: () => (() => void) | void, label?: string) => unknown
  [key: string]: unknown
}

export function isSystemPromptService(value: unknown): value is SystemPromptService {
  if (value === null || typeof value !== 'object') return false
  const candidate = value as Partial<SystemPromptService>
  return typeof candidate.section === 'function' && typeof candidate.render === 'function'
}

export function installSystemPrompt(ctx: SystemPromptHostContext): SystemPromptService {
  const current = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : ctx.systemPrompt
  if (isSystemPromptService(current)) return current

  const service = createSystemPromptService()
  if (typeof ctx.provide === 'function') {
    ctx.provide('systemPrompt', service)
  } else if (typeof ctx.set === 'function') {
    ctx.set('systemPrompt', service)
  }

  if (!isSystemPromptService(ctx.systemPrompt)) {
    try {
      Object.defineProperty(ctx, 'systemPrompt', {
        configurable: true,
        enumerable: true,
        writable: false,
        value: service,
      })
    } catch {
      // 只读或代理上下文不允许 defineProperty 时，以 provide/set 暴露的服务为准。
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => service.clear(), 'agh:system-prompt')
  }
  return service
}

export const name = 'system-prompt'
export const inject: string[] = []
export function apply(ctx: SystemPromptHostContext): void {
  installSystemPrompt(ctx)
}
export const plugin = { name, inject, apply }
export default plugin
