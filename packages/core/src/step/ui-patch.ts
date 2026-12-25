import type { Seq } from '@agnes/core-common/types'
import type {
  CoreUIProjectionUpdate,
  CoreUITimelinePatch,
  UIOptions,
  UIProjectionCell,
} from '@agnes/core-ledger/project/ui'
import { fillInlineNodes } from '@agnes/core-ledger/project/ui-inline-slots'
import { fillLiveSlots } from '@agnes/core-ledger/project/ui-live-slots'
import {
  embedWebPatchTurns,
  embedWebTimeline,
  type probeWebChildren,
  queueProjectionRead,
} from './history.js'

export type ProjectionOptions = Omit<UIOptions, 'sessionKey' | 'upto' | 'lane'>

/** The active read keeps the queue until its work settles, then rechecks before returning. */
export async function checkedPatchRead<T>(
  signal: AbortSignal,
  check: () => void,
  enqueue: (run: () => Promise<T>) => Promise<T>,
  run: () => Promise<T>,
  finish?: (result: T) => T,
): Promise<T> {
  let result: T
  try {
    result = await queueProjectionRead(signal, check, enqueue, run)
  } catch (error) {
    check()
    throw error
  }
  check()
  return finish ? finish(result) : result
}

export async function fillPatch(
  patch: CoreUITimelinePatch,
  opts: ProjectionOptions,
  check?: () => void,
): Promise<CoreUIProjectionUpdate> {
  await fillInlineNodes(
    patch.changes.flatMap((change) => (change.op === 'upsert' ? [change.node] : [])),
    opts,
  )
  check?.()
  const slots = await fillLiveSlots(opts)
  check?.()
  return { kind: 'patch', patch: { ...patch, ...(slots ? { slots } : {}) } }
}

type WebPatchSource = {
  ui: UIProjectionCell
  liveHead: () => Seq | undefined
  usage: () => ReturnType<UIProjectionCell['usage']>
  probeChildren: (turns: UIProjectionCell['turnList']) => ReturnType<typeof probeWebChildren>
  changedSince: (key: string, baseline: Seq) => boolean
}

/** Retry a moved head once, then let the caller take a replacement at a fixed cut. */
export async function liveWebPatch(
  after: Seq,
  opts: ProjectionOptions,
  { ui, liveHead, usage, probeChildren, changedSince }: WebPatchSource,
  check?: () => void,
): Promise<CoreUIProjectionUpdate | undefined> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    check?.()
    const head = liveHead()
    if (head === undefined) break
    const turns = ui.turnList
    const children = await probeChildren(turns)
    check?.()
    if (liveHead() !== head) continue
    const projectedUsage = usage()
    const patch = ui.journalPatch(after, projectedUsage)
    const embedded = patch && embedWebPatchTurns(patch, turns, children, changedSince)
    // Both paths capture the cut before running extensions. A fill may advance the ledger.
    if (embedded) return fillPatch(embedded, opts, check)
    const timeline = await ui.view({ ...opts, usage: projectedUsage })
    check?.()
    return { kind: 'replace', timeline: embedWebTimeline(timeline, children) }
  }
}
