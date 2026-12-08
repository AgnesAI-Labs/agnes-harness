/**
 * capability: tool:clientModules.callService
 *
 * 1. 能力名：tool:clientModules.callService
 * 2. 它做什么：给浏览器侧的插件模块一条跨端调用通道——客户端按「包名 + 服务名 + 方法名」调用宿主侧插件注册的方法，把返回值或结构化异常原样带回客户端，并按包隔离调用目标、带调用超时与参数载荷上限。
 * 3. 源码里的调用形态：dsh-xiaomi-tts 的浏览器侧不持有任何宿主状态，客户端通过 ctx.clientModules.callService('dsh-xiaomi-tts', 'hostApi', 'getEngineState') 取回宿主侧语音引擎状态（src/client/engine-state.ts 消费的 SpeechEngineState 来自 host-api），合成、试听与录音棚相关调用也走同一条路；package.json 的 dsh.client.inject 只声明依赖包，真正常驻的调用点在客户端模块里。
 * 4. 为什么现有插件面替代不了：ctx.tools.register 注册的是给模型调用的工具，浏览器侧插件模块看不见；静态 HTTP 路由（src/client/host-route.ts 拼接的 TTS_*_ROUTE）只覆盖事先设计成 REST 形状的少数端点，拿不到任意宿主服务方法的返回值与结构化错误，也无法按调用方做依赖声明和权限隔离。缺这一层，插件装上后浏览器侧只剩静态资源可用，播报与合成入口全部不可用。
 */

import { Service, type Context } from '@deepseek-ai/cordis'

export const name = 'agh-client-modules-call-service'

/** 客户端桥按这个名字查找宿主方法。 */
export const CALL_SERVICE_METHOD = 'clientModules.callService'

const MAX_ARGS_BYTES = 4 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 30_000

export interface CallServiceRequest {
  bundle: string
  service: string
  method: string
  args?: readonly unknown[]
}

export type CallServiceErrorCode =
  | 'invalid-request'
  | 'payload-too-large'
  | 'unknown-target'
  | 'handler-timeout'
  | 'handler-error'

export type CallServiceResponse =
  | { ok: true; value?: unknown }
  | { ok: false; error: { code: CallServiceErrorCode; message: string } }

export type ClientModuleHandler = (args: readonly unknown[]) => unknown | Promise<unknown>

export interface ExposeOptions {
  timeoutMs?: number
}

interface MethodEntry {
  handler: ClientModuleHandler
  timeoutMs: number
}

const TIMEOUT = Symbol('client-modules-timeout')

export class ClientModulesService extends Service {
  private readonly registry = new Map<string, Map<string, Map<string, MethodEntry>>>()

  constructor(ctx: Context) {
    super(ctx, 'clientModules')
  }

  /** 宿主侧插件把可被客户端调用的方法登记进来，返回的函数在卸载或热重载时回收这些方法。 */
  expose(
    bundle: string,
    service: string,
    methods: Readonly<Record<string, ClientModuleHandler>>,
    options: ExposeOptions = {},
  ): () => void {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const table = this.table(bundle, service, true)!
    const registered: string[] = []
    for (const [method, handler] of Object.entries(methods)) {
      if (table.has(method)) throw new Error(`clientModules: ${bundle}/${service}/${method} 已被注册`)
      table.set(method, { handler, timeoutMs })
      registered.push(method)
    }
    const dispose = (): void => {
      for (const method of registered) table.delete(method)
      this.prune(bundle, service)
    }
    this.ctx.on('dispose', dispose)
    return dispose
  }

  /** 某插件包已暴露的服务名，客户端用它判断依赖是否就绪。 */
  services(bundle: string): string[] {
    const services = this.registry.get(bundle)
    return services === undefined ? [] : [...services.keys()].sort()
  }

  /** 某服务上已暴露的方法名。 */
  methodsOf(bundle: string, service: string): string[] {
    const table = this.registry.get(bundle)?.get(service)
    return table === undefined ? [] : [...table.keys()].sort()
  }

  /** 客户端桥的落点：校验 → 查表 → 超时执行 → 归一化结果，宿主异常不直接冒泡到浏览器。 */
  async callService(request: CallServiceRequest): Promise<CallServiceResponse> {
    const bundle = typeof request?.bundle === 'string' ? request.bundle.trim() : ''
    const service = typeof request?.service === 'string' ? request.service.trim() : ''
    const method = typeof request?.method === 'string' ? request.method.trim() : ''
    if (bundle.length === 0 || service.length === 0 || method.length === 0) {
      return { ok: false, error: { code: 'invalid-request', message: 'bundle/service/method 必须是非空字符串' } }
    }
    const args = Array.isArray(request.args) ? request.args : []
    if (bytesOf(args) > MAX_ARGS_BYTES) {
      return { ok: false, error: { code: 'payload-too-large', message: '调用参数超过跨端上限' } }
    }
    const entry = this.registry.get(bundle)?.get(service)?.get(method)
    if (entry === undefined) {
      return { ok: false, error: { code: 'unknown-target', message: `未注册的宿主方法：${bundle}/${service}/${method}` } }
    }
    try {
      const value = await withTimeout(Promise.resolve(entry.handler(args)), entry.timeoutMs)
      return value === undefined ? { ok: true } : { ok: true, value }
    } catch (error) {
      if (isTimeout(error)) {
        return { ok: false, error: { code: 'handler-timeout', message: `${bundle}/${service}/${method} 执行超时` } }
      }
      return { ok: false, error: { code: 'handler-error', message: messageOf(error) } }
    }
  }

  private table(bundle: string, service: string, create: boolean): Map<string, MethodEntry> | undefined {
    let services = this.registry.get(bundle)
    if (services === undefined) {
      if (!create) return undefined
      services = new Map()
      this.registry.set(bundle, services)
    }
    let table = services.get(service)
    if (table === undefined) {
      if (!create) return undefined
      table = new Map()
      services.set(service, table)
    }
    return table
  }

  private prune(bundle: string, service: string): void {
    const services = this.registry.get(bundle)
    const table = services?.get(service)
    if (services === undefined || table === undefined) return
    if (table.size === 0) services.delete(service)
    if (services.size === 0) this.registry.delete(bundle)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    clientModules: ClientModulesService
  }
}

export function apply(ctx: Context): void {
  ctx.plugin(ClientModulesService)
}

function bytesOf(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject({ marker: TIMEOUT }), ms)
    task.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

function isTimeout(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { marker?: unknown }).marker === TIMEOUT
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return '未知错误'
}
