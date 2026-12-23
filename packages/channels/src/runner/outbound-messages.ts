import type { ChannelAttachmentVerbosity } from '@agnes/extension-api'
import type { ChannelCapabilities, ChannelManifest, UITimeline } from '@agnes/protocol'
import type { Session } from '@agnes/sdk'
import type { ChannelAdapter, ChannelMessage, ChatTarget } from '../adapter.js'
import type { RunnerConfig } from './config.js'
import {
  type ChannelDeliverableProgress,
  type ChannelDeliverableSession,
  channelOptionalReadUnavailable,
  createDeliverableBudget,
  isDeliveredFileSurface,
  readChannelDeliverables,
} from './deliverables.js'
import { drawSurfaceMessage, whatToDraw } from './draw.js'
import type { DeliveryRefRow, RefStore } from './ref-store.js'

export type OutboundMessage = { id: string; message: ChannelMessage }

type OutboundMessageDeps = {
  adapter: Pick<ChannelAdapter, 'manifest' | 'onSurfaceAction'>
  caps: ChannelCapabilities
  limits: ChannelManifest['limits']
  refs: Pick<RefStore, 'reserveTurnAttachment'>
  cfg: Pick<RunnerConfig, 'outbound'>
  artifactsUrl?: string
  nativeInteractions?: boolean
}

type OutboundMessageLane = {
  session: Pick<Session, 'id'> & Partial<Pick<Session, 'uiRead'>> & ChannelDeliverableSession
  chat: ChatTarget
  afterSeq: number | undefined
  deliveryEpoch: string | null | undefined
  interactionsOnly: boolean
  verbosity: ChannelAttachmentVerbosity
  deliveredFiles?: ChannelDeliverableProgress
  stop: AbortController
}

export async function normalOutboundMessages(
  deps: OutboundMessageDeps,
  sessionKey: string,
  lane: OutboundMessageLane,
  timeline: UITimeline,
  known: ReadonlyMap<string, DeliveryRefRow>,
  settled: ReadonlySet<string>,
  finalReplies: ReadonlySet<string> | undefined,
  isCurrent: () => boolean,
) {
  const messages: OutboundMessage[] = []
  let canReuseProjection = true
  const budget = createDeliverableBudget(deps, {
    chatType: lane.chat.chatType,
    sessionKey,
    sessionId: lane.session.id,
    deliveryEpoch: lane.deliveryEpoch,
    turns: timeline.turns,
    known,
    signal: lane.stop.signal,
  })
  for (const node of timeline.nodes) {
    if (
      lane.interactionsOnly &&
      node.kind !== 'approval' &&
      !(node.kind === 'assistant' && finalReplies?.has(node.id))
    )
      continue
    const receipt = known.get(node.id)
    if (lane.afterSeq !== undefined && (node.seq ?? 0) <= lane.afterSeq && !receipt?.complete) continue
    if (
      settled.has(node.id) &&
      !(deps.caps.edit && receipt?.parts.some((part) => part.subject?.kind === 'approval'))
    )
      continue
    if (!isCurrent()) return
    if (budget?.allowsNode(node) === false) continue
    // Inline extension cards may be refreshed without a ledger change.
    if (node.kind === 'tool' && (node.resultSeq !== undefined || node.status === 'running'))
      canReuseProjection = false
    const message = whatToDraw(node, {
      costLine: deps.cfg.outbound.costLine,
      approvalTextChars: deps.limits.textChars,
      caps: deps.caps,
      verbosity: lane.verbosity,
      ...(deps.artifactsUrl === undefined ? {} : { artifactsUrl: deps.artifactsUrl }),
    })
    if (message !== null) messages.push({ id: node.id, message })
  }
  const files = lane.interactionsOnly
    ? undefined
    : await readChannelDeliverables(
        lane.session,
        lane.deliveredFiles,
        timeline,
        lane.afterSeq ?? 0,
        lane.stop.signal,
        budget?.admit,
      )
  if (files) messages.push(...files.messages)
  if (budget) messages.push(...budget.notices())
  for (const message of await surfaceOutboundMessages(
    deps,
    lane,
    known,
    files?.progress ?? lane.deliveredFiles,
  ))
    messages.push(message)
  if (!lane.interactionsOnly && lane.session.deliverables && lane.session.readToolDetail && !files)
    canReuseProjection = false
  return { messages, fileProgress: files?.progress, canReuseProjection }
}

export async function surfaceOutboundMessages(
  deps: OutboundMessageDeps,
  lane: OutboundMessageLane,
  known: ReadonlyMap<string, DeliveryRefRow>,
  fileProgress: ChannelDeliverableProgress | undefined,
): Promise<OutboundMessage[]> {
  const messages: OutboundMessage[] = []
  if (lane.session.uiRead && !lane.stop.signal.aborted) {
    try {
      const page = await lane.session.uiRead()
      const surfaces = [...page.surfaces]
      let cursor = page.nextCursor
      while (cursor) {
        if (lane.stop.signal.aborted) return messages
        const next = await lane.session.uiRead({ cursor })
        surfaces.push(...next.surfaces)
        cursor = next.nextCursor
      }
      const openIds = new Set(surfaces.map((record) => record.surface.id))
      for (const [id, delivery] of known) {
        if (lane.stop.signal.aborted) return messages
        if (!id.startsWith('surface:')) continue
        const surfaceId = id.slice('surface:'.length)
        if (openIds.has(surfaceId)) continue
        const subject = delivery.parts.find((part) => part.subject?.kind === 'surface')?.subject
        if (subject?.kind === 'surface' && !subject.actionId && delivery.complete) continue
        const closed = await lane.session.uiRead({ surfaceId })
        surfaces.push(...closed.surfaces)
      }
      for (const record of surfaces) {
        if (
          lane.afterSeq !== undefined &&
          record.createdSeq <= lane.afterSeq &&
          !known.get(`surface:${record.surface.id}`)?.complete
        )
          continue
        if (isDeliveredFileSurface(record, fileProgress)) continue
        messages.push({
          id: `surface:${record.surface.id}`,
          message: drawSurfaceMessage(
            record,
            lane.session.id,
            deps.cfg.outbound.webUrl,
            deps.nativeInteractions === true && !!deps.adapter.onSurfaceAction,
          ),
        })
      }
    } catch (error) {
      if (!channelOptionalReadUnavailable(error)) throw error
    }
  }
  return messages
}
