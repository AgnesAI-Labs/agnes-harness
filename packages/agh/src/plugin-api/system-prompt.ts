/**
 * capability: sdk_export:systemPrompt
 *
 * 能力名：systemPrompt
 * 它做什么：注册插件级系统提示分区，按插件与会话状态向模型注入模式说明。分区带唯一 name、
 *   排序 order 和 text，宿主在 system-prompt/assemble 时按 order 合并；返回 dispose 可移除分区。
 * 源码里的调用形态：
 *   ctx.systemPrompt.section({ name: 'tool:dsh-ppt', order: 117, text: DSH_PPT_PROMPT })
 * 为什么现有插件面替代不了：AGH 没有插件级系统提示分区，PPT 模式工作流约束无法按会话注入。
 */

export interface SystemPromptSectionInput {
  name: string
  order?: number
  text: string
}

export interface SystemPromptHost {
  addSection(section: { name: string; order: number; text: string }): () => void
}

export interface SystemPromptService {
  section(input: SystemPromptSectionInput): () => void
}

export function createSystemPromptService(host: SystemPromptHost): SystemPromptService {
  const registered = new Set<string>()
  return {
    section(input) {
      if (!input || typeof input.name !== 'string' || input.name.trim() === '' || input.name.length > 120) {
        throw new Error('systemPrompt.section requires a non-empty name up to 120 characters')
      }
      if (typeof input.text !== 'string' || input.text.trim() === '') {
        throw new Error('systemPrompt.section requires non-empty text')
      }
      const order = input.order ?? 100
      if (typeof order !== 'number' || !Number.isFinite(order)) {
        throw new Error('systemPrompt.section order must be a finite number')
      }
      if (registered.has(input.name)) {
        throw new Error(`systemPrompt section ${input.name} is already registered`)
      }
      registered.add(input.name)
      let disposed = false
      const remove = host.addSection({ name: input.name, order, text: input.text })
      return () => {
        if (disposed) return
        disposed = true
        registered.delete(input.name)
        remove()
      }
    }
  }
}
