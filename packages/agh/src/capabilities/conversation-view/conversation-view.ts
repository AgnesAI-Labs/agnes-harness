/**
 * capability: tool:conversation.view
 *
 * 能力名：tool:conversation.view（沿用评估里的缺口标识，不改写成别的能力面）。
 *
 * 它做什么：
 *   为 AGH 插件面补上 conversation.view 贡献点。插件在 apply(ctx) 阶段把自己浏览器端的视图
 *   （例如 dsh-graph 的二维泳道看板）按 id 登记进会话视图槽位，工作台渲染会话时按 id 取用；
 *   宿主侧同一份登记表以只读目录（toJSON）对外暴露，供工具面、调试面板与卸载回收使用。
 *
 * 源码里的调用形态：
 *   dsh 侧由客户端插件在 apply 阶段注册进主机的 conversation.view 槽位（package.json 里的
 *   dsh.client.inject 只是加载顺序边，不承载注册）。落到 AGH 后对应形态为：
 *   installConversationView(ctx) 之后调用 ctx.conversation.view.register({ id, title, ... })，
 *   返回句柄的 dispose() 撤销登记；宿主只登记描述，不打包浏览器代码。
 *
 * 为什么现有插件面替代不了：
 *   ctx.tools.register 声明的条目会被序列化进模型工具清单（name/description/parameters/handler），
 *   消费方是模型与工具执行器，不接受渲染入口、槽位 id、排序权重与视图生命周期；把看板写成工具
 *   既不会被渲染，还会污染工具清单并让模型误以为可以「调用看板」。cordis.patch 只是宿主补丁面，
 *   按平台画像是能力缺口本身，同样替代不了视图贡献点。
 */

/** 会话视图描述：AGH 只登记描述，不参与浏览器端打包。 */
export interface ConversationViewDescriptor {
  /** 视图 id，工作台内唯一，约定形如 dsh-graph.kanban。 */
  readonly id: string
  /** 视图标题，工作台页签与侧栏展示用。 */
  readonly title: string
  /** 视图说明，供工具面与调试面板展示。 */
  readonly description?: string
  /** 归属插件包名，卸载时据此精确回收。 */
  readonly plugin?: string
  /** 排序权重，越小越靠前；相同权重按注册先后稳定排序。 */
  readonly order?: number
  /** 浏览器端入口标识，由前端加载器解析，AGH 不做路径拼接。 */
  readonly entry?: string
}

/** 只读目录：宿主面与前端加载器消费的序列化形态。 */
export interface ConversationViewCatalog {
  readonly views: ConversationViewDescriptor[]
}

/** 登记句柄：dispose() 幂等，重复调用不改变结果。 */
export interface ConversationViewHandle {
  readonly id: string
  readonly disposed: boolean
  dispose(): void
}

/** 视图贡献点的基础错误。 */
export class ConversationViewError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConversationViewError'
  }
}

/** 描述不合法（id 缺失或格式不符、标题为空、order 非有限数）。 */
export class ConversationViewInvalidError extends ConversationViewError {
  constructor(message: string) {
    super(message)
    this.name = 'ConversationViewInvalidError'
  }
}

/** 同一 id 被重复登记。 */
export class ConversationViewConflictError extends ConversationViewError {
  constructor(message: string) {
    super(message)
    this.name = 'ConversationViewConflictError'
  }
}

const VIEW_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/

function normalizeOptionalText(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function normalizeDescriptor(descriptor: ConversationViewDescriptor): ConversationViewDescriptor {
  if (descriptor === null || typeof descriptor !== 'object') {
    throw new ConversationViewInvalidError('conversation view descriptor must be an object')
  }
  const id = typeof descriptor.id === 'string' ? descriptor.id.trim() : ''
  if (!VIEW_ID_PATTERN.test(id)) {
    throw new ConversationViewInvalidError(`invalid conversation view id: ${JSON.stringify(descriptor.id)}`)
  }
  const title = typeof descriptor.title === 'string' ? descriptor.title.trim() : ''
  if (title.length === 0) {
    throw new ConversationViewInvalidError(`conversation view ${id} needs a non-empty title`)
  }
  const order = descriptor.order ?? 0
  if (typeof order !== 'number' || !Number.isFinite(order)) {
    throw new ConversationViewInvalidError(`conversation view ${id} has a non-finite order`)
  }
  const normalized: ConversationViewDescriptor = Object.freeze({
    id,
    title,
    description: normalizeOptionalText(descriptor.description),
    plugin: normalizeOptionalText(descriptor.plugin),
    order,
    entry: normalizeOptionalText(descriptor.entry),
  })
  return normalized
}

/** 会话视图登记表：进程内单实例，由 installConversationView 挂到 ctx.conversation.view。 */
export class ConversationViewRegistry {
  private readonly entries = new Map<string, ConversationViewDescriptor>()
  private readonly sequence = new Map<string, number>()
  private nextSequence = 0

  get size(): number {
    return this.entries.size
  }

  has(id: string): boolean {
    return this.entries.has(id)
  }

  get(id: string): ConversationViewDescriptor | undefined {
    const found = this.entries.get(id)
    return found === undefined ? undefined : Object.freeze({ ...found })
  }

  list(): ConversationViewDescriptor[] {
    return [...this.entries.values()]
      .map((descriptor) => ({
        descriptor,
        order: descriptor.order ?? 0,
        sequence: this.sequence.get(descriptor.id) ?? 0,
      }))
      .sort((left, right) => (left.order - right.order) || (left.sequence - right.sequence))
      .map((item) => Object.freeze({ ...item.descriptor }))
  }

  register(descriptor: ConversationViewDescriptor): ConversationViewHandle {
    const normalized = normalizeDescriptor(descriptor)
    if (this.entries.has(normalized.id)) {
      throw new ConversationViewConflictError(`conversation view ${normalized.id} is already registered`)
    }
    this.entries.set(normalized.id, normalized)
    this.sequence.set(normalized.id, this.nextSequence)
    this.nextSequence += 1
    const registry = this
    let disposed = false
    return {
      id: normalized.id,
      get disposed(): boolean {
        return disposed
      },
      dispose(): void {
        if (disposed) return
        disposed = true
        registry.remove(normalized.id)
      },
    }
  }

  remove(id: string): boolean {
    const removed = this.entries.delete(id)
    this.sequence.delete(id)
    return removed
  }

  clearPlugin(plugin: string): number {
    if (typeof plugin !== 'string' || plugin.length === 0) return 0
    let removed = 0
    for (const [id, descriptor] of [...this.entries]) {
      if (descriptor.plugin === plugin) {
        this.entries.delete(id)
        this.sequence.delete(id)
        removed += 1
      }
    }
    return removed
  }

  toJSON(): ConversationViewCatalog {
    return { views: this.list() }
  }
}

/** 工厂函数：供 installConversationView 与测试共用。 */
export function createConversationViewRegistry(): ConversationViewRegistry {
  return new ConversationViewRegistry()
}
