/**
 * @capability tool:extEventType
 *
 * 能力名：tool:extEventType —— 会话扩展事件类型注册。
 *
 * 它做什么：让插件把自定义会话事件类型（例如 dsh-talk/speech）注册进宿主事件词汇表。注册后
 * session.append 接受该类型并按 ignorable 信封落盘，读取面能按类型取回结构化载荷；未注册类型继续
 * 被拒绝，保持“模型可见 ⟺ 已记录”的边界。
 *
 * 源码里的调用形态：
 *   // 插件宿主端
 *   ctx.session.eventTypes.register({
 *     type: 'dsh-talk/speech',
 *     ignorable: true,
 *     schema: { parse: (value) => SpeechEvent.parse(value) },
 *   })
 *   // 追加前判定（对应现有 src/vocabulary.ts 的 yes/no 闸门）
 *   if (ctx.session.eventTypes.has('dsh-talk/speech')) {
 *     session.append(ctx.session.eventTypes.createEnvelope('dsh-talk/speech', payload, { sessionId }))
 *   }
 *
 * 为什么现有插件面替代不了：现有 session.append 只接受内建词汇，未注册类型会被丢弃或抛错；迁移只能
 * 退回 tool/call + tool/result 兜底，自定义事件无法携带结构化载荷，朗读引擎、字节数、清洗后文本等
 * 字段只能反复解析结果文本，talk/latest 之类的读取面也拿不到。
 */

export const EXT_EVENT_TYPE_PATTERN = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/

export interface ExtEventTypeSchema<TPayload = unknown> {
  parse(value: unknown): TPayload
}

export interface ExtEventTypeDefinition<TPayload = unknown> {
  /** 形如 `${plugin}\/${event}` 的命名空间类型。 */
  readonly type: string
  /** 扩展事件一律可忽略；显式写 false 会被拒绝。 */
  readonly ignorable?: boolean
  readonly schema?: ExtEventTypeSchema<TPayload>
  readonly description?: string
}

export interface ExtEventEnvelope<TPayload = unknown> {
  readonly type: string
  readonly ignorable: true
  readonly payload: TPayload
  readonly sessionId: string
  readonly at: number
}

export class ExtEventTypeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExtEventTypeError'
  }
}

export interface ExtEventTypeRegistryOptions {
  /** 宿主内建词汇，插件不得占用。 */
  readonly reserved?: readonly string[]
}

export class ExtEventTypeRegistry {
  private readonly definitions = new Map<string, ExtEventTypeDefinition<unknown>>()
  private readonly reserved: ReadonlySet<string>

  constructor(options: ExtEventTypeRegistryOptions = {}) {
    this.reserved = new Set(options.reserved ?? [])
  }

  register<TPayload>(definition: ExtEventTypeDefinition<TPayload>): () => void {
    const { type } = definition
    if (!EXT_EVENT_TYPE_PATTERN.test(type)) {
      throw new ExtEventTypeError(`event type "${type}" must be namespaced like "plugin-name/event-name"`)
    }
    if (this.reserved.has(type)) {
      throw new ExtEventTypeError(`event type "${type}" is reserved by the host vocabulary`)
    }
    if (definition.ignorable === false) {
      throw new ExtEventTypeError(`event type "${type}" must stay ignorable`)
    }
    const stored = definition as ExtEventTypeDefinition<unknown>
    const previous = this.definitions.get(type)
    this.definitions.set(type, stored)
    return () => {
      if (this.definitions.get(type) !== stored) return
      if (previous === undefined) this.definitions.delete(type)
      else this.definitions.set(type, previous)
    }
  }

  has(type: string): boolean {
    return this.definitions.has(type)
  }

  list(): readonly ExtEventTypeDefinition<unknown>[] {
    return Object.freeze([...this.definitions.values()])
  }

  assertAppendable(type: string): ExtEventTypeDefinition<unknown> {
    const definition = this.definitions.get(type)
    if (definition === undefined) {
      throw new ExtEventTypeError(`event type "${type}" is not registered; call ctx.session.eventTypes.register() first`)
    }
    return definition
  }

  createEnvelope<TPayload>(
    type: string,
    payload: unknown,
    meta: { readonly sessionId: string; readonly at?: number },
  ): ExtEventEnvelope<TPayload> {
    const definition = this.assertAppendable(type)
    const parsed =
      definition.schema === undefined ? (payload as TPayload) : (definition.schema.parse(payload) as TPayload)
    return Object.freeze({
      type,
      ignorable: true as const,
      payload: parsed,
      sessionId: meta.sessionId,
      at: meta.at ?? Date.now(),
    })
  }
}

export function createExtEventTypeRegistry(options?: ExtEventTypeRegistryOptions): ExtEventTypeRegistry {
  return new ExtEventTypeRegistry(options)
}
