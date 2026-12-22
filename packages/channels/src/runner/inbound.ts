import { createHash } from 'node:crypto'
import type { ChannelAuthFirstMessage } from '@agnes/extension-api'
import { AGNES_ERRORS, attachmentErrorCode } from '@agnes/protocol'
import { JsonRpcError } from '@agnes/sdk'
import type {
  ChannelAdapter,
  ChannelCredential,
  ChannelEvent,
  ChatTarget,
  InboundIntent,
  MessageRef,
} from '../adapter.js'
import { whitelistCredential } from '../adapter.js'
import { isApprovalText } from './approval.js'
import { decideAttention } from './attention.js'
import { parseCommand, runCommand } from './commands.js'
import type { RunnerConfig } from './config.js'
import { historyRefusalText, shouldAck } from './notices.js'
import type { Outbound } from './outbound.js'
import type { RefStore } from './ref-store.js'
import type { BoundSession, SessionCache } from './session-cache.js'

export { SessionCache } from './session-cache.js'

export function commandIdFor(sessionKey: string, messageId: string): string {
  return createHash('sha256').update(`${sessionKey}\n${messageId}`).digest('hex')
}

type Log = {
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
}

type CachePort = Pick<SessionCache, 'get' | 'busy' | 'current' | 'markParticipant' | 'unmarkParticipant'>
const MAX_CAPACITY_REPLIES = 16

export type InboundDeps = {
  adapter: ChannelAdapter
  claim: { once(kind: string, value: string, expiresAtMs?: number): Promise<boolean> }
  receipts?: Pick<RefStore, 'inboundReceipt' | 'beginInbound' | 'completeInbound'>
  joinParticipant?: (sessionId: string, credential: ChannelCredential) => Promise<void>
  cache: CachePort
  queueWhileBusy?: boolean
  config: {
    allowFrom: string[]
    requireMention: boolean
    tenant: string
    agent: string
    ackReaction?: RunnerConfig['ackReaction']
  }
  log: Log
  onCreated?: (key: string, session: BoundSession) => void
  onSession?: (key: string, session: BoundSession, chat: ChatTarget, requesterUserId: string) => void
  handleText?: (
    key: string,
    session: BoundSession,
    event: Extract<ChannelEvent, { kind: 'message' }>,
    isRouteLive: () => boolean,
  ) => Promise<boolean>
  onNewSession?: (oldKey: string) => Promise<void>
  onHistoryRefused?: (key: string) => void
  canRoute?: (key: string, session?: BoundSession) => boolean
  assertSendable?: () => void
  sendRetry?: Outbound['sendMessage']
  onSent?: (ref: MessageRef) => void
  signal?: AbortSignal
  maxPendingLanes?: number
  ackTimeoutMs?: number
}

export class Inbound {
  private readonly paused = new Set<string>()
  async pause(key: string): Promise<void> {
    this.paused.add(key)
    await this.lanes.get(key)?.catch(() => undefined)
  }
  resume(key: string): void {
    this.paused.delete(key)
  }
  ready(key: string): boolean {
    return !this.paused.has(key) && !this.refused.has(key)
  }

  /** A durably staged binding input retries the same native command, even after losing its reply. */
  async submitBindingMessage(
    key: string,
    sessionId: string,
    accountId: string,
    message: ChannelAuthFirstMessage,
  ) {
    const session = this.dependencies.cache.current(key)
    if (session?.id !== sessionId) return false
    await this.joinParticipant(key, sessionId, {
      kind: 'channel',
      channel: this.dependencies.adapter.manifest.id,
      accountId,
      userId: message.userId,
      chatId: message.chatId,
      chatType: 'dm',
      raw: {},
    })
    try {
      return await this.submit(
        session,
        { sessionKey: key, messageId: message.messageId, content: message.content },
        false,
      )
    } catch {
      this.safeWarn('channel binding input could not be submitted', { sessionKey: key })
      return false
    }
  }
  private readonly lanes = new Map<string, Promise<void>>()
  // Keep refusals even after cache eviction: queued/new messages must never reopen that history.
  private readonly refused = new Set<string>()
  private readonly retryNotices = new Set<Promise<void>>()

  constructor(private readonly dependencies: InboundDeps) {}

  handle(event: ChannelEvent, routeStillLive?: () => boolean): Promise<void> {
    const intent = this.toSession(event)
    if (intent === null || this.paused.has(intent.sessionKey)) return Promise.resolve()
    if (this.refused.has(intent.sessionKey) && !isNewSession(intent)) return Promise.resolve()

    const maxPendingLanes = Math.max(1, this.dependencies.maxPendingLanes ?? 1_024)
    // Refusal markers are not evicted to make room; at capacity, fail closed for new routes.
    if (
      !this.lanes.has(intent.sessionKey) &&
      !this.refused.has(intent.sessionKey) &&
      this.dependencies.cache.current(intent.sessionKey) === undefined &&
      this.lanes.size + this.refused.size >= maxPendingLanes
    ) {
      return this.replyAtCapacity(event, routeStillLive, intent)
    }
    const previous = this.lanes.get(intent.sessionKey) ?? Promise.resolve()
    let current: Promise<void>
    current = previous
      .catch(() => undefined)
      .then(() => this.process(event, intent))
      .catch(async (error: unknown) => {
        if (!(await this.refuseHistory(intent.sessionKey, chatTarget(event), error))) throw error
      })
      .finally(() => {
        if (this.lanes.get(intent.sessionKey) === current) this.lanes.delete(intent.sessionKey)
      })
    this.lanes.set(intent.sessionKey, current)
    return current
  }

  async replyAtCapacity(event: ChannelEvent, routeStillLive?: () => boolean, admittedIntent?: InboundIntent) {
    this.safeWarn(
      admittedIntent
        ? 'channel inbound lane capacity reached; dropping event'
        : 'channel inbound task capacity reached; dropping event',
      { eventId: event.eventId },
    )
    const { adapter, config, sendRetry } = this.dependencies
    if (
      !sendRetry ||
      this.retryNotices.size >= MAX_CAPACITY_REPLIES ||
      event.kind !== 'message' ||
      event.groupQuestion ||
      event.sender.kind === 'bot' ||
      adapter.renderPassiveReply ||
      isApprovalText(event.text) ||
      (config.allowFrom.length > 0 && !config.allowFrom.includes(event.sender.userId))
    )
      return

    try {
      const intent = admittedIntent ?? this.toSession(event)
      if (!intent) return
      const attention =
        adapter.attention?.(event) ?? decideAttention(event, config, intent.kind === 'command')
      const live = () =>
        !this.isStopped() &&
        this.canSendAdapter() &&
        this.ready(intent.sessionKey) &&
        this.canRoute(intent.sessionKey) &&
        (routeStillLive?.() ?? true)
      if (attention !== 'respond' || !live()) return
      const notice = Promise.resolve().then(async () => {
        if (!(await this.claim(intent)) || !live()) return
        const target = chatTarget(event)
        await sendRetry(
          target,
          {
            blocks: [{ kind: 'text', markdown: '当前消息处理繁忙，请稍后重新发送。' }],
            replyTo: { chatId: event.chat.id, messageId: event.messageId, accountId: event.accountId },
          },
          `inbound-capacity:${event.accountId}:${event.eventId}`,
          () => {
            if (!live()) throw new Error('The channel route changed')
            return target
          },
        )
      })
      this.retryNotices.add(notice)
      try {
        await notice
      } finally {
        this.retryNotices.delete(notice)
      }
    } catch {
      this.safeWarn('channel inbound retry notice delivery failed', { eventId: event.eventId })
    }
  }

  pendingRetryNotices(): Iterable<Promise<void>> {
    return this.retryNotices
  }

  async refuseHistory(key: string, target: ChatTarget, error: unknown): Promise<boolean> {
    const text = historyRefusalText(error)
    if (text === null) return false
    if (this.refused.has(key)) return true
    this.refused.add(key)
    const sessionId = this.dependencies.cache.current(key)?.id ?? key
    this.dependencies.onHistoryRefused?.(key)
    if (this.dependencies.adapter.renderPassiveReply || this.isStopped() || !this.canSendAdapter())
      return true
    try {
      this.dependencies.assertSendable?.()
      // One delivery attempt, with a stable id for adapters that support deduplication. A send
      // failure must neither retry the session nor erase its terminal marker.
      const ref = await this.dependencies.adapter.send(
        { ...target, deliveryKey: commandIdFor(sessionId, 'history-refusal') },
        { blocks: [{ kind: 'text', markdown: text }] },
      )
      this.dependencies.onSent?.(ref)
    } catch {
      this.safeWarn('channel history refusal notice delivery failed')
    }
    return true
  }

  private async process(event: ChannelEvent, intent: InboundIntent): Promise<void> {
    if (this.paused.has(intent.sessionKey) || !this.canRoute(intent.sessionKey)) return
    if (
      this.isStopped() ||
      !this.canSendAdapter() ||
      (this.refused.has(intent.sessionKey) && !isNewSession(intent))
    )
      return
    const attention =
      this.dependencies.adapter.attention?.(event) ??
      decideAttention(event, this.dependencies.config, intent.kind === 'command')
    const possibleApproval =
      !this.dependencies.adapter.renderPassiveReply && event.kind === 'message' && isApprovalText(event.text)
    if (attention !== 'respond' && !possibleApproval) return
    const command =
      intent.kind === 'command' && intent.command !== undefined
        ? parseCommand(`/${intent.command.name} ${intent.command.args.join(' ')}`)
        : null
    const receipts = this.dependencies.receipts
    const receiptKey =
      receipts &&
      event.kind === 'message' &&
      !possibleApproval &&
      !command &&
      !this.refused.has(intent.sessionKey)
        ? JSON.stringify([event.accountId, event.eventId])
        : undefined

    if (
      (receiptKey === undefined
        ? !(await this.claim(intent))
        : receipts?.inboundReceipt(receiptKey)?.complete === 1) ||
      !this.canSendAdapter() ||
      this.paused.has(intent.sessionKey) ||
      !this.canRoute(intent.sessionKey)
    )
      return

    if (this.refused.has(intent.sessionKey)) {
      if (this.dependencies.adapter.renderPassiveReply) return
      if (this.dependencies.onNewSession === undefined) return
      if (
        this.isStopped() ||
        !this.canSendAdapter() ||
        this.paused.has(intent.sessionKey) ||
        !this.canRoute(intent.sessionKey)
      )
        return
      await this.dependencies.onNewSession(intent.sessionKey)
      if (
        this.isStopped() ||
        !this.canSendAdapter() ||
        this.paused.has(intent.sessionKey) ||
        !this.canRoute(intent.sessionKey)
      )
        return
      this.refused.delete(intent.sessionKey)
      const ref = await this.dependencies.adapter.send(chatTarget(event), {
        blocks: [{ kind: 'text', markdown: '已开始新会话' }],
        ephemeral: true,
      })
      this.dependencies.onSent?.(ref)
      return
    }

    if (
      event.kind === 'message' &&
      this.dependencies.adapter.capabilities().reactions === true &&
      this.dependencies.adapter.react !== undefined &&
      shouldAck(
        this.dependencies.config.ackReaction ?? 'off',
        event.chat.type,
        event.mentions.bot || event.mentions.replyToBot || event.mentions.quoteBot,
      )
    ) {
      this.acknowledge(event, intent.sessionKey)
    }

    const { session, created } = await this.dependencies.cache.get(intent.sessionKey)
    const isRouteLive = () =>
      this.canSendAdapter() &&
      !this.paused.has(intent.sessionKey) &&
      !this.refused.has(intent.sessionKey) &&
      this.dependencies.cache.current(intent.sessionKey) === session &&
      this.canRoute(intent.sessionKey, session)
    if (!isRouteLive()) return
    if (
      possibleApproval &&
      event.kind === 'message' &&
      (await this.dependencies.handleText?.(intent.sessionKey, session, event, isRouteLive))
    ) {
      return
    }
    if (!isRouteLive()) return
    if (attention !== 'respond') return
    if (created) this.dependencies.onCreated?.(intent.sessionKey, session)
    const credential = whitelistCredential(
      intent.credential,
      this.dependencies.adapter.manifest.credentials.exposes,
    ).cred
    this.dependencies.onSession?.(
      intent.sessionKey,
      session,
      {
        chatId: event.chat.id,
        accountId: event.accountId,
        ...(event.chat.threadId === undefined ? {} : { threadId: event.chat.threadId }),
      },
      credential.userId,
    )
    await this.joinParticipant(intent.sessionKey, session.id, credential)
    if (!isRouteLive()) return

    if (command !== null) {
      if (this.dependencies.adapter.renderPassiveReply) return
      const openNew = this.dependencies.onNewSession
      const text = await runCommand(command, {
        session,
        ...(openNew ? { newSession: () => openNew(intent.sessionKey) } : {}),
      })
      if (
        !this.canSendAdapter() ||
        this.paused.has(intent.sessionKey) ||
        !this.canRoute(intent.sessionKey, command.name === 'new' ? undefined : session)
      )
        return
      const ref = await this.dependencies.adapter.send(
        {
          chatId: event.chat.id,
          accountId: event.accountId,
          ...(event.chat.threadId === undefined ? {} : { threadId: event.chat.threadId }),
        },
        { blocks: [{ kind: 'text', markdown: text }], ephemeral: true },
      )
      this.dependencies.onSent?.(ref)
      return
    }

    if (receiptKey !== undefined) {
      const receipt = receipts?.beginInbound(receiptKey, session.id)
      if (receipt && (receipt.complete || receipt.sessionId !== session.id)) return
    }
    if ((await this.dispatch(session, intent)) && receiptKey !== undefined)
      receipts?.completeInbound(receiptKey)
  }

  private toSession(event: ChannelEvent): InboundIntent | null {
    return this.dependencies.adapter.toSession(event, {
      tenant: this.dependencies.config.tenant,
      agent: this.dependencies.config.agent,
    })
  }

  private async claim(intent: InboundIntent): Promise<boolean> {
    const key = `${this.dependencies.adapter.manifest.id}:${intent.credential.accountId}:${intent.eventId}`
    try {
      return await this.dependencies.claim.once('channel-event', key)
    } catch {
      this.safeWarn('channel event claim unavailable; treating event as already processed')
      return false
    }
  }

  private async dispatch(session: BoundSession, intent: InboundIntent): Promise<boolean> {
    try {
      return await this.submit(session, intent)
    } catch (error) {
      const reason = attachmentErrorCode(error)
      if (
        !(error instanceof JsonRpcError) ||
        !['ATTACHMENT_DATA', 'ATTACHMENT_PIXELS', 'ATTACHMENT_MIME'].includes(reason ?? '') ||
        !intent.content.some((block) => block.type === 'image')
      )
        throw error
      // A definitive image-admission refusal may degrade to ordinary files. Never retry uncertain
      // submissions, quotas, authorization failures or storage outages under a new command id.
      return this.submit(session, {
        ...intent,
        messageId: `${intent.messageId}:image-as-file`,
        content: [
          ...intent.content.map((block, index) =>
            block.type === 'image'
              ? {
                  ...block,
                  type: 'file' as const,
                  name: `channel-image-${index + 1}.${block.mimeType === 'image/png' ? 'png' : 'jpg'}`,
                }
              : block,
          ),
          { type: 'text', text: '[渠道图片未能作为视觉输入接收，已按普通附件保存；尚未识别图片内容。]' },
        ],
      })
    }
  }

  private async joinParticipant(sessionKey: string, sessionId: string, credential: ChannelCredential) {
    if (
      !this.dependencies.joinParticipant ||
      !this.dependencies.cache.markParticipant(sessionKey, credential.userId)
    )
      return
    try {
      await this.dependencies.joinParticipant(sessionId, credential)
    } catch {
      this.dependencies.cache.unmarkParticipant(sessionKey, credential.userId)
      this.safeWarn('channel participant join failed', { sessionKey })
    }
  }

  private async submit(
    session: BoundSession,
    intent: Pick<InboundIntent, 'sessionKey' | 'messageId' | 'content'>,
    allowSteer = true,
  ): Promise<boolean> {
    if (
      !this.canSendAdapter() ||
      this.paused.has(intent.sessionKey) ||
      this.dependencies.cache.current(intent.sessionKey) !== session ||
      !this.canRoute(intent.sessionKey, session)
    )
      return false
    if (this.refused.has(intent.sessionKey)) return false
    // Correlation survives queuing and restart. This namespace prevents echo; it grants no authority.
    const options = { commandId: `channel:${commandIdFor(intent.sessionKey, intent.messageId)}` }
    if (allowSteer && !this.dependencies.queueWhileBusy && this.dependencies.cache.busy(intent.sessionKey)) {
      try {
        await session.steer(intent.content, options)
        return true
      } catch (error) {
        if (!(error instanceof JsonRpcError) || error.code !== AGNES_ERRORS.SESSION_BUSY) throw error
      }
    }
    if (
      this.refused.has(intent.sessionKey) ||
      !this.canSendAdapter() ||
      this.paused.has(intent.sessionKey) ||
      this.dependencies.cache.current(intent.sessionKey) !== session ||
      !this.canRoute(intent.sessionKey, session)
    )
      return false
    await session.followUp(intent.content, options)
    return true
  }

  private safeWarn(message: string, meta?: Record<string, unknown>): void {
    try {
      this.dependencies.log.warn(message, meta)
    } catch {
      // Diagnostics must not break or replay the session lane.
    }
  }

  private acknowledge(event: Extract<ChannelEvent, { kind: 'message' }>, sessionKey: string): void {
    const reaction = this.dependencies.adapter.react
    if (
      reaction === undefined ||
      this.isStopped() ||
      !this.canSendAdapter() ||
      this.paused.has(sessionKey) ||
      !this.canRoute(sessionKey)
    )
      return
    void settleReaction(
      Promise.resolve().then(() => {
        if (
          this.isStopped() ||
          !this.canSendAdapter() ||
          this.paused.has(sessionKey) ||
          !this.canRoute(sessionKey)
        )
          return
        return reaction.call(
          this.dependencies.adapter,
          { chatId: event.chat.id, messageId: event.messageId },
          '👀',
        )
      }),
      this.dependencies.ackTimeoutMs ?? 1_000,
      this.dependencies.signal,
    ).catch(() => this.safeWarn('channel acknowledgement reaction failed', { eventId: event.eventId }))
  }

  private canRoute(key: string, session?: BoundSession): boolean {
    try {
      return this.dependencies.canRoute?.(key, session) ?? true
    } catch {
      return false
    }
  }

  private canSendAdapter(): boolean {
    try {
      this.dependencies.assertSendable?.()
      return true
    } catch {
      return false
    }
  }

  private isStopped(): boolean {
    return this.dependencies.signal?.aborted === true
  }
}

function isNewSession(intent: InboundIntent): boolean {
  return intent.kind === 'command' && intent.command?.name === 'new'
}

function chatTarget(event: ChannelEvent): ChatTarget {
  return {
    chatId: event.chat.id,
    accountId: event.accountId,
    ...(event.chat.type !== 'thread' ? { chatType: event.chat.type } : {}),
    ...(event.chat.threadId === undefined ? {} : { threadId: event.chat.threadId }),
  }
}

function settleReaction(work: Promise<void>, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error?: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', aborted)
      if (error === undefined) resolve()
      else reject(error)
    }
    const aborted = (): void => finish()
    const timer = setTimeout(() => finish(new Error('channel acknowledgement reaction timed out')), timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', aborted, { once: true })
    void work.then(() => finish(), finish)
  })
}
