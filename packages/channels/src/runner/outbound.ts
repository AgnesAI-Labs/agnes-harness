import type { ChannelAttachmentVerbosity } from '@agnes/extension-api'
import type { ChannelCapabilities, ChannelManifest, UITimeline } from '@agnes/protocol'
import type { Session } from '@agnes/sdk'
import type { Block, ChannelAdapter, ChannelMessage, ChatTarget, MessageRef } from '../adapter.js'
import { hydrateOutboundMessage, type ReadChannelArtifact } from '../artifact-delivery.js'
import { type DegradedCap, degrade } from '../degrade.js'
import { backoffDelays } from './backoff.js'
import type { RunnerConfig } from './config.js'
import type { ChannelDeliverableProgress, ChannelDeliverableSession } from './deliverables.js'
import { completedReplies, contentHash, splitChannelMessage, stale } from './draw.js'
import { historyRefusalText } from './notices.js'
import { normalOutboundMessages, type OutboundMessage, surfaceOutboundMessages } from './outbound-messages.js'
import { checkOutboundProjection, type OutboundProjectionCut } from './outbound-projection.js'
import { legacyIntentIsCurrent, settledApprovalIds } from './outbound-recovery.js'
import { passiveIntentIsCurrent, renderPassiveReplies, sendChannelSessionPiece } from './passive-replies.js'
import {
  type DeliveryRefRow,
  type RefPart,
  type RefStore,
  type SendIntent,
  sameDeliveryTarget,
} from './ref-store.js'
import type { SessionCache } from './session-cache.js'
import { chunkText, replaceLoneSurrogates, TokenBucket } from './throttle.js'

type Log = {
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
}

type OutboundSession = Pick<Session, 'id' | 'events' | 'projectUI'> &
  Partial<Pick<Session, 'projectUIPatch' | 'uiRead'>> &
  ChannelDeliverableSession

type OutboundDeps = {
  adapter: ChannelAdapter
  refs: RefStore
  cache: Pick<SessionCache, 'markTurn'>
  cfg: Pick<RunnerConfig, 'outbound'>
  caps: ChannelCapabilities
  limits: ChannelManifest['limits']
  log: Log
  debounceMs?: number
  artifactsUrl?: string
  /** Test seam; production deliberately remains one message per session per second. */
  rates?: { sessionPerSec?: number }
  noticeRetry?: { attempts?: number; baseMs?: number; maxMs?: number; jitter?: () => number }
  stopSettleMs?: number
  maxDetachedWork?: number
  /** Bound sessions reconcile missed live notifications without replaying delivered nodes. */
  reconcileMs?: number
  nativeInteractions?: boolean
  onHistoryRefused?: (key: string, error: unknown) => Promise<boolean>
  assertSendable?: () => void
  onSent?: (ref: MessageRef) => void
  readArtifact?: ReadChannelArtifact
}

type Watermark = Pick<UITimeline, 'generation' | 'upto'>
type FlushReason = 'gap' | 'generationChanged' | 'event'
// Stagger the full projection audit across twelve polling rounds.
const FULL_RECONCILE_EVERY = 12

type Lane = {
  afterSeq: number | undefined
  deliveryEpoch: string | null | undefined
  interactionsOnly: boolean
  finalSummary: boolean
  verbosity: ChannelAttachmentVerbosity
  assertCurrent?: () => Promise<void>
  session: OutboundSession
  chat: ChatTarget
  timer?: ReturnType<typeof setTimeout>
  bucket: TokenBucket
  flushing: Promise<void>
  stop: AbortController
  degraded: Set<DegradedCap>
  watermark?: Watermark
  quietProjection?: OutboundProjectionCut
  patchUnavailable?: boolean
  deliveredFiles?: ChannelDeliverableProgress
  pumping?: Promise<void>
  reconcileTimer?: ReturnType<typeof setInterval>
  reconciling?: boolean
  reconcilePhase: number
}

export class Outbound {
  private readonly lanes = new Map<string, Lane>()
  private readonly detachedPumps = new Set<Promise<void>>()
  private readonly accountBucket: TokenBucket
  private readonly chatBuckets = new Map<string, TokenBucket>()
  private readonly posts = new Map<string, Promise<MessageRef>>()
  private readonly direct = new AbortController()
  private stopped = false
  private halted = false
  private nextReconcilePhase = 0
  onDegraded?: (sessionKey: string, capability: DegradedCap) => void

  constructor(private readonly dependencies: OutboundDeps) {
    const rate = dependencies.limits.rate?.perAccountPerSec ?? 20
    this.accountBucket = new TokenBucket({ tokensPerSecond: rate, capacity: Math.max(1, rate) })
  }

  attach(
    sessionKey: string,
    session: OutboundSession,
    chat: ChatTarget,
    afterSeq?: number,
    interactionsOnly = false,
    assertCurrent?: () => Promise<void>,
    options?: {
      verbosity?: ChannelAttachmentVerbosity
      finalSummary?: boolean
      deliveryEpoch?: string | null
    },
  ): void {
    if (this.stopped || this.halted || this.lanes.has(sessionKey)) return
    const lane: Lane = {
      afterSeq,
      deliveryEpoch: options?.deliveryEpoch,
      interactionsOnly,
      finalSummary: options?.finalSummary ?? false,
      verbosity: options?.verbosity ?? 'verbose',
      ...(assertCurrent ? { assertCurrent } : {}),
      session,
      chat,
      bucket: new TokenBucket({
        tokensPerSecond: this.dependencies.rates?.sessionPerSec ?? 1,
        capacity: 1,
      }),
      flushing: Promise.resolve(),
      stop: new AbortController(),
      degraded: new Set(),
      reconcilePhase: this.nextReconcilePhase,
    }
    this.nextReconcilePhase = (this.nextReconcilePhase + 1) % FULL_RECONCILE_EVERY
    this.lanes.set(sessionKey, lane)
    lane.pumping = this.pump(sessionKey, lane)
    lane.reconcileTimer = setInterval(() => {
      if (!this.isCurrent(sessionKey, lane) || lane.reconciling) return
      lane.reconciling = true
      void this.queueFlush(sessionKey, 'periodic')
        .catch(() => this.safeError('channel bound session reconciliation failed', { sessionKey }))
        .finally(() => {
          lane.reconciling = false
        })
    }, this.dependencies.reconcileMs ?? 5000)
    lane.reconcileTimer.unref()
  }

  detach(sessionKey: string, options: { retire?: boolean } = {}): void {
    const lane = this.lanes.get(sessionKey)
    if (lane === undefined) return
    lane.stop.abort()
    if (options.retire === true) this.dependencies.refs.retireSession(sessionKey, lane.session.id)
    if (lane.timer !== undefined) clearTimeout(lane.timer)
    if (lane.reconcileTimer !== undefined) clearInterval(lane.reconcileTimer)
    this.lanes.delete(sessionKey)
    this.trackDetached(lane.flushing)
    if (lane.pumping !== undefined) this.trackDetached(lane.pumping)
  }

  async detachAndWait(key: string): Promise<void> {
    const pending = this.lanes.get(key)?.flushing
    this.detach(key)
    await pending?.catch(() => undefined)
  }

  keys(): string[] {
    return [...this.lanes.keys()]
  }

  attached(key: string, sessionId: string): boolean {
    const lane = this.lanes.get(key)
    return lane !== undefined && lane.session.id === sessionId && this.isCurrent(key, lane)
  }

  updateTarget(sessionKey: string, chat: ChatTarget): void {
    const lane = this.lanes.get(sessionKey)
    if (lane !== undefined) {
      lane.chat = { ...lane.chat, ...chat }
      delete lane.quietProjection
    }
  }

  flushSession(sessionId: string, reason: 'gap' | 'generationChanged'): Promise<void> {
    const matches = [...this.lanes]
      .filter(([, lane]) => lane.session.id === sessionId)
      .map(([key]) => this.flush(key, { reason }))
    return Promise.all(matches).then(() => undefined)
  }

  /**
   * One message to a chat outside any session lane: a paired plugin service's send, or a reply to its
   * owner. It shares the account rate with session lanes and keeps one message per second per chat.
   */
  async sendDirect(chat: ChatTarget, block: Block, deliveryKey: string): Promise<MessageRef> {
    this.dependencies.assertSendable?.()
    return this.sendThrottled(chat, this.renderDirect(block), deliveryKey)
  }

  /**
   * A whole message outside any session lane, degraded and split into parts exactly as a session
   * reply is, each part throttled as `sendDirect`. Part `i > 0` sends under `<deliveryKey>:<i>`.
   */
  async sendMessage(
    chat: ChatTarget,
    message: ChannelMessage,
    deliveryKey?: string,
    beforeSend?: () => ChatTarget,
  ): Promise<MessageRef> {
    this.dependencies.assertSendable?.()
    if (this.stopped || this.halted) throw new Error('channel outbound stopped')
    const pieces = splitChannelMessage(
      degrade(message, this.dependencies.caps, { limits: this.dependencies.limits }).msg,
      this.dependencies.limits,
    )
    const deliver = async () => {
      let first: MessageRef | undefined
      for (const [index, piece] of pieces.entries()) {
        const key = deliveryKey === undefined || index === 0 ? deliveryKey : `${deliveryKey}:${index}`
        const ref = await this.sendThrottled(chat, piece, key, beforeSend)
        first ??= ref
      }
      if (first === undefined) throw new Error('channel outbound message has no blocks')
      return first
    }
    // Wait for every piece of this chat's previous post, including a failed last piece.
    const previous = this.posts.get(chat.chatId)
    const post = previous ? previous.then(deliver, deliver) : deliver()
    this.posts.set(chat.chatId, post)
    try {
      return await post
    } finally {
      if (this.posts.get(chat.chatId) === post) this.posts.delete(chat.chatId)
    }
  }

  private async sendThrottled(
    chat: ChatTarget,
    message: ChannelMessage,
    deliveryKey?: string,
    beforeSend?: () => ChatTarget,
  ) {
    this.dependencies.assertSendable?.()
    if (this.stopped || this.halted) throw new Error('channel outbound stopped')
    let bucket = this.chatBuckets.get(chat.chatId)
    if (bucket === undefined) {
      if (this.chatBuckets.size >= 1024) {
        const oldest = this.chatBuckets.keys().next()
        if (!oldest.done) this.chatBuckets.delete(oldest.value)
      }
      bucket = new TokenBucket({ tokensPerSecond: this.dependencies.rates?.sessionPerSec ?? 1, capacity: 1 })
      this.chatBuckets.set(chat.chatId, bucket)
    }
    await this.takeTokens(bucket, this.direct.signal)
    this.dependencies.assertSendable?.()
    if (this.stopped || this.halted) throw new Error('channel outbound stopped')
    const { deliveryKey: _replaced, ...target } = beforeSend ? beforeSend() : chat
    const ref = await this.dependencies.adapter.send(
      deliveryKey === undefined ? target : { ...target, deliveryKey },
      message,
    )
    this.dependencies.onSent?.(ref)
    return ref
  }

  async updateDirect(ref: MessageRef, block: Block): Promise<void> {
    this.dependencies.assertSendable?.()
    if (this.stopped || this.halted) throw new Error('channel outbound stopped')
    await this.dependencies.adapter.update(ref, this.renderDirect(block))
  }

  private renderDirect(block: Block): ChannelMessage {
    const { msg } = degrade({ blocks: [block] }, this.dependencies.caps, { limits: this.dependencies.limits })
    const [rendered] = msg.blocks
    if (rendered?.kind === 'text')
      return { ...msg, blocks: [{ ...rendered, markdown: replaceLoneSurrogates(rendered.markdown) }] }
    return msg
  }

  halt(): void {
    this.halted = true
    this.direct.abort()
    for (const key of this.keys()) this.detach(key)
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.direct.abort()
    const pending = [
      ...this.detachedPumps,
      ...[...this.lanes.values()].flatMap((lane) => [lane.flushing, lane.pumping]),
    ]
    for (const key of this.keys()) this.detach(key)
    const timer = new AbortController()
    await Promise.race([
      Promise.allSettled(pending),
      delay(this.dependencies.stopSettleMs ?? 1_000, timer.signal),
    ]).finally(() => timer.abort())
  }

  flush(sessionKey: string, options: { reason?: FlushReason } = {}): Promise<void> {
    return this.queueFlush(sessionKey, options.reason ?? 'event')
  }

  private queueFlush(sessionKey: string, reason: FlushReason | 'periodic'): Promise<void> {
    const lane = this.lanes.get(sessionKey)
    if (lane === undefined) return Promise.resolve()
    lane.flushing = lane.flushing
      .catch(() => undefined)
      .then(() => {
        if (reason === 'gap' || reason === 'generationChanged') delete lane.patchUnavailable
        return this.render(sessionKey, lane, reason === 'periodic')
      })
      .catch(async (error: unknown) => {
        if (!this.isCurrent(sessionKey, lane)) {
          if (historyRefusalText(error) !== null) return
          throw error
        }
        if (!(await this.dependencies.onHistoryRefused?.(sessionKey, error))) throw error
      })
    return lane.flushing
  }

  sendNotice(sessionKey: string, message: ChannelMessage, deliveryKey: string): Promise<void> {
    const lane = this.lanes.get(sessionKey)
    if (
      this.dependencies.adapter.renderPassiveReply ||
      lane === undefined ||
      !this.isCurrent(sessionKey, lane)
    )
      return Promise.resolve()
    lane.flushing = lane.flushing
      .catch(() => undefined)
      .then(async () => {
        if (!this.isCurrent(sessionKey, lane)) return
        const retry = this.dependencies.noticeRetry
        const attempts = Math.max(1, Math.min(10, Math.floor(retry?.attempts ?? 3)))
        const delays = backoffDelays(retry)
        for (let attempt = 1; attempt <= attempts; attempt++) {
          try {
            this.dependencies.assertSendable?.()
            if (this.stopped || this.halted) throw new Error('channel outbound stopped')
            await this.take(lane)
            this.dependencies.assertSendable?.()
            if (this.stopped || this.halted) throw new Error('channel outbound stopped')
            const ref = await this.dependencies.adapter.send({ ...lane.chat, deliveryKey }, message)
            this.dependencies.onSent?.(ref)
            return
          } catch (error) {
            if (!this.isCurrent(sessionKey, lane) || attempt === attempts) throw error
            this.dependencies.assertSendable?.()
            await delay(delays.next().value, lane.stop.signal)
          }
        }
      })
    return lane.flushing
  }

  private async pump(sessionKey: string, lane: Lane): Promise<void> {
    let failures = 0
    while (this.isCurrent(sessionKey, lane)) {
      try {
        const iterator = lane.session.events()[Symbol.asyncIterator]()
        try {
          while (true) {
            const item = await nextEvent(iterator, lane.stop.signal)
            if (item.done) throw new Error('channel outbound event stream ended')
            const event = item.value
            if (!this.isCurrent(sessionKey, lane)) return
            failures = 0
            if (event.type === 'turn/start') this.dependencies.cache.markTurn(sessionKey, true)
            if (event.type === 'turn/end') {
              this.dependencies.cache.markTurn(sessionKey, false)
              if (lane.timer !== undefined) clearTimeout(lane.timer)
              delete lane.timer
              this.flushInBackground(sessionKey)
              continue
            }
            if (lane.timer !== undefined) clearTimeout(lane.timer)
            lane.timer = setTimeout(() => {
              delete lane.timer
              this.flushInBackground(sessionKey)
            }, this.dependencies.debounceMs ?? 300)
          }
        } finally {
          if (iterator.return !== undefined) {
            await settleWithin(
              Promise.resolve(iterator.return()).then(() => undefined),
              this.dependencies.stopSettleMs ?? 1_000,
            )
          }
        }
      } catch (error) {
        if (!this.isCurrent(sessionKey, lane)) return
        delete lane.quietProjection
        delete lane.patchUnavailable
        if (await this.dependencies.onHistoryRefused?.(sessionKey, error)) return
        failures++
        this.safeError('channel outbound event pump failed; rebuilding iterator', {
          sessionKey,
          error: String(error),
          failures,
        })
        await delay(Math.min(1_000, 10 * 2 ** Math.min(failures - 1, 7)), lane.stop.signal).catch(
          () => undefined,
        )
      }
    }
  }

  private flushInBackground(sessionKey: string): void {
    void this.flush(sessionKey).catch((error) => {
      this.safeError('channel outbound flush failed', { sessionKey, error: String(error) })
    })
  }

  private async render(sessionKey: string, lane: Lane, periodic: boolean): Promise<void> {
    if (!this.isCurrent(sessionKey, lane)) return
    const cut = lane.quietProjection
    delete lane.quietProjection
    const chat = lane.chat
    await lane.assertCurrent?.()
    if (!this.isCurrent(sessionKey, lane)) return
    if (periodic) {
      lane.reconcilePhase = (lane.reconcilePhase + 1) % FULL_RECONCILE_EVERY
      if (lane.reconcilePhase !== 0 && cut && lane.chat === chat) {
        if (await this.reconcileQuiet(sessionKey, lane, cut)) return
      }
    }
    if (!this.isCurrent(sessionKey, lane)) return
    const timeline = await lane.session.projectUI(undefined, { surface: 'channel' })
    if (!this.isCurrent(sessionKey, lane) || stale(timeline, lane.watermark)) return
    lane.watermark = { generation: timeline.generation, upto: timeline.upto }
    const finalReplies = lane.finalSummary ? completedReplies(timeline) : undefined
    const settled = settledApprovalIds(timeline)
    const adapter = this.dependencies.adapter
    const passive = adapter.renderPassiveReply
      ? renderPassiveReplies(timeline, { ...lane, sessionKey }, adapter.renderPassiveReply.bind(adapter))
      : undefined
    for (const intent of this.dependencies.refs.intents(sessionKey, lane.session.id)) {
      if (!this.isCurrent(sessionKey, lane)) return
      const legacyCurrent =
        !passive &&
        lane.deliveryEpoch === null &&
        intent.deliveryEpoch === undefined &&
        (await legacyIntentIsCurrent(lane, intent, timeline, finalReplies))
      if (!this.isCurrent(sessionKey, lane)) return
      if (
        settled.has(intent.nodeId) ||
        (!legacyCurrent && intent.deliveryEpoch !== lane.deliveryEpoch) ||
        !sameDeliveryTarget(intent.target, lane.chat) ||
        (passive && !passiveIntentIsCurrent(lane.chat, intent, passive.get(intent.nodeId)))
      ) {
        this.dependencies.refs.clearIntent(sessionKey, lane.session.id, intent.nodeId)
        continue
      }
      await this.recoverIntent(sessionKey, lane, intent)
    }
    const known = this.dependencies.refs.forSession(sessionKey, lane.session.id, lane.chat)
    const projected = passive
      ? { messages: [...passive].map(([id, message]) => ({ id, message })), canReuseProjection: false }
      : await normalOutboundMessages(
          this.dependencies,
          sessionKey,
          lane,
          timeline,
          known,
          settled,
          finalReplies,
          () => this.isCurrent(sessionKey, lane),
        )
    if (!projected) return
    const complete = await this.deliverMessages(sessionKey, lane, projected.messages, known, settled)
    if (!this.isCurrent(sessionKey, lane)) return
    if ('fileProgress' in projected && projected.fileProgress) lane.deliveredFiles = projected.fileProgress
    if (
      complete &&
      projected.canReuseProjection &&
      lane.session.projectUIPatch &&
      !lane.patchUnavailable &&
      lane.chat === chat &&
      timeline.sessionId === lane.session.id
    ) {
      lane.quietProjection = {
        generation: timeline.generation,
        upto: timeline.upto,
        totalNodes: timeline.nodes.length,
      }
    }
  }

  private async reconcileQuiet(sessionKey: string, lane: Lane, cut: OutboundProjectionCut): Promise<boolean> {
    const { chat, session } = lane
    const status = await checkOutboundProjection(session, cut)
    if (!this.isCurrent(sessionKey, lane)) return true
    if (status === 'unsupported') lane.patchUnavailable = true
    if (status !== 'unchanged' || lane.chat !== chat) return false

    // The server cut covers the ledger, while receipts and surfaces have their own recovery paths.
    const known = this.dependencies.refs.forSurfaceReconciliation(sessionKey, session.id, chat)
    if (!known) return false
    const messages = await surfaceOutboundMessages(this.dependencies, lane, known, lane.deliveredFiles)
    if (!this.isCurrent(sessionKey, lane)) return true
    if (lane.chat !== chat) return false
    const complete = await this.deliverMessages(sessionKey, lane, messages, known)
    if (complete && this.isCurrent(sessionKey, lane) && lane.chat === chat) {
      lane.quietProjection = cut
    }
    return true
  }

  private async deliverMessages(
    sessionKey: string,
    lane: Lane,
    messages: OutboundMessage[],
    known: Map<string, DeliveryRefRow>,
    settled?: ReadonlySet<string>,
  ): Promise<boolean> {
    let complete = true
    for (const node of messages) {
      if (!this.isCurrent(sessionKey, lane)) return false
      const message = node.message
      const hash = contentHash(message)
      const previous = known.get(node.id)
      if (previous?.contentHash === hash && previous.complete) continue

      // An incomplete first delivery is still a new message on retry; changing degradation
      // semantics mid-revision would invalidate already persisted multipart progress.
      const updating = previous?.complete === true || previous?.isUpdate === true
      const hydrated = await hydrateOutboundMessage({
        sessionId: lane.session.id,
        message,
        caps: this.dependencies.caps,
        limits: this.dependencies.limits,
        ...(this.dependencies.readArtifact ? { readArtifact: this.dependencies.readArtifact } : {}),
        signal: lane.stop.signal,
        log: this.dependencies.log,
      })
      if (!this.isCurrent(sessionKey, lane)) return false
      const rendered = degrade(hydrated.message, this.dependencies.caps, {
        updating,
        limits: this.dependencies.limits,
      })
      const degradedCaps: DegradedCap[] = hydrated.degradedAttachment
        ? [...new Set<DegradedCap>([...rendered.degraded, 'attachment'])]
        : rendered.degraded
      this.recordDegradation(sessionKey, lane, degradedCaps)
      const delivered = await this.deliverNode(
        sessionKey,
        lane,
        node.id,
        hash,
        rendered.msg,
        previous,
        updating,
        settled?.has(node.id) ?? false,
      )
      if (!this.isCurrent(sessionKey, lane)) return false
      if (delivered) known.set(node.id, delivered)
      else complete = false
    }
    return complete
  }

  private async deliverNode(
    sessionKey: string,
    lane: Lane,
    nodeId: string,
    hash: string,
    message: ChannelMessage,
    previous: DeliveryRefRow | undefined,
    isUpdate: boolean,
    settledApproval: boolean,
  ): Promise<DeliveryRefRow | undefined> {
    const pieces = splitChannelMessage(message, this.dependencies.limits)
    const firstPiece = pieces[0]
    if (firstPiece === undefined) throw new Error('channel outbound message has no blocks')
    const canReuse = this.dependencies.caps.edit
    const continuing = previous?.contentHash === hash && !previous.complete
    const parts: RefPart[] = continuing || canReuse ? [...(previous?.parts ?? [])] : []
    const approvalIndex = settledApproval ? parts.findIndex((part) => part.subject?.kind === 'approval') : -1
    const updates = approvalIndex === -1 ? pieces.entries() : ([[approvalIndex, firstPiece]] as const)

    for (const [index, piece] of updates) {
      const pieceHash = contentHash(piece)
      const existing = parts[index]
      if (existing?.contentHash === pieceHash) continue
      this.dependencies.assertSendable?.()
      if (this.halted) throw new Error('channel outbound stopped')
      await this.take(lane)
      this.dependencies.assertSendable?.()
      if (this.halted) throw new Error('channel outbound stopped')
      let ref: MessageRef
      if (existing !== undefined && canReuse) {
        await this.dependencies.adapter.update(existing.ref, piece)
        ref = existing.ref
      } else {
        const target = {
          ...lane.chat,
          deliveryKey: `${sessionKey}\0${lane.session.id}\0${nodeId}\0${index}\0${pieceHash}`,
        }
        const hasBinaryFile = piece.blocks.some((block) => block.kind === 'file' && block.bytes !== undefined)
        if (!hasBinaryFile) {
          this.dependencies.refs.putIntent(sessionKey, lane.session.id, {
            nodeId,
            ...(lane.deliveryEpoch === undefined ? {} : { deliveryEpoch: lane.deliveryEpoch }),
            hash,
            index,
            pieceHash,
            piece,
            target,
            parts: [...parts],
            isUpdate,
          })
        }
        const sent = await sendChannelSessionPiece(this.dependencies.adapter, lane.chat, target, piece)
        if (!sent) {
          this.dependencies.refs.clearIntent(sessionKey, lane.session.id, nodeId)
          return
        }
        ref = sent
        this.dependencies.onSent?.(ref)
      }
      const interactive = piece.blocks.find((block) => block.kind === 'surface' || block.kind === 'approval')
      const subject =
        interactive?.kind === 'surface'
          ? {
              kind: 'surface' as const,
              surfaceId: interactive.surfaceId,
              revision: interactive.revision,
              ...(interactive.form.state === 'open' ? { actionId: interactive.form.actionId } : {}),
            }
          : interactive?.kind === 'approval' && interactive.decisionKey
            ? { kind: 'approval' as const, decisionKey: interactive.decisionKey }
            : undefined
      const accountId = approvalIndex === -1 ? (lane.chat.accountId ?? ref.accountId) : existing?.accountId
      const closing =
        approvalIndex !== -1 && existing?.subject?.kind === 'approval' ? existing.subject : undefined
      parts[index] = {
        ref,
        contentHash: pieceHash,
        ...(accountId ? { accountId } : {}),
        ...(subject ? { subject } : {}),
        ...(closing ? { closedApproval: closing.decisionKey } : {}),
      }
      // Closing a card is one edit. Clear its actionable subject only with the complete receipt.
      if (approvalIndex === -1) {
        this.persistProgress(sessionKey, lane, nodeId, hash, parts, false, isUpdate)
        if (this.isCurrent(sessionKey, lane))
          this.dependencies.refs.clearIntent(sessionKey, lane.session.id, nodeId)
      }
    }

    // There is no delete primitive. With edit support, neutralize obsolete tail chunks once,
    // then forget them. Without edit support a changed revision is sent exactly once as a new set.
    if (canReuse && approvalIndex === -1 && parts.length > pieces.length) {
      const tombstoneText = chunkText('↩ 内容已合并到上一条', this.dependencies.limits.textChars)[0]
      if (tombstoneText === undefined) throw new Error('channel outbound tombstone is empty')
      const tombstone: ChannelMessage = {
        blocks: [{ kind: 'text', markdown: tombstoneText }],
      }
      for (const extra of parts.slice(pieces.length)) {
        this.dependencies.assertSendable?.()
        if (this.halted) throw new Error('channel outbound stopped')
        await this.take(lane)
        this.dependencies.assertSendable?.()
        if (this.halted) throw new Error('channel outbound stopped')
        await this.dependencies.adapter.update(extra.ref, tombstone)
      }
      parts.length = pieces.length
    }
    this.persistProgress(sessionKey, lane, nodeId, hash, parts, true, isUpdate)
    const first = parts[0]
    if (first === undefined) throw new Error('channel outbound message has no reference')
    return { ref: first.ref, contentHash: hash, parts, complete: true, isUpdate }
  }

  private async recoverIntent(sessionKey: string, lane: Lane, intent: SendIntent): Promise<void> {
    if (!this.isCurrent(sessionKey, lane)) return
    await lane.assertCurrent?.()
    this.dependencies.assertSendable?.()
    if (this.halted) throw new Error('channel outbound stopped')
    await this.take(lane)
    this.dependencies.assertSendable?.()
    if (this.halted) throw new Error('channel outbound stopped')
    const target =
      !intent.target.accountId && lane.chat.accountId
        ? { ...intent.target, accountId: lane.chat.accountId }
        : intent.target
    const ref = await sendChannelSessionPiece(this.dependencies.adapter, lane.chat, target, intent.piece)
    if (!ref) {
      this.dependencies.refs.clearIntent(sessionKey, lane.session.id, intent.nodeId)
      return
    }
    this.dependencies.onSent?.(ref)
    const interactive = intent.piece.blocks.find(
      (block) => block.kind === 'surface' || block.kind === 'approval',
    )
    const subject =
      interactive?.kind === 'surface'
        ? {
            kind: 'surface' as const,
            surfaceId: interactive.surfaceId,
            revision: interactive.revision,
            ...(interactive.form.state === 'open' ? { actionId: interactive.form.actionId } : {}),
          }
        : interactive?.kind === 'approval' && interactive.decisionKey
          ? { kind: 'approval' as const, decisionKey: interactive.decisionKey }
          : undefined
    const accountId = target.accountId ?? ref.accountId
    intent.parts[intent.index] = {
      ref,
      contentHash: intent.pieceHash,
      ...(accountId ? { accountId } : {}),
      ...(subject ? { subject } : {}),
    }
    this.persistProgress(sessionKey, lane, intent.nodeId, intent.hash, intent.parts, false, intent.isUpdate)
    if (this.isCurrent(sessionKey, lane))
      this.dependencies.refs.clearIntent(sessionKey, lane.session.id, intent.nodeId)
  }

  private take(lane: Lane): Promise<void> {
    return this.takeTokens(lane.bucket, lane.stop.signal)
  }

  private async takeTokens(bucket: TokenBucket, signal: AbortSignal): Promise<void> {
    await bucket.take(signal)
    await this.accountBucket.take(signal)
    signal.throwIfAborted()
  }

  private persistProgress(
    sessionKey: string,
    lane: Lane,
    nodeId: string,
    hash: string,
    parts: RefPart[],
    complete: boolean,
    isUpdate: boolean,
  ): void {
    try {
      const stored = this.dependencies.refs.putProgress(
        sessionKey,
        lane.session.id,
        nodeId,
        hash,
        [...parts],
        complete,
        isUpdate,
        !lane.stop.signal.aborted,
      )
      if (!stored && !lane.stop.signal.aborted) {
        throw new Error('channel outbound ref store closed during active delivery')
      }
    } catch (error) {
      if (lane.stop.signal.aborted) {
        this.safeError('channel outbound ref progress could not be persisted after detach', {
          sessionKey,
          error: String(error),
        })
        return
      }
      throw error
    }
  }

  private recordDegradation(sessionKey: string, lane: Lane, capabilities: DegradedCap[]): void {
    for (const capability of capabilities) {
      if (lane.degraded.has(capability)) continue
      lane.degraded.add(capability)
      this.onDegraded?.(sessionKey, capability)
    }
  }

  private trackDetached(work: Promise<void>): void {
    // Observe the original promise even when the bounded tracking set is full so a late
    // rejection never becomes unhandled. Tracking itself settles within the stop window.
    const observed = Promise.resolve(work).catch(() => undefined)
    if (this.detachedPumps.size >= (this.dependencies.maxDetachedWork ?? 128)) return
    const tracked = settleWithin(observed, this.dependencies.stopSettleMs ?? 1_000)
    this.detachedPumps.add(tracked)
    void tracked.finally(() => this.detachedPumps.delete(tracked))
  }

  private isCurrent(sessionKey: string, lane: Lane): boolean {
    return !this.halted && !lane.stop.signal.aborted && this.lanes.get(sessionKey) === lane
  }

  private safeError(message: string, meta: Record<string, unknown>): void {
    try {
      this.dependencies.log.error(message, meta)
    } catch {
      // Diagnostics cannot break the outbound lane.
    }
  }
}

function settleWithin(work: Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      resolve()
    }
    void work.then(finish, finish)
    if (timeoutMs <= 0) {
      finish()
      return
    }
    timer = setTimeout(finish, timeoutMs)
    timer.unref?.()
  })
}

function nextEvent<T>(iterator: AsyncIterator<T>, signal: AbortSignal): Promise<IteratorResult<T>> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const aborted = (): void => reject(signal.reason)
    signal.addEventListener('abort', aborted, { once: true })
    void Promise.resolve(iterator.next())
      .then(resolve, reject)
      .finally(() => {
        signal.removeEventListener('abort', aborted)
      })
  })
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms)
    function done(): void {
      signal.removeEventListener('abort', aborted)
      resolve()
    }
    function aborted(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', aborted)
      reject(signal.reason)
    }
    signal.addEventListener('abort', aborted, { once: true })
  })
}
