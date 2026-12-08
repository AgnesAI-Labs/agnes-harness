/**
 * capability: client_api:theme.overrideTokens
 *
 * 1. 能力名：client_api:theme.overrideTokens
 * 2. 做什么：把 token 覆盖能力挂到宿主 theme 服务上，向客户端插件暴露
 *    ctx.theme.overrideTokens(tokens) -> dispose：多次注册可叠加（后注册优先），
 *    返回的 dispose 只回收本次注册的 token，插件卸载后界面完整回到宿主默认主题；
 *    同时把合并快照实时增量写入 documentElement 的 CSS 变量。
 * 3. 源码里的调用形态：
 *      const release = ctx.theme.overrideTokens({ '--dsw-alias-accent': '#3b82f6' })
 *      ctx.effect(() => () => release())
 *    宿主侧 apply(ctx) 负责建表（ThemeTokenRegistry）、建写入通道（ThemeTokenApplier）、
 *    挂载 ctx.theme.overrideTokens 并在 ctx 释放时整体回滚。
 * 4. 为什么现有插件面替代不了：settings slot 与只读 theme 快照只解决「往界面里加东西」，
 *    并不提供把覆盖登记进宿主主题体系的入口；插件自行注入样式既排不进宿主主题重算顺序
 *    （深浅色切换、透明度重算时会被击败），卸载时也无法点对点回收。
 *    因此这层登记 + 收敛写入必须由宿主提供，社区包无法自行实现。
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  ThemeTokenApplier,
  type TokenTarget,
  createDocumentTokenTarget,
} from './dom'
import {
  ThemeTokenRegistry,
  normalizeTokenOverrides,
  type ThemeTokenOverrides,
} from './registry'

export const name = 'client-api-theme-tokens'

export interface ThemeLike {
  overrideTokens?: (overrides: ThemeTokenOverrides) => () => void
  [key: string]: unknown
}

/**
 * 把 overrideTokens 挂到 theme 服务上。若宿主版本已经内置同名方法，则保持原样、
 * 不覆盖（避免重复登记与双重回收）。返回的释放函数仅撤销本次挂载。
 */
export function attachThemeTokenOverrides(
  theme: ThemeLike,
  registry: ThemeTokenRegistry,
  source = 'ctx.theme',
): () => void {
  if (typeof theme.overrideTokens === 'function') return () => {}

  const overrideTokens = (overrides: ThemeTokenOverrides): (() => void) => {
    const normalized = normalizeTokenOverrides(overrides, `${source}.overrideTokens`)
    return registry.register(normalized, source)
  }

  Object.defineProperty(theme, 'overrideTokens', {
    value: overrideTokens,
    configurable: true,
    enumerable: false,
    writable: true,
  })

  return () => {
    if (theme.overrideTokens === overrideTokens) delete theme.overrideTokens
  }
}

export interface ThemeTokenOverrideOptions {
  registry?: ThemeTokenRegistry
  target?: TokenTarget
  source?: string
}

/**
 * 建立覆盖注册表 + DOM 写入通道，并挂载 ctx.theme.overrideTokens。
 * 返回的释放函数等价于 ctx 释放时自动执行的那一份。
 */
export function setupThemeTokenOverrides(
  ctx: Context,
  options: ThemeTokenOverrideOptions = {},
): () => void {
  const source = options.source ?? 'ctx.theme'
  const theme = (ctx as unknown as { theme?: ThemeLike }).theme
  if (!theme) {
    throw new Error('client_api:theme.overrideTokens requires the theme service to be available')
  }

  const registry = options.registry ?? new ThemeTokenRegistry()
  const target = options.target ?? createDocumentTokenTarget(globalThis.document)
  const applier = new ThemeTokenApplier(target)

  const detach = attachThemeTokenOverrides(theme, registry, source)
  const unsubscribe = registry.subscribe((tokens) => applier.apply(tokens))
  applier.apply(registry.resolve())

  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    unsubscribe()
    detach()
    applier.dispose()
  }

  ctx.effect(() => stop)
  return stop
}

export function apply(ctx: Context): void {
  setupThemeTokenOverrides(ctx)
}

export { ThemeTokenApplier, ThemeTokenRegistry, normalizeTokenOverrides }
export { createDocumentTokenTarget, createStyleTokenTarget } from './dom'
export type { TokenTarget } from './dom'
export type { ThemeTokenOverrides } from './registry'
