/**
 * capability: tool:checkServiceDef
 *
 * 能力名: tool:checkServiceDef
 * 做什么: 查询宿主服务注册表，判断某个服务定义（例如 `service:cost-meter`）
 *   是否已注册，并返回版本与提供者信息。查询是非抛错探测，插件可据此在 apply
 *   阶段做能力降级、跳过可选功能或给出安装提示。
 * 源码调用形态:
 *   const info = ctx.checkServiceDef('service:cost-meter')
 *   if (!info.registered) {
 *     ctx.logger.warn('cost-meter service missing, sidebar quota cards disabled')
 *     return
 *   }
 * 为什么现有插件面替代不了:
 *   当前 AGH 插件上下文只有服务获取/注入，没有“按名字检查定义是否存在”的
 *   非抛错探测接口。插件在 apply 阶段无法判断依赖服务是否可用，只能在首次调用时
 *   抛错崩溃，或用 try/catch 包裹 get 并依赖错误信息，无法区分缺失、版本过低和
 *   提供者禁用。因此需要独立的 tool:checkServiceDef 能力面。
 */

import type { PluginContext } from '../plugin.js'

export interface ServiceDefInfo {
  /** 查询使用的服务定义名，例如 service:cost-meter。 */
  name: string
  /** 是否存在可用的注册项。 */
  registered: boolean
  /** 注册项声明的版本；未声明时省略。 */
  version?: string
  /** 提供该服务的插件或模块名；未注册时省略。 */
  provider?: string
  /** 注册项是否被显式禁用。 */
  disabled?: boolean
}

export interface ServiceDefinitionRecord {
  name: string
  version?: string
  provider?: string
  disabled?: boolean
}

export interface ServiceDefinitionRegistry {
  get(name: string): ServiceDefinitionRecord | undefined
  has(name: string): boolean
}

/**
 * 基于宿主服务注册表创建 checkServiceDef 实现。
 * 必须不抛错：未知服务返回 registered=false。
 */
export function createCheckServiceDef(
  registry: ServiceDefinitionRegistry,
): (name: string) => ServiceDefInfo {
  return (name: string): ServiceDefInfo => {
    const record = registry.get(name)
    if (!record) return { name, registered: false }
    return {
      name,
      registered: record.disabled !== true,
      ...(record.version ? { version: record.version } : {}),
      ...(record.provider ? { provider: record.provider } : {}),
      ...(record.disabled === undefined ? {} : { disabled: record.disabled }),
    }
  }
}

/** 把 checkServiceDef 能力挂到插件上下文；宿主在创建插件上下文时调用一次。 */
export function installCheckServiceDefCapability(
  ctx: PluginContext,
  registry: ServiceDefinitionRegistry,
): (name: string) => ServiceDefInfo {
  const checkServiceDef = createCheckServiceDef(registry)
  Object.defineProperty(ctx, 'checkServiceDef', {
    configurable: true,
    enumerable: true,
    value: checkServiceDef,
  })
  return checkServiceDef
}

declare module '../plugin.js' {
  interface PluginContext {
    /** capability: tool:checkServiceDef 暴露给插件的服务定义探测函数。 */
    checkServiceDef(name: string): ServiceDefInfo
  }
}
