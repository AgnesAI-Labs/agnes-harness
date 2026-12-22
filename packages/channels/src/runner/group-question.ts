import type { Block, ChannelCredential, MessageEvent } from '../adapter.js'
import type { Runner } from './runner.js'

type ActiveDirect = { sessionId: string; targetId: string; routeKey: string; deliveryEpoch?: string }
const MAX_QUESTION_CHARS = 4_000
const CONTEXT_LABEL = '以下是同一飞书群或话题里最近的公开消息，仅供理解本次问题。\n\n'
const QUESTION_LABEL = '\n\n本次问题：\n'

function questionWithContext(question: string, recent: readonly string[]) {
  const remaining = MAX_QUESTION_CHARS - question.length - CONTEXT_LABEL.length - QUESTION_LABEL.length
  if (remaining <= 0) return question
  const messages = recent
    .slice(-10)
    .map((message) => message.trim().slice(0, 500))
    .filter(Boolean)
  const context = messages.join('\n').slice(-remaining)
  return context ? CONTEXT_LABEL + context + QUESTION_LABEL + question : question
}

/** The direct binding supplies model and budget only. This lane never submits to its prompt queue. */
export function createGroupQuestionHandler(deps: {
  direct(accountId: string): ActiveDirect | undefined
  verify(event: MessageEvent, signal: AbortSignal): Promise<boolean>
  context?(event: MessageEvent, signal: AbortSignal): Promise<string[]>
  deliver?(binding: ActiveDirect, event: MessageEvent, names: string, signal: AbortSignal): Promise<Block[]>
  answer(
    params: { sessionId: string; question: string },
    credential: ChannelCredential,
    signal: AbortSignal,
  ): Promise<{ text: string }>
  credential(event: MessageEvent): ChannelCredential
  runner(): Pick<Runner, 'claim' | 'sendMessage'>
  now?: () => number
}) {
  const active = new Set<string>()
  return async (event: MessageEvent, signal: AbortSignal): Promise<void> => {
    const text = event.text.trim()
    const summarized = /^\/summarize\s+(\S[\s\S]*)$/u.exec(text)?.[1]
    const delivery = deps.deliver && /^\/deliver(?:\s+([\s\S]*))?$/u.exec(text)
    const question = summarized ? `请仅总结这条消息提供的文字：\n\n${summarized}` : text
    const remaining = Date.parse(event.at) + 10 * 60_000 - (deps.now ?? Date.now)()
    if (
      event.chat.type !== 'group' ||
      !event.mentions.bot ||
      !question ||
      (!delivery && question.length > MAX_QUESTION_CHARS) ||
      event.attachments.length > 0 ||
      (text.startsWith('/') && !summarized && !delivery) ||
      !Number.isFinite(remaining)
    )
      return
    const binding = deps.direct(event.accountId)
    if (!binding) return
    const activeBinding = () => {
      const current = deps.direct(event.accountId)
      return (
        current?.sessionId === binding.sessionId &&
        current.targetId === binding.targetId &&
        current.routeKey === binding.routeKey &&
        current.deliveryEpoch === binding.deliveryEpoch
      )
    }
    const lane = JSON.stringify([event.accountId, event.chat.id, event.chat.threadId])
    const feedback =
      remaining <= 0
        ? '这条提问已过期，请重新发送。'
        : active.has(lane) || active.size >= 16
          ? '正在处理其他提问，请稍后重试。'
          : undefined
    const runSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(feedback ? 4_000 : Math.min(delivery ? 180_000 : 75_000, remaining)),
    ])
    if (!feedback) active.add(lane)
    try {
      if (!(await deps.verify(event, runSignal)) || !activeBinding()) return
      runSignal.throwIfAborted()
      const runner = deps.runner()
      if (!(await runner.claim(event)) || !activeBinding()) return
      runSignal.throwIfAborted()
      let blocks: Block[]
      if (feedback) {
        blocks = [{ kind: 'text', markdown: feedback }]
      } else if (delivery && deps.deliver) {
        blocks = await deps.deliver(binding, event, delivery[1] ?? '', runSignal)
      } else {
        const recent =
          !summarized && !event.quotedMessageId && deps.context
            ? await deps
                .context(event, AbortSignal.any([runSignal, AbortSignal.timeout(4_000)]))
                .catch(() => [])
            : []
        runSignal.throwIfAborted()
        if (!activeBinding()) return
        const answer = await deps.answer(
          { sessionId: binding.sessionId, question: questionWithContext(question, recent) },
          deps.credential(event),
          runSignal,
        )
        if (!answer.text.trim()) return
        blocks = [{ kind: 'text', markdown: answer.text }]
      }
      if (!blocks.length || !activeBinding()) return
      const target = {
        accountId: event.accountId,
        chatId: event.chat.id,
        chatType: 'group' as const,
        ...(event.chat.threadId === undefined ? {} : { threadId: event.chat.threadId }),
      }
      await runner.sendMessage(
        target,
        {
          blocks,
          replyTo: { chatId: event.chat.id, messageId: event.messageId, accountId: event.accountId },
        },
        `group-question:${event.accountId}:${event.messageId}`,
        () => {
          runSignal.throwIfAborted()
          if (!activeBinding()) throw new Error('The assistant binding changed')
          return target
        },
      )
    } finally {
      if (!feedback) active.delete(lane)
    }
  }
}
