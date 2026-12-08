/**
 * capability: client_api:theme.overrideTokens
 *
 * 1. 能力名：client_api:theme.overrideTokens
 * 2. 做什么：把注册表合并出来的 token 快照落到 DOM 上——批量写入 CSS 自定义属性，
 *    并在快照变化（插件再次覆盖或释放）时只回滚已经消失的 token，其余变量保持不动；
 *    dispose 时把本次写入的全部 token 复原成宿主默认值。
 * 3. 源码里的调用形态：
 *      const applier = new ThemeTokenApplier(createDocumentTokenTarget(document))
 *      applier.apply(ctx.themeTokens.resolve())   // 覆盖变化时增量同步
 *      applier.dispose()                          // 插件卸载时整体回收
 *    目标可注入（TokenTarget），测试与桌面端自定义 document 都能替换。
 * 4. 为什么现有插件面替代不了：插件自己注入 <style> 时无法知道宿主何时重算主题，
 *    只能整段覆盖或整段删除，既会和宿主层样式打架，也无法做增量回滚；
 *    只有宿主掌握唯一的写入通道，才能保证任意时刻仅有一份权威覆盖结果。
 */

export interface TokenTarget {
  setToken(name: string, value: string): void
  removeToken(name: string): void
}

interface StyleLike {
  setProperty(name: string, value: string): void
  removeProperty(name: string): void
}

export function createStyleTokenTarget(style: StyleLike): TokenTarget {
  return {
    setToken: (name, value) => style.setProperty(name, value),
    removeToken: (name) => style.removeProperty(name),
  }
}

export function createDocumentTokenTarget(doc: Document = globalThis.document): TokenTarget {
  const root = doc?.documentElement
  if (!root) {
    throw new Error('client_api:theme.overrideTokens requires a document with a documentElement')
  }
  return createStyleTokenTarget(root.style)
}

/** 单写入通道：同一时刻只有一份合并快照被写到目标上。 */
export class ThemeTokenApplier {
  private readonly written = new Set<string>()

  constructor(private readonly target: TokenTarget) {}

  apply(tokens: Record<string, string>): void {
    for (const [name, value] of Object.entries(tokens)) {
      this.target.setToken(name, value)
      this.written.add(name)
    }

    for (const name of [...this.written]) {
      if (Object.prototype.hasOwnProperty.call(tokens, name)) continue
      this.target.removeToken(name)
      this.written.delete(name)
    }
  }

  get appliedTokens(): readonly string[] {
    return [...this.written]
  }

  dispose(): void {
    for (const name of this.written) this.target.removeToken(name)
    this.written.clear()
  }
}
