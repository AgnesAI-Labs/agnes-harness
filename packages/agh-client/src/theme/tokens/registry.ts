/**
 * capability: client_api:theme.overrideTokens
 *
 * 1. 能力名：client_api:theme.overrideTokens
 * 2. 做什么：维护主题 token 覆盖的分层注册表。每次 overrideTokens() 注册一层
 *    --dsw-* CSS 自定义属性覆盖，后注册的层覆盖先注册的层；每层都有独立的释放函数，
 *    释放后只回滚本层写入的 token，其他插件与宿主默认值不受影响。
 * 3. 源码里的调用形态：
 *      const release = ctx.theme.overrideTokens({ '--dsw-alias-accent': '#3b82f6' })
 *      release() // 卸载插件时点对点回收
 *    宿主内部把多层覆盖合并成一份快照（resolve()），并把快照变化通过 subscribe()
 *    推给 DOM 应用层，由应用层增量写入 / 回滚 documentElement 的 CSS 变量。
 * 4. 为什么现有插件面替代不了：现有客户端面只有 settings slot 与只读的 theme 快照，
 *    插件要改语义 token 只能自己往 document 注入 <style>。这样的内联样式既排不进宿主
 *    的主题重算顺序（深浅色切换时会被宿主层样式击败），也无法在卸载时点对点回收，
 *    必然残留全局样式，所以这一层必须由宿主提供。
 */

export type ThemeTokenOverrides = Record<string, string>

export type ThemeTokenListener = (tokens: ThemeTokenOverrides) => void

const TOKEN_NAME_RE = /^--[A-Za-z0-9_-]+$/
const UNSAFE_VALUE_RE = /[;{}]/

/**
 * 校验并规范化一层覆盖：token 必须是 `--` 开头的 CSS 自定义属性，值必须是字符串，
 * 且不允许出现 `;` `{` `}`，避免把 token 值当成一条 CSS 规则注入。
 */
export function normalizeTokenOverrides(
  overrides: ThemeTokenOverrides,
  source = 'ctx.theme.overrideTokens',
): ThemeTokenOverrides {
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new TypeError(`${source}: expected a plain object of CSS custom properties`)
  }

  const normalized: ThemeTokenOverrides = {}
  for (const [token, value] of Object.entries(overrides)) {
    if (!TOKEN_NAME_RE.test(token)) {
      throw new TypeError(`${source}: invalid token name "${token}", expected a CSS custom property such as --dsw-alias-accent`)
    }
    if (typeof value !== 'string') {
      throw new TypeError(`${source}: token "${token}" must be a string`)
    }
    const text = value.trim()
    if (text.length === 0) {
      throw new TypeError(`${source}: token "${token}" must not be empty`)
    }
    if (UNSAFE_VALUE_RE.test(text)) {
      throw new TypeError(`${source}: token "${token}" contains an unsafe value`)
    }
    normalized[token] = text
  }

  if (Object.keys(normalized).length === 0) {
    throw new TypeError(`${source}: at least one token override is required`)
  }

  return normalized
}

interface TokenLayer {
  readonly id: string
  readonly tokens: ThemeTokenOverrides
}

/** 分层覆盖注册表：注册顺序即优先级（后者胜），释放即整层移除。 */
export class ThemeTokenRegistry {
  private readonly layers = new Map<string, TokenLayer>()
  private readonly listeners = new Set<ThemeTokenListener>()
  private sequence = 0
  private cached: ThemeTokenOverrides | null = null

  register(overrides: ThemeTokenOverrides, source = 'ctx.theme.overrideTokens'): () => void {
    const tokens = normalizeTokenOverrides(overrides, source)
    const id = `${source}#${++this.sequence}`
    this.layers.set(id, { id, tokens })
    this.emit()

    let released = false
    return () => {
      if (released) return
      released = true
      if (this.layers.delete(id)) this.emit()
    }
  }

  /** 当前合并结果（注册顺序靠后的层优先）。 */
  resolve(): ThemeTokenOverrides {
    if (this.cached) return { ...this.cached }
    const merged: ThemeTokenOverrides = {}
    for (const layer of this.layers.values()) Object.assign(merged, layer.tokens)
    this.cached = merged
    return { ...merged }
  }

  subscribe(listener: ThemeTokenListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get size(): number {
    return this.layers.size
  }

  private emit(): void {
    this.cached = null
    if (this.listeners.size === 0) return
    const tokens = this.resolve()
    for (const listener of [...this.listeners]) {
      try {
        listener({ ...tokens })
      } catch (error) {
        console.error('[client_api:theme.overrideTokens] token listener failed', error)
      }
    }
  }
}
