import type { UITimeline } from '@agnes/protocol'
import type { ChannelAdapter, ChannelMessage, ChatTarget, MessageRef } from '../adapter.js'
import { contentHash } from './draw.js'
import type { SendIntent } from './ref-store.js'

const CHANNEL_COMMAND = /^channel:[a-f0-9]{64}$/u

type RenderPassiveReply = NonNullable<ChannelAdapter['renderPassiveReply']>

function replyAnchorMatches(chat: ChatTarget, anchor: MessageRef | undefined): boolean {
  return Boolean(
    chat.chatType === 'dm' &&
      chat.accountId &&
      !chat.threadId &&
      anchor?.messageId &&
      anchor.accountId === chat.accountId &&
      anchor.chatId === chat.chatId,
  )
}

export function renderPassiveReplies(
  timeline: UITimeline,
  route: { sessionKey: string; chat: ChatTarget; afterSeq: number | undefined; interactionsOnly: boolean },
  render: RenderPassiveReply,
): Map<string, ChannelMessage> {
  const replies = new Map<string, ChannelMessage>()
  const { sessionKey, chat, afterSeq, interactionsOnly } = route
  if (
    afterSeq === undefined ||
    interactionsOnly ||
    chat.chatType !== 'dm' ||
    !chat.accountId ||
    chat.threadId
  )
    return replies

  const nodes = new Map(timeline.nodes.map((node) => [node.id, node]))
  // A local caller can reuse a command ID. Only its original occurrence can be a platform input.
  const firstInputs = new Map<string, number>()
  for (const node of timeline.nodes) {
    if (
      node.kind === 'user' &&
      node.origin !== 'system' &&
      node.commandId &&
      CHANNEL_COMMAND.test(node.commandId) &&
      node.seq !== undefined &&
      node.seq < (firstInputs.get(node.commandId) ?? Infinity)
    )
      firstInputs.set(node.commandId, node.seq)
  }
  for (const turn of timeline.turns) {
    if (turn.status !== 'completed' || turn.inherited || !turn.finalAssistantId) continue
    const answer = nodes.get(turn.finalAssistantId)
    if (answer?.kind !== 'assistant' || answer.streaming || !answer.text || !turn.nodeIds.includes(answer.id))
      continue
    const members = turn.nodeIds.map((id) => nodes.get(id))
    if (members.some((node) => node === undefined)) continue
    const inputs = members.filter((node) => node?.kind === 'user')
    const [input, other] = inputs.filter((node) => node.origin !== 'system')
    if (
      !input?.commandId ||
      other ||
      input.seq === undefined ||
      input.seq !== firstInputs.get(input.commandId) ||
      input.seq <= afterSeq ||
      input.seq >= turn.startSeq ||
      inputs.some((node) => node.commandId && node.commandId !== input.commandId)
    )
      continue

    // Keep the platform message ID in the adapter's authenticated checkpoint, out of the transcript.
    const message = render(answer, { sessionKey, chat, commandId: input.commandId, content: input.content })
    if (message && replyAnchorMatches(chat, message.replyTo)) replies.set(answer.id, message)
  }
  return replies
}

export function passiveIntentIsCurrent(
  chat: ChatTarget,
  intent: SendIntent,
  message: ChannelMessage | undefined,
): boolean {
  const anchor = intent.piece.replyTo
  return Boolean(
    message &&
      anchor &&
      anchor.messageId === message.replyTo?.messageId &&
      replyAnchorMatches(chat, anchor) &&
      intent.target.accountId === chat.accountId &&
      intent.target.chatType === chat.chatType &&
      intent.target.threadId === chat.threadId &&
      intent.hash === contentHash(message),
  )
}

export async function sendChannelSessionPiece(
  adapter: ChannelAdapter,
  chat: ChatTarget,
  target: ChatTarget,
  message: ChannelMessage,
): Promise<MessageRef | undefined> {
  if (!adapter.renderPassiveReply) return adapter.send(target, message)
  if (!replyAnchorMatches(chat, message.replyTo)) return undefined
  const allowed = () => adapter.canSendPassiveReply?.(target, message) !== false
  if (!allowed()) return undefined
  try {
    return await adapter.send(target, message)
  } catch (error) {
    if (allowed()) throw error
    // A definitive platform refusal can retire an anchor during the send.
    return undefined
  }
}
