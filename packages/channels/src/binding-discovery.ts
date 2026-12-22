import { createHash } from 'node:crypto'
import type { ChatTarget } from './adapter.js'

export type Target = {
  accountId?: string
  provisionalAccount?: boolean
  chatType?: 'dm' | 'group'
  id: string
  key: string
  chatId: string
  threadId?: string
  label: string
}

/** The same route on the same platform account always gets the same target ID. */
export const chatTargetId = (accountId: string, route: string) =>
  createHash('sha256').update(`${accountId}\0${route}`).digest('hex').slice(0, 32)

export function chatTargetOf(target: Target): ChatTarget {
  return {
    chatId: target.chatId,
    ...(!target.provisionalAccount && target.accountId ? { accountId: target.accountId } : {}),
    ...(target.chatType ? { chatType: target.chatType } : {}),
    ...(target.threadId ? { threadId: target.threadId } : {}),
  }
}

const discoveryKey = (chatId: string) => `discovered:${chatId}`

/** A listing without a chat type provides a label, but cannot confirm a route. */
export function mergeUntypedChat(
  targets: Target[],
  accountId: string,
  chat: { id: string; name?: string },
  provisional: boolean,
  limit: number,
): boolean {
  const label = chat.name?.trim().slice(0, 128)
  const known = targets.find(
    (target) =>
      target.chatId === chat.id &&
      !target.threadId &&
      (target.accountId === accountId || target.provisionalAccount || provisional),
  )
  if (known) {
    if (!label || known.label === label) return false
    known.label = label
    return true
  }
  if (targets.length >= limit) return false
  const key = discoveryKey(chat.id)
  targets.push({
    id: chatTargetId(accountId, key),
    key,
    ...(provisional ? { provisionalAccount: true } : { accountId }),
    chatId: chat.id,
    label: label ?? chat.id,
  })
  return true
}

export function takeUntypedChat(targets: Target[], accountId: string, chatId: string): Target | undefined {
  const index = targets.findIndex(
    (target) =>
      target.key === discoveryKey(chatId) && (target.provisionalAccount || target.accountId === accountId),
  )
  return index < 0 ? undefined : targets.splice(index, 1)[0]
}
