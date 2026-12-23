import { hasChildControl } from '@agnes/core-child-control/child/store'
import type { Seq } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { SessionLogImpl } from '@agnes/core-ledger/log/session-log'
import type { StorageAdapter } from '@agnes/core-ledger/log/storage'
import {
  type ChildTrace,
  ChildTraceCache,
  embedChildTraces,
} from '@agnes/core-ledger/project/child-trace-cache'
import { exportRlaf, type RlafRange } from '@agnes/core-ledger/project/rlaf'
import { subagentOwners, type TraceOwners } from '@agnes/core-ledger/project/trace'
import type { CoreUITimeline, CoreUITimelinePatch } from '@agnes/core-ledger/project/ui'
import { UI_PROJECTION_DEFAULT_MAX_BYTES, type UITurn } from '@agnes/protocol'

/** One audited export cut; ordinary appends can continue while the prefix check runs. */
export async function exportVerifiedRlaf(log: SessionLogImpl, range: RlafRange) {
  const upto = log.lastSeq
  await log.fullVerified()
  const events = await scanAll((q) => log.scan(q), { toSeq: upto })
  return exportRlaf(events, range)
}

/** Resolve the evidence fence before tool side effects, without applying it to ordinary tools. */
export async function verifiedToolMeta<T extends { attestsHistory?: boolean }>(
  log: SessionLogImpl,
  meta: T,
): Promise<T> {
  if (meta.attestsHistory) await log.fullVerified()
  return meta
}

/** A queued read can stop waiting while the session retains ownership of the projection queue. */
export async function queueProjectionRead<T>(
  signal: AbortSignal,
  check: () => void,
  enqueue: (run: () => Promise<T>) => Promise<T>,
  run: () => Promise<T>,
): Promise<T> {
  check()
  // A listener on the caller's signal can stop its event without stopping this signal.
  const queuedSignal = AbortSignal.any([signal])
  let onAbort: () => void
  return new Promise<T>((resolve, reject) => {
    onAbort = () => {
      try {
        check()
      } catch (error) {
        reject(error)
      }
    }
    queuedSignal.addEventListener('abort', onAbort, { once: true })
    enqueue(() => {
      queuedSignal.removeEventListener('abort', onAbort)
      check()
      return run()
    }).then(resolve, reject)
  }).finally(() => queuedSignal.removeEventListener('abort', onAbort))
}

/** Child trace visibility is shared by every projection of this session. */
export function createChildTraceProjection(key: string, storage: StorageAdapter) {
  if (!hasChildControl(storage)) return undefined
  // A projection owns its child probes until they settle. Scope storage checks to each active key
  // so the same fold and visibility bookkeeping remain shared with later projections.
  const checks = new Map<string, () => void>()
  const read = <T>(childKey: string, run: () => Promise<T>): Promise<T> => {
    const check = checks.get(childKey)
    check?.()
    const result = run()
    return check
      ? result.then((value) => {
          check()
          return value
        })
      : result
  }
  const cache = new ChildTraceCache(key, {
    lookup: (childKey) => read(childKey, () => storage.lookupByKey(childKey)),
    scan: (childKey, q) => read(childKey, () => storage.scan(childKey, q)),
  })
  // Keep only change metadata here, even when the fold cache drops an unreadable child.
  const observed = new Map<string, { visible: boolean; changedAt: Seq }>()
  return {
    async resolve(childKey: string, parentHead: Seq, check?: () => void) {
      check?.()
      if (check) checks.set(childKey, check)
      let trace: ChildTrace | undefined
      try {
        trace = await cache.resolve(childKey, parentHead)
      } finally {
        if (check) checks.delete(childKey)
      }
      // The fold treats failed storage reads as unreadable children. An interrupted read gives no
      // evidence that the previously observed child disappeared.
      check?.()
      const before = observed.get(childKey)
      if (!trace && !before) return undefined
      const visible = trace !== undefined
      const changedAt =
        before && before.visible !== visible
          ? parentHead
          : Math.max(before?.changedAt ?? 0, trace?.changedAtParentSeq ?? 0)
      if (visible !== before?.visible || changedAt !== before?.changedAt)
        observed.set(childKey, { visible, changedAt })
      return trace
    },
    changedSince(childKey: string, after: Seq): boolean {
      const change = observed.get(childKey)
      // Two subscribers can have different child trees at the very same parent cursor.
      return change !== undefined && after <= change.changedAt
    },
  }
}

type ProbedChildren = { owners: TraceOwners; traces: ReadonlyMap<string, ChildTrace | undefined> }
const WEB_CHILD_PROBE_CONCURRENCY = 8
const encoder = new TextEncoder()
const turnBytes = (turn: UITurn) => encoder.encode(JSON.stringify(turn)).byteLength

/** One owner index and one bounded pool for the entire parent view, including off-page turns. */
export async function probeWebChildren(
  turns: readonly UITurn[],
  parentHead: Seq,
  cache: ReturnType<typeof createChildTraceProjection>,
  check?: () => void,
): Promise<ProbedChildren> {
  check?.()
  const owners = subagentOwners(turns)
  const traces = new Map<string, ChildTrace | undefined>()
  // Seed before any await so insertion order is the owner order, even when reads finish out of order.
  for (const key of owners.keys()) traces.set(key, undefined)
  if (cache) {
    const pending = owners.keys()
    const probe = async () => {
      for (const key of pending) traces.set(key, await cache.resolve(key, parentHead, check))
    }
    const probes = Array.from({ length: Math.min(owners.size, WEB_CHILD_PROBE_CONCURRENCY) }, probe)
    if (check) {
      // A rejection must not release the session projection lock while siblings still own reads.
      const finished = await Promise.allSettled(probes)
      check()
      const failure = finished.find((result) => result.status === 'rejected')
      if (failure) throw failure.reason
    } else await Promise.all(probes)
  }
  check?.()
  return { owners, traces }
}

/** A page measures each turn in its embedded form and returns the same copy. */
export function webTurns({ owners, traces }: ProbedChildren) {
  const built = new Map<string, { turn: UITurn; bytes: number }>()
  const build = (turn: UITurn) => {
    let entry = built.get(turn.id)
    if (!entry) {
      const copy = structuredClone(turn)
      embedChildTraces(copy, owners, traces)
      entry = { turn: copy, bytes: turnBytes(copy) }
      built.set(turn.id, entry)
    }
    return entry
  }
  return {
    bytes: (turn: UITurn) => build(turn).bytes,
    take: (turn: UITurn) => build(turn).turn,
  }
}

export function embedWebTimeline(timeline: CoreUITimeline, { owners, traces }: ProbedChildren) {
  for (const turn of timeline.turns) embedChildTraces(turn, owners, traces)
  return timeline
}

export function embedWebPatchTurns(
  patch: CoreUITimelinePatch,
  turns: readonly UITurn[],
  { owners, traces }: ProbedChildren,
  changedSince: (key: string, after: Seq) => boolean,
): CoreUITimelinePatch | undefined {
  // Child rows and visibility changes can leave the parent head fixed. Re-send the owner
  // turn to every baseline that may still hold the previous tree.
  const listed = new Set(
    patch.turnChanges.map((change) => (change.op === 'remove' ? change.id : change.turn.id)),
  )
  const stale = new Set<string>()
  for (const [key, owner] of owners)
    if (!listed.has(owner.turnId) && changedSince(key, patch.from)) stale.add(owner.turnId)

  const removals = patch.turnChanges.filter((change) => change.op === 'remove')
  const upserts = patch.turnChanges.filter((change) => change.op === 'upsert')
  for (const change of upserts) embedChildTraces(change.turn, owners, traces)
  // Past one projection page of re-sent turns, a replacement lets the client reopen within a budget.
  let resent = 0
  for (const [index, turn] of turns.entries()) {
    if (!stale.has(turn.id)) continue
    const copy = structuredClone(turn)
    embedChildTraces(copy, owners, traces)
    resent += turnBytes(copy)
    if (resent > UI_PROJECTION_DEFAULT_MAX_BYTES) return undefined
    upserts.push({ op: 'upsert', index, turn: copy })
  }
  upserts.sort((a, b) => a.index - b.index)
  return { ...patch, turnChanges: [...removals, ...upserts] }
}
