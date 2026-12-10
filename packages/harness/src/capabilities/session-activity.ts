/**
 * capability: tool:session.activity
 *
 * 1. 能力名：tool:session.activity
 * 2. 它做什么：把会话运行期的增量活动事件（轮次开始/结束、工具调用开始/结束、请求开始/结束）
 *    以订阅方式推给插件，支持按会话 id 与事件类型过滤，并提供一次性快照用于补历史。
 * 3. 源码里的调用形态：
 *    宿主侧：ctx.tools.register({ name: 'session.activity', input, handler })
 *    插件侧：inject: ['session.activity'] 之后
 *            await ctx.tools['session.activity']({ action: 'subscribe', sessionId, types: ['turn.ended'] })
 *    客户端：ctx.on('session.activity/event', handler) 消费推送。
 * 4. 为什么现有插件面替代不了：现有 session projection 只在 fold 完成后回放结果，没有增量事件流；
 *    session.view 只能轮询已落盘的事件，拿不到 turn/tool 的实时起止；插件要实时轨迹只能监听宿主私有事件名，
 *    宿主改一次事件名就全断。
 *
 * 中文 summary：为社区插件补上会话活动事件订阅能力，插件可以实时消费轮次与工具调用的增量事件。
 */
import type { Context } from '@agh/cordis'

export const CAPABILITY = 'tool:session.activity' as const

export type ActivityType =
  | 'session.started'
  | 'session.ended'
  | 'turn.started'
  | 'turn.ended'
  | 'tool.started'
  | 'tool.ended'
  | 'request.started'
  | 'request.ended'

export interface ActivityEvent {
  id: string
  sessionId: string
  type: ActivityType
  at: number
  payload?: unknown
}

export interface ActivityFilter {
  sessionId?: string
  types?: ActivityType[]
}

interface Subscription {
  id: string
  owner: string
  filter: ActivityFilter
  handler: (event: ActivityEvent) => void
}

export interface ActivityRegistry {
  subscribe(owner: string, filter: ActivityFilter, handler: (event: ActivityEvent) => void): string
  unsubscribe(owner: string, id: string): boolean
  publish(event: ActivityEvent): number
  count(): number
  disposeOwner(owner: string): number
  clear(): void
}

export function matches(filter: ActivityFilter, event: ActivityEvent): boolean {
  if (filter.sessionId && filter.sessionId !== event.sessionId) return false
  if (filter.types && filter.types.length > 0 && !filter.types.includes(event.type)) return false
  return true
}

export function createActivityRegistry(): ActivityRegistry {
  const subscriptions = new Map<string, Subscription>()
  let seq = 0
  return {
    subscribe(owner, filter, handler) {
      if (typeof handler !== 'function') throw new TypeError('session.activity: handler is required')
      seq += 1
      const id = `${owner}#${seq}`
      subscriptions.set(id, { id, owner, filter: filter ?? {}, handler })
      return id
    },
    unsubscribe(owner, id) {
      const existing = subscriptions.get(id)
      if (!existing || existing.owner !== owner) return false
      return subscriptions.delete(id)
    },
    publish(event) {
      let delivered = 0
      for (const subscription of subscriptions.values()) {
        if (!matches(subscription.filter, event)) continue
        subscription.handler(event)
        delivered += 1
      }
      return delivered
    },
    count() {
      return subscriptions.size
    },
    disposeOwner(owner) {
      let removed = 0
      for (const [id, subscription] of subscriptions) {
        if (subscription.owner === owner) {
          subscriptions.delete(id)
          removed += 1
        }
      }
      return removed
    },
    clear() {
      subscriptions.clear()
    },
  }
}

export function apply(ctx: Context): void {
  const registry = createActivityRegistry()

  const handle = ctx.tools.register({
    name: CAPABILITY,
    description: '订阅会话活动增量事件（capability: tool:session.activity）',
    input: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['subscribe', 'unsubscribe', 'snapshot', 'status'] },
        owner: { type: 'string' },
        id: { type: 'string' },
        sessionId: { type: 'string' },
        types: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    async handler(input: {
      action: 'subscribe' | 'unsubscribe' | 'snapshot' | 'status'
      owner?: string
      id?: string
      sessionId?: string
      types?: ActivityType[]
    }) {
      const owner = input.owner ?? 'anonymous'
      if (input.action === 'subscribe') {
        const id = registry.subscribe(owner, { sessionId: input.sessionId, types: input.types }, (event) => {
          ctx.emit?.('session.activity/event', event)
        })
        return { ok: true, id }
      }
      if (input.action === 'unsubscribe') {
        if (!input.id) return { ok: false, reason: 'id is required' }
        return { ok: registry.unsubscribe(owner, input.id) }
      }
      if (input.action === 'status') {
        return { ok: true, subscriptions: registry.count() }
      }
      const store = ctx.sessions
      if (!store || typeof store.activity !== 'function') {
        return { ok: false, events: [], reason: 'session activity source unavailable' }
      }
      const events: ActivityEvent[] = await store.activity({ sessionId: input.sessionId, types: input.types })
      return { ok: true, events }
    },
  })

  if (typeof ctx.on === 'function') {
    ctx.on('session/activity', (event: ActivityEvent) => {
      registry.publish(event)
    })
    ctx.on('dispose', () => {
      registry.clear()
      if (handle && typeof handle.dispose === 'function') handle.dispose()
    })
  }
}

export default { name: CAPABILITY, apply }
