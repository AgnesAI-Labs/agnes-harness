import { createHash } from 'node:crypto'
import type {
  ApprovalDecideParams,
  ChannelCredential,
  DecisionCommandReceipt,
  SessionBtwResult,
  UiActionParams,
  UiActionReceipt,
} from '@agnes/protocol'
import {
  type CardActionEvent,
  type ChannelAdapter,
  type ChannelEvent,
  type ChatTarget,
  type MessageRef,
  whitelistCredential,
} from '../adapter.js'
import { decisionRef } from '../decision.js'
import type { RefStore } from './ref-store.js'
import type { Runner } from './runner.js'
import type { InteractionRoute } from './runner-utils.js'

/** Supplied by the registered channel's Host, never by channel plugin configuration. */
export interface InteractionAdmission {
  surface(params: UiActionParams, credential: ChannelCredential): Promise<UiActionReceipt>
  approval(params: ApprovalDecideParams, credential: ChannelCredential): Promise<DecisionCommandReceipt>
  groupQuestion?(
    params: { sessionId: string; question: string },
    credential: ChannelCredential,
    signal: AbortSignal,
  ): Promise<SessionBtwResult>
}

type Feedback = Pick<Runner, 'claim' | 'sendMessage'>

async function approvalFeedback(
  feedback: Feedback,
  event: CardActionEvent,
  ref: MessageRef,
  current: () => boolean,
  markdown: string,
) {
  if (!current() || !(await feedback.claim(event)) || !current()) return
  const target: ChatTarget = {
    chatId: event.chat.id,
    accountId: event.accountId,
    chatType: event.chat.type === 'dm' ? 'dm' : 'group',
    ...(event.chat.threadId === undefined ? {} : { threadId: event.chat.threadId }),
  }
  await feedback.sendMessage(
    target,
    { blocks: [{ kind: 'text', markdown }], replyTo: ref },
    `approval-feedback:${event.accountId}:${event.eventId}`,
    () => {
      if (!current()) throw new Error('The channel binding changed')
      return target
    },
  )
}

export async function handleInteraction(input: {
  event: ChannelEvent
  adapter: ChannelAdapter
  refs: RefStore
  admission: InteractionAdmission
  routes(): readonly InteractionRoute[]
  feedback: Feedback
  allowFrom: readonly string[]
  flush(key: string): Promise<void>
}): Promise<boolean> {
  const { event, adapter } = input
  if (event.kind !== 'cardAction') return false
  const surface = adapter.onSurfaceAction?.(event)
  const approval = adapter.onApprovalAction(event)
  if (!surface && (!approval || !('decisionKey' in approval))) return false
  const credential = whitelistCredential(
    adapter.credentialOf(event),
    adapter.manifest.credentials.exposes,
  ).cred
  if (
    !event.eventId ||
    credential.kind !== 'channel' ||
    credential.channel !== adapter.manifest.id ||
    credential.accountId !== event.accountId ||
    credential.userId !== event.sender.userId ||
    credential.chatId !== event.chat.id ||
    !credential.userId ||
    (input.allowFrom.length && !input.allowFrom.includes(credential.userId))
  )
    return true
  const decision = approval && 'decisionKey' in approval ? decisionRef(approval.decisionKey) : undefined
  if (
    !surface &&
    (!decision || !approval || !['allowed-once', 'allowed-session', 'rejected'].includes(approval.verdict))
  )
    return true
  for (const route of input.routes()) {
    if (route.closedOnly && surface) continue
    if (surface && surface.sessionId !== route.sessionId) continue
    if (decision && decision.sessionId !== route.sessionId) continue
    const part = [...input.refs.forSession(route.key, route.sessionId).values()]
      .flatMap((row) => (row.complete ? row.parts : []))
      .find(
        (part) =>
          part.accountId === event.accountId &&
          part.ref.chatId === event.chat.id &&
          (part.ref.cardBizId ?? part.ref.messageId) === event.cardBizId &&
          (surface
            ? part.subject?.kind === 'surface' &&
              part.subject.surfaceId === surface.surfaceId &&
              part.subject.revision === surface.revision &&
              part.subject.actionId === surface.actionId
            : approval &&
              'decisionKey' in approval &&
              (part.closedApproval === approval.decisionKey ||
                (!route.closedOnly &&
                  part.subject?.kind === 'approval' &&
                  part.subject.decisionKey === approval.decisionKey))),
      )
    if (!part) continue
    const current = () =>
      input.routes().some(({ key, sessionId }) => key === route.key && sessionId === route.sessionId)
    if (!surface && part.closedApproval) {
      await approvalFeedback(
        input.feedback,
        event,
        part.ref,
        current,
        '这张审批卡已失效或已处理，请在 AGH 查看。',
      )
      return true
    }
    const commandId = createHash('sha256')
      .update(
        JSON.stringify([
          adapter.manifest.id,
          event.accountId,
          route.key,
          surface ? event.eventId : [decision?.id, decision?.revision, approval?.verdict],
          surface ? 'surface' : 'approval',
          credential.userId,
        ]),
      )
      .digest('hex')
    try {
      if (surface) await input.admission.surface({ ...surface, commandId }, credential)
      else if (approval && decision) {
        try {
          await input.admission.approval(
            { ...decision, commandId, response: { option: approval.verdict, value: null } },
            credential,
          )
        } catch (error) {
          const rejection = error as { code?: string; data?: { code?: string } }
          const code = rejection?.data?.code ?? rejection?.code
          if (code !== 'E_RELATION' && code !== 'E_CAS' && code !== 'CAPABILITY_DENIED') throw error
          await approvalFeedback(
            input.feedback,
            event,
            part.ref,
            current,
            '这张审批卡当前无法处理，请在 AGH 查看。',
          )
        }
      }
    } finally {
      await input.flush(route.key)
    }
    return true
  }
  return true
}
