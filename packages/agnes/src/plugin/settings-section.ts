/**
 * capability: tool:settings.section
 *
 * 能力名：tool:settings.section —— 插件向宿主设置页注册一个具名分区的插槽能力。
 *
 * 它做什么：插件在 apply(ctx) 里调用 ctx.slots.inject('settings.section', factory)，宿主收下
 * factory 返回的分区描述（id / name / title / order / render），设置页渲染时按 order 升序
 * 逐个挂载；返回的 dispose 函数注销单个分区。插件卸载时插槽随 ctx 一起回收，不留悬挂分区。
 *
 * 源码里的调用形态：
 *   settingsSectionDispose = ctx.slots.inject('settings.section', function () {
 *     return { name: 'settings.section', id: 'sage-mem', title: ..., render() { ... } }
 *   })
 * 插件以返回值是否可调用判断注册是否成功；宿主没有设置面时这里抛错，由插件 try/catch 兜住。
 *
 * 为什么现有插件面替代不了：ctx.tools.register 的产物进的是工具表，设置页不会遍历工具表
 * 渲染分区；agnes.plugins[].export + apply(ctx) 也只给出工具、事件这些面。缺了这条面，
 * 记忆管理页只能降级成一次工具调用，用户在设置页永远看不到入口。
 *
 * 本文件与同目录的插件面模块并列，只补 settings.section 这一条面，不改动既有工具面。
 */

export const SETTINGS_SECTION_SLOT = 'settings.section' as const

export type SettingsSectionSlotName = typeof SETTINGS_SECTION_SLOT

export interface LocalizedText {
  en: string
  'zh-CN'?: string
}

export type SettingsSectionNode =
  | string
  | null
  | { type: string; props?: Record<string, unknown>; children?: SettingsSectionNode[] }

export interface SettingsSectionRenderProps {
  readonly pluginId: string
  readonly sectionId: string
  readonly locale: string
}

export interface SettingsSectionSpec {
  readonly id: string
  readonly name?: string
  readonly title: string | LocalizedText
  readonly description?: string | LocalizedText
  readonly icon?: string
  readonly order?: number
  render(props: SettingsSectionRenderProps): SettingsSectionNode | SettingsSectionNode[]
}

export interface RegisteredSettingsSection {
  readonly id: string
  readonly name: string
  readonly title: string | LocalizedText
  readonly description?: string | LocalizedText
  readonly icon?: string
  readonly order: number
  readonly seq: number
  render(props: SettingsSectionRenderProps): SettingsSectionNode | SettingsSectionNode[]
}

export type SettingsSectionFactory = () => SettingsSectionSpec
export type Dispose = () => void

/** 宿主插件上下文里本能力用到的两个钩子；其余字段与现有插件上下文保持一致。 */
export interface SettingsSectionHost {
  effect?(execute: () => Dispose | void): Dispose
  on?(event: 'dispose' | 'close', listener: () => void): Dispose
}

export interface SettingsSectionSurface {
  readonly slot: SettingsSectionSlotName
  inject(slot: SettingsSectionSlotName, factory: SettingsSectionFactory): Dispose
  register(spec: SettingsSectionSpec): Dispose
  list(): readonly RegisteredSettingsSection[]
  subscribe(listener: () => void): Dispose
  dispose(): void
}

/** 给插件作者用的类型收敛：写分区描述时不必再手写泛型。 */
export function defineSettingsSection(spec: SettingsSectionSpec): SettingsSectionSpec {
  return spec
}

function normalise(spec: SettingsSectionSpec, seq: number): RegisteredSettingsSection {
  if (!spec || typeof spec !== 'object') {
    throw new TypeError('settings.section: section spec must be an object')
  }
  const id = typeof spec.id === 'string' ? spec.id.trim() : ''
  if (!id) {
    throw new TypeError('settings.section: section spec needs a non-empty id')
  }
  if (typeof spec.render !== 'function') {
    throw new TypeError(`settings.section: section '${id}' needs a render() function`)
  }
  if (typeof spec.title !== 'string' && (!spec.title || typeof spec.title !== 'object')) {
    throw new TypeError(`settings.section: section '${id}' needs a title`)
  }
  const order = typeof spec.order === 'number' && Number.isFinite(spec.order) ? spec.order : 100
  return {
    id,
    name: spec.name ?? SETTINGS_SECTION_SLOT,
    title: spec.title,
    description: spec.description,
    icon: spec.icon,
    order,
    seq,
    render: spec.render,
  }
}

/**
 * 设置页分区注册表：一个插件上下文一份，设置页渲染前调用 list() 取当前分区，
 * 通过 subscribe() 接收增删通知后重绘。分区按 order 升序排列，order 相同按注册顺序。
 */
export class SettingsSectionRegistry implements SettingsSectionSurface {
  readonly slot = SETTINGS_SECTION_SLOT

  private entries = new Map<string, RegisteredSettingsSection>()
  private listeners = new Set<() => void>()
  private seq = 0
  private closed = false

  /** 与源码侧 ctx.slots.inject('settings.section', factory) 同形；返回注销句柄。 */
  inject(slot: SettingsSectionSlotName, factory: SettingsSectionFactory): Dispose {
    if (slot !== SETTINGS_SECTION_SLOT) {
      throw new TypeError(
        `settings.section: this surface serves only '${SETTINGS_SECTION_SLOT}', got '${String(slot)}'`,
      )
    }
    if (typeof factory !== 'function') {
      throw new TypeError('settings.section: inject() needs a factory function')
    }
    return this.register(factory())
  }

  register(spec: SettingsSectionSpec): Dispose {
    if (this.closed) {
      throw new Error('settings.section: surface already disposed')
    }
    const entry = normalise(spec, this.seq++)
    if (this.entries.has(entry.id)) {
      throw new Error(`settings.section: duplicate section id '${entry.id}'`)
    }
    this.entries.set(entry.id, entry)
    this.notify()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      // 只删自己那一条：id 相同的新分区已经顶上来时不能误删别人的。
      if (this.entries.get(entry.id) === entry) {
        this.entries.delete(entry.id)
        this.notify()
      }
    }
  }

  list(): readonly RegisteredSettingsSection[] {
    return [...this.entries.values()].sort((a, b) => a.order - b.order || a.seq - b.seq)
  }

  subscribe(listener: () => void): Dispose {
    if (typeof listener !== 'function') {
      throw new TypeError('settings.section: subscribe() needs a listener')
    }
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    const had = this.entries.size > 0
    this.entries.clear()
    if (had) this.notify()
    this.listeners.clear()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // 视图重绘失败不能把注册表带崩：宿主下一次渲染会重试，注册表本身保持可用。
      }
    }
  }
}

export interface SettingsSectionContext extends SettingsSectionHost {
  slots?: Record<string, unknown>
}

/**
 * 把 settings.section 插槽挂到插件上下文上：ctx.slots.inject 变成注册入口，
 * 上下文销毁（effect 回收或 dispose 事件）时清空注册表并摘掉自己写的 inject。
 */
export function installSettingsSection(ctx: SettingsSectionContext): SettingsSectionSurface {
  const registry = new SettingsSectionRegistry()
  const slots = (ctx.slots ??= {})
  const injectInto = (slot: string, factory: () => unknown): Dispose =>
    registry.inject(slot as SettingsSectionSlotName, factory as SettingsSectionFactory)
  slots.inject = injectInto
  const teardown = (): void => {
    if (slots.inject === injectInto) delete slots.inject
    registry.dispose()
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => teardown)
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', teardown)
  }
  return registry
}
