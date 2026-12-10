/**
 * capability: tool:clientModules.callEffect
 *
 * 能力名：tool:clientModules.callEffect
 *
 * 它做什么：给 Web 客户端模块一条受控的「调用宿主副作用」通道。宿主插件用 effect(name, handler)
 * 注册具名副作用（写设置、触发运行时动作、请求宿主数据），客户端模块用 callEffect(name, args)
 * 调用并拿到返回值。通道走既有客户端连接，不新开端口，也不把宿主实现细节暴露到浏览器。
 *
 * 源码里的调用形态：
 *   // 宿主侧注册（cordis 插件 apply 内）
 *   ctx.clientModules.effect('settings.write', async ({ args }) => {
 *     await ctx.settings.write(args.key, args.value)
 *     return { ok: true }
 *   })
 *
 *   // 客户端模块侧调用
 *   const result = await callEffect('settings.write', { key: 'proxy', value: 'direct' })
 *
 * 为什么现有插件面替代不了：现有 clientModules 面只提供 UI 插槽、设置面板与本地存储，客户端
 * 拿不到宿主侧的服务实例；宿主侧的事件总线又不能从浏览器端发起调用，只能被动广播。把逻辑整体
 * 搬到浏览器端会丢掉宿主的凭据与文件访问能力。因此「客户端发起、宿主执行、结果回传」这个方向
 * 缺少能力面，本文件补的就是它。
 */

export interface ClientEffectCallContext {
  /** 发起调用的会话，匿名 UI 动作可能为空 */
  sessionId?: string
  /** 客户端连接标识，用于审计与限流 */
  clientId?: string
  /** 调用参数，按 effect 自身约定解释 */
  args: unknown
}

export type ClientEffectHandler<T = unknown> = (
  context: ClientEffectCallContext,
) => T | Promise<T>

export const CALL_EFFECT_CHANNEL = 'client-modules/call-effect'

export class ClientModulesCallEffectService {
  static readonly name = 'clientModules.callEffect'

  private readonly handlers = new Map<string, ClientEffectHandler>()

  /** 注册具名副作用，返回撤销函数；同名重复注册以最后一次为准 */
  effect<T = unknown>(name: string, handler: ClientEffectHandler<T>): () => void {
    if (!name.includes('.')) {
      throw new Error('effect 名必须带命名空间，例如 settings.write')
    }
    const previous = this.handlers.get(name)
    this.handlers.set(name, handler as ClientEffectHandler)
    return () => {
      if (previous) this.handlers.set(name, previous)
      else this.handlers.delete(name)
    }
  }

  /** 列出已注册的副作用名，仅用于调试与门禁自检 */
  list(): string[] {
    return [...this.handlers.keys()].sort()
  }

  /** 宿主侧实际执行入口；未注册的名字显式报错，避免静默成功 */
  async call(name: string, context: ClientEffectCallContext): Promise<unknown> {
    const handler = this.handlers.get(name)
    if (!handler) {
      throw new Error('未注册的 client effect: ' + name)
    }
    return await handler(context)
  }
}

/** 客户端模块侧的调用器：把 name/args 发到宿主并解包结果 */
export type ClientConnectionLike = {
  request(channel: string, payload: unknown): Promise<unknown>
}

export function createCallEffect(connection: ClientConnectionLike) {
  return async function callEffect<T = unknown>(name: string, args?: unknown): Promise<T> {
    const response = (await connection.request(CALL_EFFECT_CHANNEL, { name, args })) as
      | { ok: true; value: T }
      | { ok: false; error: string }
    if (!response || typeof response !== 'object') {
      throw new Error('client effect 返回格式非法: ' + name)
    }
    if (response.ok === false) throw new Error(response.error)
    return response.value
  }
}

/** 宿主侧连接分发：收到客户端请求后转给服务执行，并统一包装 ok/value */
export function attachCallEffectChannel(
  ctx: any,
  connection: { on(channel: string, handler: (payload: any) => Promise<unknown>): void },
  service: ClientModulesCallEffectService,
): void {
  connection.on(CALL_EFFECT_CHANNEL, async (payload: any) => {
    try {
      const value = await service.call(payload?.name, {
        sessionId: payload?.sessionId ?? ctx.sessionId,
        clientId: payload?.clientId,
        args: payload?.args,
      })
      return { ok: true, value }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
}

/** cordis 插件入口：挂上服务并接上连接通道 */
export function apply(ctx: any): void {
  const service = new ClientModulesCallEffectService()
  ctx.set('clientModules.callEffect', service)
  if (ctx.connection) attachCallEffectChannel(ctx, ctx.connection, service)
  ctx.on('dispose', () => {
    ctx.set('clientModules.callEffect', undefined)
  })
}
