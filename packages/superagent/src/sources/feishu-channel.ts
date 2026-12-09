// Adapted from dsh-superagent (MIT)
/** Feishu outbound replies through the verified bot CLI, with durable delivery receipts and chat deep links. */
import { createHash } from 'node:crypto'
import type { OutboundMessage } from '../core/index.js'
import { FeishuNotDispatched, FeishuRefusal } from '../infra/commands.js'
import { checkedImText } from '../infra/text.js'
import { KV } from '../kv.js'
import { type CliMessage, fetchMessages, nextPage, topicPage } from './feishu-client.js'
import { type FeishuIo, requireIdentity } from './feishu-io.js'
import { feishuTriggerId } from './feishu-trigger.js'
import type { SourceContext } from './host.js'
import type { ChannelLink, ChannelLinks } from './kind.js'

/** Feishu or Lark AppLink that opens a chat; used when the message's own link was not delivered with the event. */
export const feishuChatLink = (brand: 'feishu' | 'lark', chatId: string): string =>
  `https://applink.${brand === 'lark' ? 'larksuite.com' : 'feishu.cn'}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
/** Only a structured API refusal proves that a target was recalled or removed. */
export const gone = (error: unknown): boolean => error instanceof FeishuRefusal && error.code === 230011
/** Topic pages show times to the minute, so a reply is looked for from a minute before its send started. */
const TOPIC_TIME_MS = 60_000
const sameText = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()
/**
 * The bot's reply with `text` in `target`'s topic from `since` on, read newest first like topic recovery;
 * undefined when the topic shows none. A read that fails throws.
 */
async function readBack(io: FeishuIo, target: CliMessage, text: string, since: number) {
  const topic = target.chat.threadId
  if (!topic) return undefined
  const pages = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await topicPage(io, target.chat.id, topic, 50, 'desc', cursor)
    const reply = page.messages.find(
      (event) =>
        [io.bot.botId, io.bot.appId].includes(event.sender.userId) &&
        Date.parse(event.at) >= since &&
        sameText(event.text, text),
    )
    if (reply) return reply.messageId
    if (page.messages.some((event) => Date.parse(event.at) < since)) return undefined
    cursor = nextPage(page, pages)
  } while (cursor)
  return undefined
}
/**
 * Uses a stable provider idempotency key. A durable sending marker records when a send started; after a crash or an
 * ambiguous failure the target's topic is read back first: the bot's reply with the same text since then settles it,
 * otherwise it is sent once more with the same key, which Feishu dedupes within its window. A failed read-back leaves
 * the marker and throws, so the outbox retries it.
 */
export async function sendFeishu(
  io: FeishuIo,
  message: OutboundMessage,
  state: SourceContext['state'],
  sent: (messageId: string) => void,
): Promise<'sent' | 'gone'> {
  const { chatId, messageId, botIdentity } = message.channel.address
  if (!chatId || !messageId) throw new Error('Missing Feishu reply target')
  requireIdentity(io, botIdentity)
  const key = KV.feishu.delivery(message.id)
  const previous = state.get(key)
  if (previous === 'sent') return 'sent'
  // A message id alone is not a chat boundary: verify the reply target using the same bot first.
  const [target] = await fetchMessages(io, chatId, [messageId])
  if (!target) return 'gone'
  const text = checkedImText(message.text)
  const started = typeof previous === 'object' ? previous.at : undefined
  if (previous) {
    const since = started ? Date.parse(started) - TOPIC_TIME_MS : 0
    const reply = await readBack(io, target, text, since)
    if (reply) {
      state.set(key, 'sent')
      sent(reply)
      return 'sent'
    }
  }
  const at = started ?? new Date().toISOString()
  const deliveryKey = createHash('sha256').update(message.id).digest('hex').slice(0, 50)
  state.set(key, { state: 'sending', at })
  try {
    // stdin prevents CLI @file expansion of message content and handles multiline text on Windows.
    const result = await io.commands.lark<{ message_id?: string }>(
      [
        'im',
        '+messages-reply',
        '--message-id',
        messageId,
        '--markdown',
        '-',
        '--reply-in-thread',
        '--idempotency-key',
        deliveryKey,
      ],
      undefined,
      text,
    )
    if (!result?.message_id) throw new Error('Feishu reply did not return a message id')
    state.set(key, 'sent')
    sent(result.message_id)
    return 'sent'
  } catch (error) {
    if (
      error instanceof FeishuNotDispatched ||
      (error instanceof FeishuRefusal && error.code !== undefined)
    ) {
      // This attempt did not go out; an earlier uncertain one still may have.
      state.set(key, previous)
      if (gone(error)) return 'gone'
    } else state.set(key, { state: 'uncertain', at })
    throw error
  }
}
/** Fallback chat link on the bot's brand; the message's own deep link on its Trigger is preferred when available. */
export const feishuLink = (address: Record<string, string>, links: ChannelLinks): ChannelLink => ({
  url: feishuChatLink(links.feishu?.brand ?? 'feishu', address.chatId ?? ''),
  label: { zh: '飞书消息', en: 'Feishu message' },
  ...(address.messageId ? { triggerId: feishuTriggerId(address.messageId) } : {}),
})
