import type { ChannelAttachmentMode, ChannelAttachmentVerbosity } from '@agnes/extension-api'
import type { ChannelAdapter, ChannelEvent, ChatTarget, MessageEvent } from '../adapter.js'
import { decideAttention } from './attention.js'
import type { RunnerConfig } from './config.js'
import type { Inbound } from './inbound.js'
import type { Outbound } from './outbound.js'

const GUIDE_COOLDOWN_MS = 10 * 60 * 1_000
const MAX_GUIDED_CHATS = 1_024
const GUIDE_TEXT = '此聊天尚未绑定到 AGH 会话。请在 AGH 中打开目标会话并绑定此聊天。'

export type RunnerBindingHooks = {
  resolve(
    key: string,
    accountId?: string,
    allowProvisional?: boolean,
    directChatId?: string,
  ):
    | {
        sessionId: string
        afterSeq: number
        deliveryEpoch?: string
        mode?: ChannelAttachmentMode
        verbosity?: ChannelAttachmentVerbosity
        workspace?: string
      }
    | undefined
  restore?(): Promise<void>
  routeReserved?(key: string): boolean
  observe(event: ChannelEvent): void
  /** True when the event was routed elsewhere (a pairing code or a paired chat) and must stop here. */
  intercept?(event: ChannelEvent): boolean
  autoBind?(
    event: ChannelEvent,
    sessionKey: string,
    sessionId: string,
    workspace: string,
  ): Promise<boolean> | boolean
  workspaceAllowed?(workspace: string): boolean
}

export function createUnboundHandler(deps: {
  adapter: ChannelAdapter
  cfg: RunnerConfig
  client: {
    session: {
      new: (options: { cwd: string; preset?: string; agent?: string }) => Promise<{ id: string }>
    }
  }
  outbound: Pick<Outbound, 'sendDirect'>
  inbound: Pick<Inbound, 'handle' | 'resume'>
  bindings: RunnerBindingHooks
  signal: AbortSignal
  now: () => number
  getPreset: () => string
  safeWarn: (message: string, meta?: Record<string, unknown>) => void
}) {
  const guided = new Map<string, number>()
  const pendingCreates = new Map<string, Promise<void>>()

  const attentionPasses = (event: MessageEvent): boolean => {
    if (deps.cfg.allowFrom.length > 0 && !deps.cfg.allowFrom.includes(event.sender.userId)) return false
    const intent = deps.adapter.toSession(event, {
      tenant: deps.cfg.tenant,
      agent: deps.cfg.agent || 'default',
    })
    const attention =
      deps.adapter.attention?.(event) ?? decideAttention(event, deps.cfg, intent?.kind === 'command')
    return attention === 'respond'
  }

  const recordGuided = (chatId: string, at: number): boolean => {
    const previous = guided.get(chatId)
    if (previous !== undefined && at - previous < GUIDE_COOLDOWN_MS) return false
    if (!guided.has(chatId) && guided.size >= MAX_GUIDED_CHATS) {
      for (const [id, ts] of guided) {
        if (at - ts >= GUIDE_COOLDOWN_MS) guided.delete(id)
      }
      if (guided.size >= MAX_GUIDED_CHATS) {
        const oldest = guided.keys().next().value
        if (oldest !== undefined) guided.delete(oldest)
      }
    }
    guided.delete(chatId)
    guided.set(chatId, at)
    return true
  }

  const chatTarget = (event: MessageEvent): ChatTarget => ({
    chatId: event.chat.id,
    accountId: event.accountId,
    ...(event.chat.type !== 'thread' ? { chatType: event.chat.type } : {}),
    ...(event.chat.threadId === undefined ? {} : { threadId: event.chat.threadId }),
  })

  return {
    prepare(event: ChannelEvent, routeKey: string): (() => Promise<void>) | undefined {
      if (event.kind !== 'message') return undefined
      const policy = deps.cfg.unboundPolicy ?? 'silent'
      if (policy === 'silent') return undefined
      if (policy === 'guide') {
        if (!attentionPasses(event) || !recordGuided(event.chat.id, deps.now())) return undefined
        return async () => {
          try {
            await deps.outbound.sendDirect(
              chatTarget(event),
              { kind: 'text', markdown: GUIDE_TEXT },
              `unbound-guide:${event.eventId}`,
            )
          } catch {
            deps.safeWarn('channel unbound guide notice delivery failed', { eventId: event.eventId })
          }
        }
      }
      if (policy !== 'auto-create') return undefined
      if (
        deps.cfg.allowFrom.length === 0 ||
        !deps.cfg.workspace ||
        !deps.cfg.agent ||
        !deps.cfg.allowFrom.includes(event.sender.userId) ||
        !deps.bindings.autoBind ||
        (deps.bindings.workspaceAllowed && !deps.bindings.workspaceAllowed(deps.cfg.workspace))
      )
        return undefined
      if (!attentionPasses(event)) return undefined
      return () => {
        const prev = pendingCreates.get(routeKey) ?? Promise.resolve()
        let task: Promise<void>
        task = prev
          .catch(() => undefined)
          .then(async () => {
            if (deps.signal.aborted) return
            const existing = deps.bindings.resolve(routeKey, event.accountId)
            if (existing) {
              if ((existing.mode ?? 'sync') === 'sync') await deps.inbound.handle(event)
              return
            }
            if (
              deps.bindings.routeReserved?.(routeKey) ||
              deps.cfg.unboundPolicy !== 'auto-create' ||
              deps.cfg.allowFrom.length === 0 ||
              !deps.cfg.workspace ||
              !deps.cfg.agent ||
              !deps.cfg.allowFrom.includes(event.sender.userId) ||
              !deps.bindings.autoBind ||
              (deps.bindings.workspaceAllowed && !deps.bindings.workspaceAllowed(deps.cfg.workspace))
            )
              return
            const workspace = deps.cfg.workspace
            const launchAgent =
              deps.cfg.launchAgent ?? (deps.cfg.agent !== 'default' ? deps.cfg.agent : undefined)
            const created = await deps.client.session.new(
              launchAgent
                ? { cwd: workspace, agent: launchAgent }
                : { cwd: workspace, preset: deps.getPreset() },
            )
            if (deps.signal.aborted) return
            const bound = await deps.bindings.autoBind(event, routeKey, created.id, workspace)
            if (bound === false || deps.signal.aborted) return
            const active = deps.bindings.resolve(routeKey, event.accountId)
            if (!active || (active.mode ?? 'sync') !== 'sync') return
            deps.inbound.resume(routeKey)
            await deps.inbound.handle(event)
          })
          .finally(() => {
            if (pendingCreates.get(routeKey) === task) pendingCreates.delete(routeKey)
          })
        pendingCreates.set(routeKey, task)
        return task
      }
    },
  }
}
