import type { AuthDep } from '@agnes/core-common/context-pipeline'
import { CoreError, type Seq } from '@agnes/core-common/types'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { InboxItem } from '@agnes/core-ledger/reduce/shapes'
import type { LoopCheckpoint } from '@agnes/extension-api'
import { type ContextHistory, freezeContextHistory } from '../request/context-history.js'
import type { SessionImpl } from '../step/session.js'

import { bindDelivery } from './delivery.js'

export type SavedCheckpoint = {
  checkpoint: LoopCheckpoint | null
  checkpointRead?: { authEpoch: string; deps: readonly AuthDep[] }
}

function checkSaved(history: ContextHistory | undefined, saved: SavedCheckpoint) {
  const source = saved.checkpointRead
  if (!history || !source?.deps.length || source.authEpoch !== history.authEpoch)
    throw new CoreError('E_ENVELOPE', 'Checkpoint read authority expired.')
  history.checkReplayRead(source.deps)
}

export function readCheckpoint(s: SessionImpl, history: ContextHistory | undefined, saved: SavedCheckpoint) {
  if (!saved.checkpoint) return null
  try {
    if (s.d.log.contextIdentity) checkSaved(history, saved)
    return bindDelivery(
      structuredClone(saved.checkpoint),
      s.d.log.contextIdentity ? () => checkSaved(history, saved) : undefined,
    )
  } catch {
    return null
  }
}

class LoopCheckpoints {
  private saved: SavedCheckpoint = { checkpoint: null }
  private history?: ContextHistory | undefined
  constructor(
    private readonly s: SessionImpl,
    private readonly original?: ContextHistory,
  ) {}
  read() {
    return readCheckpoint(this.s, this.history, this.saved)
  }
  receipt(): SavedCheckpoint {
    return this.saved
  }
  restore(saved: SavedCheckpoint) {
    this.saved = {
      checkpoint: saved.checkpoint,
      ...(saved.checkpointRead ? { checkpointRead: saved.checkpointRead } : {}),
    }
    this.history = this.original
  }
  async prepare(checkpoint: LoopCheckpoint) {
    const history = this.s.d.log.contextIdentity ? await freezeContextHistory(this.s) : undefined
    const saved: SavedCheckpoint = {
      checkpoint: structuredClone(checkpoint),
      ...(history ? { checkpointRead: { authEpoch: history.authEpoch, deps: history.deps } } : {}),
    }
    const check = () => {
      if (!this.s.d.log.contextIdentity) return
      // Driver-owned state may quote anything delivered earlier in this execution.
      this.original?.check()
      if (!this.original || this.original.authEpoch !== history?.authEpoch)
        throw new CoreError('E_ENVELOPE', 'Checkpoint writer authority expired.')
      checkSaved(history, saved)
    }
    check()
    return {
      saved,
      check,
      commit: () => {
        this.saved = saved
        this.history = history
      },
    }
  }
}

export const CHECKPOINT_EVENT = 'x/core/loop-checkpoint'

export async function openLoopCheckpoints(s: SessionImpl, restoreCheckpoint: boolean) {
  let original: ContextHistory | undefined
  if (s.d.log.contextIdentity) {
    try {
      original = await freezeContextHistory(s)
    } catch (error) {
      if (!(error instanceof CoreError) || error.code !== 'E_ENVELOPE') throw error
      // A driver without read authority can inspect a null checkpoint; it cannot save business state.
    }
  }
  const checkpoints = new LoopCheckpoints(s, original)
  // Next-step inputs claimed after the restored checkpoint: the driver never recorded them, so they
  // are handed back in order before the inbox is read again.
  const unconfirmed: InboxItem[] = []
  // Fresh children and the default loop use the op register, never the parent ledger.
  // Independent drivers restore only the latest checkpoint of the current session.
  if (restoreCheckpoint) {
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
      const data = event.data as unknown as SavedCheckpoint & {
        loop: { id: string; version: string }
      }
      if (data.loop.id !== s.loop.id || data.loop.version !== s.loop.version)
        throw new Error('Loop checkpoint identity does not match the pinned session loop')
      checkpoints.restore(data)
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
  }
  return { checkpoints, unconfirmed }
}
