import {
  isSessionDeliverableTool,
  parseSessionDeliverableFiles,
  type SessionDeliverableSource,
  type UITimeline,
  type UiSurfaceRecord,
} from '@agnes/protocol'
import { JsonRpcError, type Session } from '@agnes/sdk'
import type { ChannelMessage } from '../adapter.js'
import { attachPendingArtifact } from '../artifact-delivery.js'
import { contentHash } from './draw.js'

export type ChannelDeliverableSession = Partial<Pick<Session, 'deliverables' | 'readToolDetail'>>
export type ChannelDeliverableProgress = Pick<UITimeline, 'generation' | 'upto'> & { surfaces: Set<string> }

export async function readChannelDeliverables(
  session: ChannelDeliverableSession,
  committed: ChannelDeliverableProgress | undefined,
  timeline: Pick<UITimeline, 'generation' | 'upto'>,
  baseline: number,
  signal: AbortSignal,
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
      messages.push({
        id: ['deliverable', source.callSeq, index, contentHash(message)].join(':'),
        message,
      })
    }
  }
  return { messages, surfaces }
}
