/**
 * capability: tool:settings.plugin.item
 *
 * 能力名：tool:settings.plugin.item（设置页插件行扩展面）。
 *
 * 做什么：让插件在宿主的「插件」设置页里挂一个可配置条目：标题 / 摘要、一个或
 * 多个分区、分区里的字段（文本 / 密码 / 数字 / 开关 / 下拉 / 多行文本）、字段级
 * 校验与联动显隐、底部动作按钮（测试引擎、检查更新、恢复默认等），并提供草稿态的
 * 脏值比较、保存与撤销。密码字段读回时统一打码，未改动的密码不会被写回。
 *
 * 源码里的调用形态（dsh-free-search）：
 *   ctx.settings.plugin.item.register({
 *     id: 'dsh-free-search',
 *     displayName: { en: 'Free Search', 'zh-CN': '免费搜索' },
 *     sections: [
 *       { id: 'engines', title: ..., fields: [{ key: 'provider', kind: 'select', loadOptions: listEngines }] },
 *       { id: 'apikeys', title: ..., fields: [{ key: 'EXA_API_KEY', kind: 'password', secret: true }] },
 *     ],
 *     actions: [{ id: 'test', label: ..., run: (draft) => testEngine(draft.provider) }],
 *     read: () => readConfig(),
 *     write: (patch) => settings.mutate('dsh-free-search', patch),
 *   })
 *   对应 dsh 的「左侧插件页 → 已安装 → free-search → 组件行配置」入口。
 *
 * 为什么现有插件面替代不了：
 *   1. ctx.tools.register 是给模型用的工具面，模型调用不到宿主设置页的渲染与保存；
 *   2. 插件自己发布的页面（面板 / 侧栏）拿不到「插件行」这个位置，也没法和宿主的
 *      配置命名空间、脏值比较、保存 / 撤销生命周期对齐；
 *   3. 只靠自定义 YAML 或环境变量，用户在应用内没有入口，也无法对密码字段做掩码读写。
 */

export const CAPABILITY = 'tool:settings.plugin.item' as const

/** 密码字段读回时的掩码；保存时仍然等于掩码的字段不会被写回。 */
export const SECRET_MASK = '••••••••'

export type SettingsLocale = 'en' | 'zh-CN'
export type SettingsText = string | Partial<Record<SettingsLocale, string>>

export function resolveSettingsText(text: SettingsText | undefined, locale: SettingsLocale = 'en'): string {
  if (!text) return ''
  if (typeof text === 'string') return text
  return text[locale] ?? text.en ?? Object.values(text)[0] ?? ''
}

export type SettingsFieldKind = 'text' | 'password' | 'number' | 'switch' | 'select' | 'textarea'

export interface SettingsOption {
  value: string
  label: SettingsText
  description?: SettingsText
}

export interface SettingsField {
  key: string
  kind: SettingsFieldKind
  label: SettingsText
  hint?: SettingsText
  placeholder?: SettingsText
  /** 落盘默认值，用于「恢复默认」与脏值比较。 */
  default?: unknown
  /** true 时读回值一律以掩码占位，保存时未改动的掩码字段不会被写回。 */
  secret?: boolean
  min?: number
  max?: number
  step?: number
  options?: readonly SettingsOption[]
  /** 动态候选（例如引擎列表随版本变化）。 */
  loadOptions?: () => readonly SettingsOption[] | Promise<readonly SettingsOption[]>
  validate?: (value: unknown, draft: Readonly<Record<string, unknown>>) => string | undefined
  visible?: (draft: Readonly<Record<string, unknown>>) => boolean
}

export interface SettingsSection {
  id: string
  title: SettingsText
  description?: SettingsText
  fields: readonly SettingsField[]
}

export interface SettingsAction {
  id: string
  label: SettingsText
  description?: SettingsText
  disabled?: (draft: Readonly<Record<string, unknown>>) => boolean
  run: (draft: Readonly<Record<string, unknown>>) => void | Promise<void>
}

export interface PluginSettingsItem {
  /** 插件 id，与 agnes.plugins[].name 对齐，设置页按它挂到插件行。 */
  id: string
  displayName: SettingsText
  summary?: SettingsText
  sections: readonly SettingsSection[]
  actions?: readonly SettingsAction[]
  read(): Record<string, unknown> | Promise<Record<string, unknown>>
  write(patch: Record<string, unknown>): void | Promise<void>
  /** 恢复默认；缺省时由字段的 default 拼出补丁。 */
  reset?(): void | Promise<void>
}

export class SettingsRegistrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SettingsRegistrationError'
  }
}

export class SettingsValidationError extends Error {
  readonly errors: Record<string, string>

  constructor(errors: Record<string, string>) {
    super('plugin settings validation failed: ' + Object.keys(errors).join(', '))
    this.name = 'SettingsValidationError'
    this.errors = errors
  }
}

export class PluginSettingsRegistry {
  private readonly items = new Map<string, PluginSettingsItem>()

  register(item: PluginSettingsItem): () => void {
    if (!item || !item.id) throw new SettingsRegistrationError('plugin settings item requires an id')
    if (this.items.has(item.id)) {
      throw new SettingsRegistrationError('plugin settings item already registered: ' + item.id)
    }
    const seen = new Set<string>()
    for (const section of item.sections ?? []) {
      if (!section || !section.id) {
        throw new SettingsRegistrationError('settings section requires an id: ' + item.id)
      }
      for (const field of section.fields ?? []) {
        if (!field || !field.key) {
          throw new SettingsRegistrationError('settings field requires a key: ' + section.id)
        }
        if (seen.has(field.key)) {
          throw new SettingsRegistrationError('duplicate settings field: ' + field.key)
        }
        seen.add(field.key)
      }
    }
    this.items.set(item.id, item)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.items.get(item.id) === item) this.items.delete(item.id)
    }
  }

  get(id: string): PluginSettingsItem | undefined {
    return this.items.get(id)
  }

  list(): PluginSettingsItem[] {
    return [...this.items.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  async session(id: string): Promise<PluginSettingsSession> {
    const item = this.items.get(id)
    if (!item) throw new SettingsRegistrationError('unknown plugin settings item: ' + id)
    const session = new PluginSettingsSession(item)
    await session.load()
    return session
  }
}

export class PluginSettingsSession {
  readonly item: PluginSettingsItem
  private readonly fields = new Map<string, SettingsField>()
  private readonly listeners = new Set<() => void>()
  private saved: Record<string, unknown> = {}
  private draft: Record<string, unknown> = {}

  constructor(item: PluginSettingsItem) {
    this.item = item
    for (const section of item.sections ?? []) {
      for (const field of section.fields ?? []) this.fields.set(field.key, field)
    }
  }

  get values(): Readonly<Record<string, unknown>> {
    return { ...this.draft }
  }

  get dirty(): boolean {
    return this.dirtyKeys().length > 0
  }

  dirtyKeys(): string[] {
    const keys = new Set<string>([...Object.keys(this.saved), ...Object.keys(this.draft)])
    return [...keys].filter((key) => !Object.is(this.saved[key], this.draft[key]))
  }

  get(key: string): unknown {
    return this.draft[key]
  }

  /** 分区里当前可见的字段（受 field.visible 控制）。 */
  fieldsOf(section: SettingsSection): SettingsField[] {
    return (section.fields ?? []).filter((field) => !field.visible || field.visible(this.draft))
  }

  async load(): Promise<void> {
    const raw = (await this.item.read()) ?? {}
    this.saved = maskSecrets(raw, this.fields)
    this.draft = { ...this.saved }
    this.emit()
  }

  set(key: string, value: unknown): void {
    if (!this.fields.has(key)) throw new SettingsRegistrationError('unknown settings field: ' + key)
    this.draft = { ...this.draft, [key]: value }
    this.emit()
  }

  errors(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const field of this.fields.values()) {
      if (field.visible && !field.visible(this.draft)) continue
      const error = validateField(field, this.draft[field.key], this.draft)
      if (error) out[field.key] = error
    }
    return out
  }

  async save(): Promise<Record<string, unknown>> {
    const errors = this.errors()
    if (Object.keys(errors).length > 0) throw new SettingsValidationError(errors)
    const patch: Record<string, unknown> = {}
    for (const key of this.dirtyKeys()) {
      const field = this.fields.get(key)
      if (field?.secret && this.draft[key] === SECRET_MASK) continue
      patch[key] = this.draft[key]
    }
    if (Object.keys(patch).length > 0) await this.item.write(patch)
    await this.load()
    return patch
  }

  discard(): void {
    this.draft = { ...this.saved }
    this.emit()
  }

  async reset(): Promise<void> {
    if (this.item.reset) {
      await this.item.reset()
    } else {
      const patch: Record<string, unknown> = {}
      for (const field of this.fields.values()) {
        if (field.default !== undefined) patch[field.key] = field.default
      }
      if (Object.keys(patch).length > 0) await this.item.write(patch)
    }
    await this.load()
  }

  async runAction(actionId: string): Promise<void> {
    const action = (this.item.actions ?? []).find((entry) => entry.id === actionId)
    if (!action) throw new SettingsRegistrationError('unknown settings action: ' + actionId)
    if (action.disabled?.(this.draft)) return
    await action.run(this.values)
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
        // 单个订阅者报错不影响其它订阅者（设置页重绘失败不该阻断保存 / 撤销）。
      }
    }
  }
}

function maskSecrets(raw: Record<string, unknown>, fields: Map<string, SettingsField>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...raw }
  for (const field of fields.values()) {
    if (!field.secret) continue
    const value = next[field.key]
    if (value === undefined || value === null || value === '') continue
    next[field.key] = SECRET_MASK
  }
  return next
}

function validateField(
  field: SettingsField,
  value: unknown,
  draft: Readonly<Record<string, unknown>>,
): string | undefined {
  const kindError = validateKind(field, value)
  if (kindError) return kindError
  return field.validate?.(value, draft)
}

function validateKind(field: SettingsField, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  switch (field.kind) {
    case 'switch':
      return typeof value === 'boolean' ? undefined : 'must be a boolean'
    case 'number': {
      const num = typeof value === 'string' ? Number(value) : value
      if (typeof num !== 'number' || !Number.isFinite(num)) return 'must be a number'
      if (field.min !== undefined && num < field.min) return 'must be at least ' + field.min
      if (field.max !== undefined && num > field.max) return 'must be at most ' + field.max
      return undefined
    }
    case 'select': {
      if (value === '') return undefined
      if (field.options && field.options.length > 0) {
        return field.options.some((option) => option.value === value) ? undefined : 'value is not an allowed option'
      }
      // 动态候选（loadOptions）由 UI 侧填充后校验，注册阶段不做白名单限制。
      return undefined
    }
    default:
      return typeof value === 'string' ? undefined : 'must be a string'
  }
}
