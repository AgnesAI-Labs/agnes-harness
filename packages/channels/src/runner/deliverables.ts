import {
  type ArtifactRef,
  type ChannelCapabilities,
  isSessionDeliverableTool,
  parseSessionDeliverableFiles,
  type SessionDeliverableSource,
  type UINode,
  type UITimeline,
  type UiSurfaceRecord,
} from '@agnes/protocol'
import { JsonRpcError, type Session } from '@agnes/sdk'
import type { ChannelAdapter, ChannelMessage, ChatTarget } from '../adapter.js'
import {
  type AttachmentLimits,
  attachPendingArtifact,
  effectiveMaxAttachmentBytes,
  isAllowedAttachmentMime,
} from '../artifact-delivery.js'
import { contentHash } from './draw.js'
import type { RefStore } from './ref-store.js'

export type ChannelDeliverableSession = Partial<Pick<Session, 'deliverables' | 'readToolDetail'>>
export type ChannelDeliverableProgress = Pick<UITimeline, 'generation' | 'upto'> & { surfaces: Set<string> }
type AdmitChannelDeliverable = (seq: number, id: string, ref: ArtifactRef) => boolean

const FEISHU_PRIVATE_ATTACHMENTS = { files: 16, bytes: 80_000_000 }

export function createDeliverableBudget(
  deps: {
    adapter: Pick<ChannelAdapter, 'manifest'>
    caps: Pick<ChannelCapabilities, 'attachment'>
    limits: AttachmentLimits
    refs: Pick<RefStore, 'reserveTurnAttachment'>
  },
  context: {
    chatType: ChatTarget['chatType']
    sessionKey: string
    sessionId: string
    deliveryEpoch: string | null | undefined
    turns: UITimeline['turns']
    known: ReadonlyMap<string, { complete: boolean }>
    signal: AbortSignal
  },
) {
  if (deps.adapter.manifest.id !== 'feishu' || context.chatType !== 'dm' || !deps.caps.attachment) return
  const { sessionKey, sessionId, deliveryEpoch, turns, known, signal } = context
  const { maxAttachmentBytes, allowedAttachmentMimes } = deps.limits
  const maxBytes = effectiveMaxAttachmentBytes(maxAttachmentBytes)
  const omittedTurns = new Set<number>()
  const admit: AdmitChannelDeliverable = (seq, nodeId, ref) => {
    signal.throwIfAborted()
    const turnSeq =
      turns.findLast(
        (turn) =>
          !turn.inherited && turn.startSeq <= seq && (turn.endSeq === undefined || seq <= turn.endSeq),
      )?.startSeq ?? seq
    if (
      ref.size > 0 &&
      ref.size <= maxBytes &&
      isAllowedAttachmentMime(ref.mime, allowedAttachmentMimes) &&
      deps.refs.reserveTurnAttachment(
        { sessionKey, sessionId, epoch: deliveryEpoch ?? '', turnSeq, nodeId },
        ref.size,
        FEISHU_PRIVATE_ATTACHMENTS,
      )
    )
      return true
    if (!known.get(nodeId)?.complete) omittedTurns.add(turnSeq)
    return false
  }
  return {
    admit,
    allowsNode(node: UINode) {
      return node.kind !== 'artifact' || admit(node.seq, node.id, node.ref)
    },
    notices(): Array<{ id: string; message: ChannelMessage }> {
      return [...omittedTurns].map((turnSeq) => ({
        id: `attachment-limit:${turnSeq}`,
        message: {
          blocks: [
            {
              kind: 'text',
              markdown: '部分附件超过飞书私聊的大小或数量限制，或格式不受支持。请在 AGH 中查看原文件。',
            },
          ],
        },
      }))
    },
  }
}

export async function readChannelDeliverables(
  session: ChannelDeliverableSession,
  committed: ChannelDeliverableProgress | undefined,
  timeline: Pick<UITimeline, 'generation' | 'upto'>,
  baseline: number,
  signal: AbortSignal,
  admit?: AdmitChannelDeliverable,
) {
  if (!session.deliverables || !session.readToolDetail) return
  const previous = timeline.generation === committed?.generation ? committed : undefined
  try {
    const outputs = await channelDeliverables(
      {
        deliverables: session.deliverables.bind(session),
        readToolDetail: session.readToolDetail.bind(session),
      },
      baseline,
      previous?.upto ?? baseline,
      timeline.upto,
      signal,
      admit,
    )
    const surfaces =
      outputs.surfaces.size > 0
        ? new Set([...(previous?.surfaces ?? []), ...outputs.surfaces])
        : (previous?.surfaces ?? outputs.surfaces)
    return {
      messages: outputs.messages,
      progress: { generation: timeline.generation, upto: timeline.upto, surfaces },
    }
  } catch (error) {
    const reason = error instanceof JsonRpcError ? error.data.reason : undefined
    if (
      !channelOptionalReadUnavailable(error) &&
      reason !== 'deliverable-too-large' &&
      reason !== 'detail-too-large' &&
      reason !== 'after-seq-out-of-range'
    )
      throw error
  }
}

export function channelOptionalReadUnavailable(error: unknown): boolean {
  const code = (error as { data?: { code?: string } } | undefined)?.data?.code
  return code === 'CAPABILITY_DENIED' || code === 'METHOD_NOT_FOUND'
}

export function isDeliveredFileSurface(
  record: UiSurfaceRecord,
  progress: ChannelDeliverableProgress | undefined,
) {
  const { surface } = record
  return (
    progress?.surfaces.has(surface.id) &&
    surface.actions.length === 0 &&
    surface.components.every((component) => component.kind === 'artifact-file')
  )
}

/** Read the durable deliverables projection, even when UI presentation was unavailable. */
async function channelDeliverables(
  session: Required<ChannelDeliverableSession>,
  baseline: number,
  startAfter: number,
  upto: number,
  signal: AbortSignal,
  admit: AdmitChannelDeliverable | undefined,
) {
  const messages: Array<{ id: string; message: ChannelMessage }> = []
  const surfaces = new Set<string>()
  const latest = new Map<number, SessionDeliverableSource>()
  let afterSeq: number | undefined = startAfter
  while (afterSeq !== undefined && afterSeq < upto && !signal.aborted) {
    const page = await session.deliverables({ afterSeq })
    for (const source of page.items) {
      if (source.callSeq <= baseline || source.resultSeq > upto) continue
      latest.set(source.callSeq, source)
    }
    afterSeq = page.nextAfterSeq
  }
  for (const source of latest.values()) {
    signal.throwIfAborted()
    const parsed = parseSessionDeliverableFiles(source.structured)
    if (!parsed?.files.length || (parsed.laneId !== undefined && parsed.laneId !== 'main')) continue
    const { call, result } = await session.readToolDetail(source.callSeq, source.resultSeq, { signal })
    if (!isSessionDeliverableTool(call.name) || result?.isError !== false) continue
    // The original present listing also includes legacy metadata for display. Export only
    // files actually recorded in the successful present result; generated sources were
    // already verified against the tool's registration in the deliverables projection.
    const { artifactRefs } = result
    const files =
      call.name === 'present'
        ? parsed.files.filter(({ ref }) =>
            artifactRefs?.some(
              (recorded) =>
                ref.sha256 === recorded.sha256 && ref.size === recorded.size && ref.mime === recorded.mime,
            ),
          )
        : parsed.files
    if (files.length && parsed.surfaceId) surfaces.add(parsed.surfaceId)
    for (const [index, { name, ref }] of files.entries()) {
      const file = attachPendingArtifact(
        { kind: 'file', name, mime: ref.mime },
        {
          name,
          ...ref,
          deliverable: true,
        },
      )
      const message = { blocks: [file] }
      const id = ['deliverable', source.callSeq, index, contentHash(message)].join(':')
      if (admit && !admit(source.callSeq, id, ref)) continue
      messages.push({ id, message })
    }
  }
  return { messages, surfaces }
}
