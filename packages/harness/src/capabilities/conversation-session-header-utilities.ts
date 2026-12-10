/**
 * capability: tool:conversation.session.header.utilities
 *
 * 1. 能力名：tool:conversation.session.header.utilities
 * 2. 它做什么：允许插件在会话标题栏右侧工具区注册一个条目（按钮/图标/溢出菜单项），
 *    带 id、图标名、提示文案、排序、放置位置（header 直出或 overflow 折叠），
 *    用户点击时把事件连同当前会话 id 回传给注册方。
 * 3. 源码里的调用形态：
 *    宿主侧：ctx.tools.register({ name: 'conversation.session.header.utilities', input, handler })
 *    插件侧：inject: ['conversation.session.header.utilities'] 之后
 *            await ctx.tools['conversation.session.header.utilities']({ action: 'register', owner, utility })
 *    客户端：useSlot('conversation.session.header.utilities') 拿到条目列表，onClick 走 ctx.emit 回到宿主。
 * 4. 为什么现有插件面替代不了：现有 header 由宿主组件直接渲染，ctx.slots 里没有 header utilities 挂载点，
 *    ctx.tools.register 只产出可序列化的命令结果，不能渲染按钮；插件只能自己塞全局浮层或改写宿主组件，
 *    既违背只读契约也拿不到当前会话上下文。
 *
 * 中文 summary：为社区插件补上会话标题栏工具位注册能力，插件可以在会话头放置自己的入口按钮。
 */
import type { Context } from '@agh/cordis'

export const CAPABILITY = 'tool:conversation.session.header.utilities' as const

export type HeaderUtilityPlacement = 'header' | 'overflow'

export interface HeaderUtilityDescriptor {
  id: string
  title: string
  icon: string
  order?: number
  placement?: HeaderUtilityPlacement
  disabled?: boolean
  visible?: (context: { sessionId?: string; profile?: string }) => boolean
}

export interface HeaderUtilityClick {
  id: string
  sessionId?: string
  at: number
}

interface OwnedUtility {
  descriptor: HeaderUtilityDescriptor
  owner: string
}

export interface HeaderUtilityRegistry {
  register(owner: string, descriptor: HeaderUtilityDescriptor): string
  release(owner: string, id: string): boolean
  list(context?: { sessionId?: string; profile?: string }): HeaderUtilityDescriptor[]
  disposeOwner(owner: string): number
  clear(): void
}

export function createHeaderUtilityRegistry(): HeaderUtilityRegistry {
  const utilities = new Map<string, OwnedUtility>()
  return {
    register(owner, descriptor) {
      if (!descriptor || !descriptor.id) throw new TypeError('header.utilities: utility.id is required')
      if (!descriptor.icon) throw new TypeError(`header.utilities(${descriptor.id}): utility.icon is required`)
      const existing = utilities.get(descriptor.id)
      if (existing && existing.owner !== owner) {
        throw new Error(`header.utilities: ${descriptor.id} 已被 ${existing.owner} 占用`)
      }
      utilities.set(descriptor.id, {
        owner,
        descriptor: { ...descriptor, order: descriptor.order ?? 50, placement: descriptor.placement ?? 'header' },
      })
      return descriptor.id
    },
    release(owner, id) {
      const existing = utilities.get(id)
      if (!existing || existing.owner !== owner) return false
      return utilities.delete(id)
    },
    list(context = {}) {
      return [...utilities.values()]
        .filter((item) => (item.descriptor.visible ? item.descriptor.visible(context) : true))
        .map((item) => item.descriptor)
        .sort((a, b) => (a.order ?? 50) - (b.order ?? 50) || a.id.localeCompare(b.id))
    },
    disposeOwner(owner) {
      let removed = 0
      for (const [id, item] of utilities) {
        if (item.owner === owner) {
          utilities.delete(id)
          removed += 1
        }
      }
      return removed
    },
    clear() {
      utilities.clear()
    },
  }
}

export function apply(ctx: Context): void {
  const registry = createHeaderUtilityRegistry()

  const handle = ctx.tools.register({
    name: CAPABILITY,
    description: '注册或释放会话标题栏工具位（capability: tool:conversation.session.header.utilities）',
    input: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['register', 'release', 'list'] },
        owner: { type: 'string' },
        id: { type: 'string' },
        utility: { type: 'object' },
        context: { type: 'object' },
      },
      additionalProperties: false,
    },
    async handler(input: {
      action: 'register' | 'release' | 'list'
      owner?: string
      id?: string
      utility?: HeaderUtilityDescriptor
      context?: { sessionId?: string; profile?: string }
    }) {
      const owner = input.owner ?? 'anonymous'
      if (input.action === 'register') {
        if (!input.utility) return { ok: false, reason: 'utility is required' }
        return { ok: true, id: registry.register(owner, input.utility) }
      }
      if (input.action === 'release') {
        const id = input.id ?? input.utility?.id
        if (!id) return { ok: false, reason: 'id is required' }
        return { ok: registry.release(owner, id) }
      }
      return { ok: true, utilities: registry.list(input.context) }
    },
  })

  if (typeof ctx.on === 'function') {
    ctx.on('conversation/session-header/click', (event: HeaderUtilityClick) => {
      ctx.emit?.('conversation.session.header.utilities/click', event)
    })
    ctx.on('dispose', () => {
      registry.clear()
      if (handle && typeof handle.dispose === 'function') handle.dispose()
    })
  }
}

export default { name: CAPABILITY, apply }
