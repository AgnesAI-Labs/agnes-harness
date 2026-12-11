import type { ChannelEvent } from '../adapter.js'
import { fromBot } from '../builtin-subscriptions.js'
import type { Approval } from './approval.js'
import type { Inbound } from './inbound.js'
import type { Runner, RunnerDeps } from './runner.js'
import {
  bindingAllowsEvent,
  bindingAllowsInbound,
  cancelled,
  type createInboundScheduler,
  routeKeyForEvent,
  slotSessionKeyFor,
} from './runner-utils.js'
import type { createUnboundHandler } from './unbound.js'

export function createReceiver({
  dependencies,
  runner,
  approval,
  inbound,
  unbound,
  pendingInbound,
  signal,
  accepting,
  isLive,
  isEcho,
  observed,
  notify,
  safeError,
}: {
  dependencies: Pick<RunnerDeps, 'bindings' | 'adapter' | 'cfg' | 'groupQuestion' | 'interactions'>
  runner: Pick<Runner, 'handleInteraction'>
  approval: Pick<Approval, 'handleAction' | 'handleSlotAction'>
  inbound: Pick<Inbound, 'handle' | 'replyAtCapacity'>
  unbound: ReturnType<typeof createUnboundHandler> | undefined
  pendingInbound: ReturnType<typeof createInboundScheduler>
  signal: AbortSignal
  accepting(): boolean
  isLive(): boolean
  isEcho(event: ChannelEvent): boolean
  observed(): void
  notify(event: ChannelEvent): void
  safeError(message: string, meta: Record<string, unknown>): void
}) {
  return async (event: ChannelEvent): Promise<void> => {
    if (!accepting()) throw cancelled()
    if (isEcho(event)) return
    const groupQuestion = event.kind === 'message' && event.groupQuestion === true
    if (!groupQuestion) dependencies.bindings?.observe(event)
    if (dependencies.bindings?.intercept?.(event)) {
      observed()
      return
    }
    // A bot sender may reach a subscriber or paired service above, but never a session.
    if (fromBot(event)) return
    const routeKey = routeKeyForEvent(dependencies.adapter, dependencies.cfg, event)
    const directChatId = event.chat.type === 'dm' ? event.chat.id : undefined
    const resolveEventBinding = dependencies.bindings
      ? (key: string) => dependencies.bindings?.resolve(key, event.accountId, false, directChatId)
      : undefined
    const resolveCardBinding =
      resolveEventBinding && event.kind === 'cardAction' && dependencies.interactions
        ? (key: string) => dependencies.bindings?.resolve(key, event.accountId, true, directChatId)
        : undefined
    let unboundTask: (() => Promise<void>) | undefined
    let binding: ReturnType<NonNullable<typeof resolveEventBinding>>
    if (groupQuestion) {
      const answer = dependencies.groupQuestion
      if (!answer || event.chat.type !== 'group' || !event.mentions.bot) return
      unboundTask = () => answer(event, signal)
    } else if (resolveEventBinding) {
      const resolved = (resolveCardBinding ?? resolveEventBinding)(routeKey)
      if (!resolved) {
        if (dependencies.adapter.renderPassiveReply) return
        if (dependencies.bindings?.routeReserved?.(routeKey)) return
        unboundTask = unbound?.prepare(event, routeKey)
        if (!unboundTask) return
      } else {
        const mode = resolved.mode ?? 'sync'
        if (mode === 'context-only') return
        if (mode === 'notify-approve' && event.kind !== 'cardAction') return
        binding = resolved
      }
    }
    observed()
    const expectedSessionId = binding?.sessionId
    const eventAllowed = (sessionId = expectedSessionId) =>
      isLive() && bindingAllowsEvent(resolveEventBinding, routeKey, sessionId, event.kind)
    const retryAllowed = () =>
      eventAllowed() && resolveEventBinding?.(routeKey)?.deliveryEpoch === binding?.deliveryEpoch
    const accepted = pendingInbound.schedule(
      event,
      async () => {
        if (!isLive()) throw cancelled()
        if (unboundTask) {
          await unboundTask()
          return
        }
        const nativeCardAllowed = (sessionId = expectedSessionId) =>
          isLive() &&
          (!resolveCardBinding || sessionId === expectedSessionId) &&
          bindingAllowsEvent(resolveCardBinding, routeKey, sessionId, event.kind) &&
          resolveCardBinding?.(routeKey)?.deliveryEpoch === binding?.deliveryEpoch
        if (
          event.kind === 'cardAction' &&
          nativeCardAllowed() &&
          (await runner.handleInteraction(event, [routeKey], { routeAllowed: nativeCardAllowed }))
        )
          return
        if (!eventAllowed()) return
        const canDecide = dependencies.bindings
          ? (sessionId: string) => sessionId === expectedSessionId && eventAllowed(sessionId)
          : undefined
        if (await approval.handleAction(event, canDecide)) return
        if (event.kind === 'cardAction') {
          if (!eventAllowed()) return
          const slotKey = slotSessionKeyFor(dependencies.adapter, dependencies.cfg, event)
          if (await approval.handleSlotAction(slotKey, event)) return
        }
        if (binding?.mode === 'notify-approve' || !isLive()) return
        if (
          dependencies.bindings &&
          (expectedSessionId === undefined ||
            !bindingAllowsInbound(resolveEventBinding, routeKey, { id: expectedSessionId }))
        )
          return
        await inbound.handle(event, retryAllowed)
      },
      {
        dropped: () => inbound.replyAtCapacity(event, retryAllowed),
        failed: () => safeError('channel inbound dispatch failed', { eventId: event.eventId }),
      },
    )
    notify(event)
    await accepted
    if (!isLive()) throw cancelled()
  }
}
