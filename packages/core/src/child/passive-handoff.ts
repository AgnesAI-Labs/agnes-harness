import { hasChildControl } from '@agnes/core-child-control/child/store'
import { withPhase } from '@agnes/core-common/step/op-state'
import type { Inbox, InboxItem } from '@agnes/core-ledger/reduce/shapes'
import { claimedInputEvents } from '../step/delivery-marker.js'
import { inboxEvent } from '../step/inbox.js'
import type { SessionImpl } from '../step/session.js'
import { turnTimeLimit } from '../step/time-limit.js'
import { sessionUnattended } from '../step/turn-restore.js'
import {
  CHILD_COMPLETION_SOURCE,
  deliverChildStateNotice,
  isBackgroundChild,
  recoverChildCompletions,
  scopedChild,
} from './completion-notice.js'
import { ChildEventStream, supportsChildEvents } from './event-stream.js'

function belongsToChildren(item: InboxItem, keys: Set<string>) {
  if (
    item.origin !== 'system' ||
    item.system?.source !== CHILD_COMPLETION_SOURCE ||
    item.target !== 'next-turn'
  )
    return false
  const data = item.system.data as { childKey?: string; children?: { childKey: string }[] } | undefined
  if (item.system.type === 'child-batch-completed')
    return !!data?.children?.length && data.children.every((child) => keys.has(child.childKey))
  return (
    (item.system.type === 'child-completed' || item.system.type === 'child-state') &&
    !!data?.childKey &&
    keys.has(data.childKey)
  )
}

/** Consume the original notice and advance the same bounded, unattended turn atomically. */
async function claimHandoffs(s: SessionImpl, keys: Set<string>) {
  return s.locked(async () => {
    const op = s.op()
    const inbox = s.latest('inbox') as Inbox | undefined
    if (!op || !inbox || s.ac.signal.aborted) return false
    const handoffs = inbox.items.filter((item) => belongsToChildren(item, keys))
    if (!handoffs.length) return false
    const events = await Promise.all(handoffs.map((item) => claimedInputEvents(s, item, s.lane)))
    await s.d.log.append(
      [
        inboxEvent(s.lane, s.d.actor, { items: inbox.items.filter((item) => !handoffs.includes(item)) }),
        ...events.flat(),
      ],
      {
        expectedRegisterSeq: { register: 'op.state', key: s.lane, seq: s.opSeq() },
        opState: {
          lane: s.lane,
          data: withPhase(op, {
            kind: 'checkpoint',
            continuation: 'need_assistant',
            triggerSeq: op.meta.triggerSeq,
          }),
        },
      },
    )
    return true
  })
}

// Every tool call that needs a decision puts a child in waiting_approval, also when the policy answers by
// itself a few milliseconds later. Only a child that stays there is waiting for somebody.
const APPROVAL_SETTLE_MS = 500

/** Whether a child has stayed in one parked revision long enough, measured from the first time it is asked about. */
function parkedRevisions() {
  const seen = new Map<string, { revision: number; at: number }>()
  return (row: { childKey: string; stateRevision: number }): boolean => {
    const now = performance.now()
    const first = seen.get(row.childKey)
    if (first?.revision === row.stateRevision) return now - first.at >= APPROVAL_SETTLE_MS
    seen.set(row.childKey, { revision: row.stateRevision, at: now })
    return false
  }
}

/** A print client closes on the first turn/end. Join this turn's children before committing that row. */
export async function waitForChildHandoff(
  s: SessionImpl,
): Promise<'none' | 'claimed' | 'timeout' | 'aborted'> {
  const storage = s.d.log.storage
  const trigger = s.op()?.meta.triggerSeq
  if (!sessionUnattended(s) || trigger === undefined || !hasChildControl(storage)) return 'none'
  const children = (await storage.listByParent(s.key)).filter(
    (row) =>
      row.creationPhase === 'committed' &&
      row.admissionSeq !== undefined &&
      row.admissionSeq >= trigger &&
      isBackgroundChild(s, row),
  )
  const eligible = []
  for (const record of children) if (!(await scopedChild(s, record))) eligible.push(record)
  if (!eligible.length) return 'none'
  const keys = new Set(eligible.map((row) => row.childKey))
  const limit = turnTimeLimit(s.turn)
  const timeout = Math.max(
    1,
    Math.min(s.preset.tools.timeoutMs, limit ? limit.deadlineAt - s.d.clock() : Infinity),
  )
  const signal = AbortSignal.any([s.ac.signal, AbortSignal.timeout(timeout)])
  // Subscribe before each snapshot. A receipt may withdraw the notice while the
  // gate waits; recheck the remaining children inside the original deadline.
  const stream = supportsChildEvents(storage) ? new ChildEventStream(storage) : undefined
  const notifiedRevision = new Map<string, number>()
  const staysParked = parkedRevisions()
  while (!signal.aborted) {
    let wake!: () => void
    const notified = new Promise<void>((resolve) => {
      wake = resolve
    })
    const off = s.d.log.observeCommitted(['inbox', 'x/core/child-result-collected'], wake)
    const stop = [...keys].map((key) =>
      stream?.listen(key, (event) => {
        if (event.type === 'envelope' && event.envelope.state) wake()
      }),
    )
    // An external writer can commit a durable state without this process's live channel.
    const timer = setTimeout(wake, 250)
    signal.addEventListener('abort', wake, { once: true })
    try {
      if (await claimHandoffs(s, keys)) return 'claimed'
      const current = (await storage.listByParent(s.key))
        .filter((row) => keys.has(row.childKey))
        .map((row) => ({ ...row }))
      let settling = false
      for (const row of current) {
        if (
          (row.state === 'waiting_approval' || row.state === 'paused' || row.state === 'disconnected') &&
          notifiedRevision.get(row.childKey) !== row.stateRevision
        ) {
          // Keep listening instead of sleeping here, so an abort or another child's result ends the wait.
          if (row.state === 'waiting_approval' && !staysParked(row)) {
            settling = true
            continue
          }
          await deliverChildStateNotice(s, row, row.state)
          notifiedRevision.set(row.childKey, row.stateRevision)
        }
      }
      if (await claimHandoffs(s, keys)) return 'claimed'
      if (
        !settling &&
        !current.some((row) => ['creating', 'ready', 'running', 'cancelling'].includes(row.state))
      ) {
        // The child may have committed its state just before the live notice reached the inbox.
        await recoverChildCompletions(s, undefined, current)
        if (await claimHandoffs(s, keys)) return 'claimed'
        const revisions = new Map(current.map((row) => [row.childKey, row.stateRevision]))
        if (
          (await storage.listByParent(s.key)).some(
            (row) => keys.has(row.childKey) && revisions.get(row.childKey) !== row.stateRevision,
          )
        )
          continue
        return s.ac.signal.aborted ? 'aborted' : 'none'
      }
      if (!signal.aborted) await notified
    } finally {
      clearTimeout(timer)
      for (const dispose of stop) dispose?.()
      off()
      signal.removeEventListener('abort', wake)
    }
  }
  return s.ac.signal.aborted ? 'aborted' : 'timeout'
}
