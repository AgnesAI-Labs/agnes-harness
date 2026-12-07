/**
 * capability: ctx.commands
 *
 * 能力名: ctx.commands
 *
 * 做什么:
 *   让插件在运行时注册/注销聊天命令及其别名，声明描述与接管意图，查询同名冲突，
 *   并可把一段输入分发到已注册命令。注销即让位，供「接管」语义使用。
 *
 * 源码里的调用形态:
 *   const handle = ctx.commands.register({
 *     name: 'rewind', aliases: ['undo'], description: '回退到更早的消息',
 *     run: async ({ argv }) => ({ ok: true }),
 *   })
 *   ctx.commands.has('rewind')        // 冲突判定
 *   handle.dispose()                  // 让位/接管释放
 *
 * 为什么现有插件面替代不了:
 *   现有插件面只提供 UI 挂载点，命令表是内核静态构建的：插件既无法把 /rewind 放进
 *   命令面板与自动补全，也无法感知同名命令被谁占用，更无法在第三方插件接管时让位，
 *   只能建议用户手工输入，插件化语义无法成立。
 */

export const capability = 'ctx.commands' as const

export const summary =
  '解决插件无法注册或接管聊天命令（如 /rewind、/undo）的问题，增加命令注册、别名、冲突检测、接管与分发的能力。'

export interface CommandInvocation {
  readonly input: string
  readonly name: string
  readonly argv: readonly string[]
  readonly sessionId?: string
}

export interface CommandResult {
  readonly ok: boolean
  readonly message?: string
  readonly data?: unknown
}

export interface CommandDefinition {
  readonly name: string
  readonly aliases?: readonly string[]
  readonly description?: string
  /** 允许覆盖已被他人注册的同名命令；默认 false，冲突即抛错。 */
  readonly takeover?: boolean
  run(invocation: CommandInvocation): Promise<CommandResult> | CommandResult
}

export interface CommandHandle {
  dispose(): void
}

export interface CommandInfo {
  readonly name: string
  readonly aliases: readonly string[]
  readonly description?: string
  readonly owner: string
}

export interface CommandsService {
  register(command: CommandDefinition): CommandHandle
  unregister(name: string): void
  has(name: string): boolean
  list(): readonly CommandInfo[]
  dispatch(input: string, context?: { sessionId?: string }): Promise<CommandResult | undefined>
}

export class CommandConflictError extends Error {
  constructor(readonly name: string, readonly owner: string) {
    super(`ctx.commands: command /${name} already registered by ${owner}`)
    this.name = 'CommandConflictError'
  }
}

export function createCommandsService(owner: string): CommandsService {
  const table = new Map<string, { definition: CommandDefinition; owner: string }>()

  const lookup = (name: string): string | undefined => {
    if (table.has(name)) return name
    for (const [registered, entry] of table) {
      if (entry.definition.aliases?.includes(name)) return registered
    }
    return undefined
  }

  const service: CommandsService = {
    register(definition) {
      const names = [definition.name, ...(definition.aliases ?? [])]
      for (const name of names) {
        const existing = lookup(name)
        if (!existing) continue
        const entry = table.get(existing)
        if (!entry) continue
        if (entry.owner === owner) continue
        if (!definition.takeover) throw new CommandConflictError(name, entry.owner)
        table.delete(existing)
        break
      }
      table.set(definition.name, { definition, owner })
      return {
        dispose: () => {
          const entry = table.get(definition.name)
          if (entry && entry.owner === owner) table.delete(definition.name)
        },
      }
    },

    unregister(name) {
      const registered = lookup(name)
      if (!registered) return
      const entry = table.get(registered)
      if (entry && entry.owner === owner) table.delete(registered)
    },

    has(name) {
      return lookup(name) !== undefined
    },

    list() {
      return [...table.values()].map(({ definition, owner: who }) => ({
        name: definition.name,
        aliases: definition.aliases ?? [],
        description: definition.description,
        owner: who,
      }))
    },

    async dispatch(input, context) {
      const trimmed = input.trim()
      if (!trimmed.startsWith('/')) return undefined
      const [head, ...rest] = trimmed.slice(1).split(/\s+/u)
      if (!head) return undefined
      const registered = lookup(head)
      if (!registered) return undefined
      const entry = table.get(registered)
      if (!entry) return undefined
      return entry.definition.run({
        input: trimmed,
        name: entry.definition.name,
        argv: rest,
        sessionId: context?.sessionId,
      })
    },
  }

  return service
}
