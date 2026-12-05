import type { ChannelCredential, MessageEvent } from '../adapter.js'
import type { Runner } from './runner.js'

type ActiveDirect = { sessionId: string; targetId: string; deliveryEpoch?: string }

/** The direct binding supplies model and budget only. This lane never submits to its prompt queue. */
export function createGroupQuestionHandler(deps: {
  direct(accountId: string): ActiveDirect | undefined
  verify(event: MessageEvent, signal: AbortSignal): Promise<boolean>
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
    const question = summarized ? `请仅总结这条消息提供的文字：\n\n${summarized}` : text
    const remaining = Date.parse(event.at) + 10 * 60_000 - (deps.now ?? Date.now)()
    if (
      event.chat.type !== 'group' ||
      !event.mentions.bot ||
      !question ||
      question.length > 4_000 ||
      event.attachments.length > 0 ||
      (text.startsWith('/') && !summarized) ||
      !(remaining > 0)
    )
      return
    const binding = deps.direct(event.accountId)
    if (!binding) return
    const activeBinding = () => {
      const current = deps.direct(event.accountId)
      return (
        current?.sessionId === binding.sessionId &&
        current.targetId === binding.targetId &&
        current.deliveryEpoch === binding.deliveryEpoch
      )
    }
    const runSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(75_000, remaining))])
    const lane = JSON.stringify([event.accountId, event.chat.id, event.chat.threadId])
    if (active.has(lane) || active.size >= 16) return
    active.add(lane)
    try {
      if (!(await deps.verify(event, runSignal)) || !activeBinding()) return
      runSignal.throwIfAborted()
      const runner = deps.runner()
      if (!(await runner.claim(event))) return
      const credential = deps.credential(event)
      const answer = await deps.answer({ sessionId: binding.sessionId, question }, credential, runSignal)
      if (!answer.text.trim() || !activeBinding()) return
      const target = {
        accountId: event.accountId,
        chatId: event.chat.id,
        chatType: 'group' as const,
        ...(event.chat.threadId === undefined ? {} : { threadId: event.chat.threadId }),
      }
      await runner.sendMessage(
        target,
        {
          blocks: [{ kind: 'text', markdown: answer.text }],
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
      active.delete(lane)
    }
  }
}
