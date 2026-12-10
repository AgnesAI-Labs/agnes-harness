/**
 * capability: tool:sidebar
 *
 * 模块入口：导出侧栏入口的类型、注册表工厂、宿主安装函数与能力描述符。
 * 宿主在加载插件时调用 installSidebarCapability(ctx)，把 ctx.sidebar 注入插件上下文。
 */

export * from './types.js'
export { createSidebarService } from './registry.js'
export type { SidebarServiceOptions } from './registry.js'

import { createSidebarService } from './registry.js'
import type { SidebarService } from './types.js'

export interface SidebarCapabilityContext {
  sidebar?: SidebarService
  effect?: (handler: () => void) => void
  on?: (event: 'dispose', handler: () => void) => void
}

export interface SidebarCapabilityDescriptor {
  name: 'tool:sidebar'
  summary: string
  install: (context: SidebarCapabilityContext) => SidebarService
}

/**
 * 把侧栏入口能力装到插件上下文上。重复调用返回同一个服务实例。
 */
export function installSidebarCapability(context: SidebarCapabilityContext): SidebarService {
  if (context.sidebar) return context.sidebar

  const service = createSidebarService()
  context.sidebar = service

  const release = () => {
    service.clear()
  }

  if (typeof context.effect === 'function') {
    context.effect(release)
  } else if (typeof context.on === 'function') {
    context.on('dispose', release)
  }

  return service
}

export const sidebarCapability: SidebarCapabilityDescriptor = {
  name: 'tool:sidebar',
  summary: '把插件面板挂到工作台左侧栏，并在主区域打开。',
  install: installSidebarCapability,
}
