import type { ChannelAttachmentVerbosity } from '@agnes/extension-api'
import type { UITimeline } from '@agnes/protocol'
import type { Session } from '@agnes/sdk'
import { channelOptionalReadUnavailable } from './deliverables.js'
import type { SendIntent } from './ref-store.js'

type DeliveryHistory = {
  afterSeq: number | undefined
  interactionsOnly: boolean
  verbosity: ChannelAttachmentVerbosity
  session: Partial<Pick<Session, 'uiRead'>>
}

/** Settled approvals can close an existing platform card but are not new channel messages. */
export function settledApprovalIds(timeline: UITimeline): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const node of timeline.nodes) {
    if (node.kind === 'approval' && node.state !== 'pending') ids.add(node.id)
  }
  return ids
}

export async function legacyIntentIsCurrent(
  lane: DeliveryHistory,
  intent: SendIntent,
  timeline: UITimeline,
  finalReplies: ReadonlySet<string> | undefined,
): Promise<boolean> {
  const afterBaseline = (seq: number) => lane.afterSeq === undefined || seq > lane.afterSeq
  if (intent.nodeId.startsWith('surface:') && lane.session.uiRead) {
    const surfaceId = intent.nodeId.slice('surface:'.length)
    try {
      const page = await lane.session.uiRead({ surfaceId })
      return page.surfaces.some(
        (record) => record.surface.id === surfaceId && afterBaseline(record.createdSeq),
      )
    } catch (error) {
      if (channelOptionalReadUnavailable(error)) return false
      throw error
    }
  }
  const node = timeline.nodes.find((item) => item.id === intent.nodeId)
  return Boolean(
    node &&
      afterBaseline(node.seq ?? 0) &&
      (!lane.interactionsOnly || node.kind === 'approval' || finalReplies?.has(node.id)) &&
      (node.kind !== 'tool' || lane.verbosity === 'verbose'),
  )
}
