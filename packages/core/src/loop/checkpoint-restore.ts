import { CoreError, type Seq } from '@agnes/core-common/types'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { InboxItem } from '@agnes/core-ledger/reduce/shapes'
import type { LoopCheckpoint } from '@agnes/extension-api'
import type { SessionImpl } from '../step/session.js'

export const CHECKPOINT_EVENT = 'x/core/loop-checkpoint'

/** Restore the latest loop checkpoint and any steered inputs delivered after it. */
export async function restoreLoopCheckpoint(
  s: SessionImpl,
): Promise<{ checkpoint: LoopCheckpoint | null; unconfirmed: InboxItem[] }> {
  let checkpoint: LoopCheckpoint | null = null
  const unconfirmed: InboxItem[] = []
  const [start] = await s.d.log.scan({ type: 'session/start', order: 'desc', limit: 1 })
  const [event] = await s.d.log.scan({
    type: CHECKPOINT_EVENT,
    lane: s.lane,
    fromSeq: start?.seq ?? 1,
    toSeq: s.lastSeq,
    order: 'desc',
    limit: 1,
  })
  if (event) {
    if (event.origin !== 'system' || event.trust !== 'trusted')
      throw new CoreError('E_RELATION', 'Loop checkpoint source is invalid')
    const data = event.data as unknown as {
      loop: { id: string; version: string }
      checkpoint: LoopCheckpoint
    }
    if (data.loop.id !== s.loop.id || data.loop.version !== s.loop.version)
      throw new Error('Loop checkpoint identity does not match the pinned session loop')
    checkpoint = data.checkpoint
  }
  const delivered = scanPages((query) => s.d.log.scan(query), {
    type: 'x/core/control',
    lane: s.lane,
    fromSeq: ((event?.seq ?? start?.seq ?? 0) + 1) as Seq,
    toSeq: s.lastSeq,
  })
  for await (const rows of delivered) {
    for (const row of rows) {
      const data = row.data as { action?: string; outcome?: string; item?: InboxItem }
      if (data.action === 'steer' && data.outcome === 'delivered' && data.item)
        unconfirmed.push(structuredClone(data.item))
    }
  }
  return { checkpoint, unconfirmed }
}
