/**
 * 能力名：tool:modelAdapterKind
 *
 * 它做什么：
 *   让社区插件在 apply(ctx) 里注册一个「模型适配器种类」（model adapter kind），把自建或本机
 *   登录得到的模型供应商接进 AGH：模型目录（listModels）、会话真正发请求的流式路径（stream）、
 *   每个模型自己的思考等级与默认值、模型名右侧的宣传胶囊、上下文与输出上限，都随这一次注册
 *   交给宿主。宿主在「列出可选模型 / 会话选定模型 / 发一次对话 / 回传 tool_calls」这四个位置
 *   按 provider.adapterKind 找回同一个适配器，因此插件不必、也不允许自己去碰宿主的会话与计费状态。
 *
 * 源码里的调用形态：
 *   export const inject = ['modelAdapters']
 *   export function apply(ctx) {
 *     ctx.modelAdapters.register({
 *       kind: 'trae',
 *       listModels: async () => [{ id: 'DeepSeek-V4-Pro', name: 'DeepSeek-V4-Pro', provider: 'Trae CN' }],
 *       stream: async function* (request, signal) {
 *         yield { type: 'text-delta', text: '…' }
 *         yield { type: 'done', finishReason: 'stop' }
 *       },
 *     })
 *   }
 *   宿主侧：const adapter = ctx.modelAdapters.require(provider.adapterKind)
 *
 * 为什么现有插件面替代不了：
 *   - ctx.tools.register 登记的是「模型可以调用的工具 schema」，只在工具循环里起作用，既不产生
 *     供应商，也不进入模型选择器，更不参与会话路由与计费；
 *   - ctx.settings 只能存配置、在设置页里画表单，画不出模型目录；
 *   - cordis.patch.yml 是源侧改动，迁出成 AGH 社区包之后没有这一面；
 *   - 现有能力里没有任何一个能把「一个 provider id → 一个会流式吐 token 的适配器」这件事交给
 *     宿主。缺了它，dsh-connect-trae 只能退化成一个自带工具，Trae 的模型一个都不会出现在模型
 *     选择器里，也没有别的能力可以拼出等价效果。
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'

export const MODEL_ADAPTER_KIND_CAPABILITY = 'tool:modelAdapterKind' as const

/** kind 会写进会话记录与设置命名空间，只允许小写字母开头，后接字母数字与 - . _ */
const KIND_PATTERN = /^[a-z][a-z0-9]*(?:[-._][a-z0-9]+)*$/

export interface ModelReasoningLevel {
  /** 上游自己的等级 id，宿主只做透传，不改写也不猜 */
  id: string
  /** 下拉里显示的名字，例如 high、Default (high) */
  name: string
}

export interface ModelDescriptor {
  id: string
  name: string
  /** 供应商展示名，模型选择器按它分组 */
  provider: string
  description?: string
  /** 输入模态；图像输入由插件按上游自己的声明填写，宿主不替它猜 */
  input?: Array<'text' | 'image'>
  toolCalls?: boolean
  contextWindow?: number
  maxOutputTokens?: number
  /** 该模型自己声明的思考等级；没有就表示不支持钉等级 */
  reasoningLevels?: ModelReasoningLevel[]
  /** 未显式选择时实际生效的等级，来自上游目录里的默认值 */
  defaultReasoningLevel?: string
  /** 模型名右侧的胶囊（折扣 / 限时），由插件按渲染时刻判定后填入 */
  badge?: string
}

export interface ModelToolCall {
  id: string
  name: string
  /** 上游给的 JSON 字符串，宿主原样交回，不解析也不重排 */
  arguments: string
}

export type ModelMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ModelToolCall[] }
  | { role: 'tool'; content: string; toolCallId: string }

export interface ModelToolSchema {
  name: string
  description?: string
  parameters: Record<string, unknown>
}

export interface ModelRequest {
  sessionId: string
  modelId: string
  messages: ModelMessage[]
  /** 宿主自己的本地工具，插件只负责转交给上游 */
  tools?: ModelToolSchema[]
  /** 用户选过的等级；缺省表示没有钉住，适配器应使用上游默认值 */
  reasoningLevel?: string
}

export type ModelEvent =
  | { type: 'reasoning-delta'; text: string }
  | { type: 'text-delta'; text: string }
  | { type: 'tool-call'; call: ModelToolCall }
  | { type: 'usage'; inputTokens?: number; outputTokens?: number; unit?: string }
  | { type: 'done'; finishReason: 'stop' | 'tool-calls' | 'length' }
  | { type: 'error'; code?: string; message: string }

export interface ModelAdapter {
  readonly kind: string
  /** 宿主重建模型目录时调用；一次重建只用一次时钟，避免同一张目录里出现两个价格 */
  listModels(): Promise<ModelDescriptor[]> | ModelDescriptor[]
  /** 会话真正发请求的路径；必须响应 abort，否则用户点了停止之后上游还在计费 */
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent>
}

export type Unregister = () => void

/**
 * 宿主侧服务：注册表 + 解析器。只在宿主进程里存在一份，插件通过 ctx.modelAdapters 拿到同一个实例。
 */
export class ModelAdapterKindService extends Service {
  readonly capability = MODEL_ADAPTER_KIND_CAPABILITY

  private readonly adapters = new Map<string, ModelAdapter>()
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context) {
    super(ctx, 'modelAdapters')
  }

  register(adapter: ModelAdapter): Unregister {
    const kind = adapter?.kind
    if (typeof kind !== 'string' || !KIND_PATTERN.test(kind)) {
      throw new TypeError(`modelAdapterKind: 非法的 kind ${JSON.stringify(kind)}`)
    }
    if (this.adapters.has(kind)) {
      throw new Error(`modelAdapterKind: kind "${kind}" 已经注册过，先 dispose 再重注册`)
    }
    this.adapters.set(kind, adapter)
    this.changed()

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.adapters.get(kind) !== adapter) return
      this.adapters.delete(kind)
      this.changed()
    }
  }

  get(kind: string): ModelAdapter | undefined {
    return this.adapters.get(kind)
  }

  has(kind: string): boolean {
    return this.adapters.has(kind)
  }

  /** 发请求前解析；解析不到就明确报错，绝不静默换另一家供应商 */
  require(kind: string): ModelAdapter {
    const adapter = this.adapters.get(kind)
    if (!adapter) {
      throw new Error(`modelAdapterKind: 会话选中的供应商 "${kind}" 没有注册适配器`)
    }
    return adapter
  }

  list(): ModelAdapter[] {
    return [...this.adapters.values()]
  }

  /** 宿主重建模型目录：一家上游失败只丢那一家的模型，不让整张目录空着 */
  async catalog(): Promise<ModelDescriptor[]> {
    const models: ModelDescriptor[] = []
    for (const adapter of this.adapters.values()) {
      try {
        for (const model of await adapter.listModels()) {
          if (model?.id) models.push(model)
        }
      } catch {
        // 单个供应商的失败在它自己的设置页里报，不在这里抛
      }
    }
    return models
  }

  /** 注册/注销时通知宿主重画模型选择器与设置页 */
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
        // 监听方自己的异常不能打断注册流程
      }
    }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    modelAdapters: ModelAdapterKindService
  }
}

/** capability 装载入口；宿主启动时按能力表装载一次 */
export const name = 'capability:model-adapter-kind'
export const inject: string[] = []

export function apply(ctx: Context): void {
  ctx.plugin(ModelAdapterKindService)
}

export default ModelAdapterKindService
