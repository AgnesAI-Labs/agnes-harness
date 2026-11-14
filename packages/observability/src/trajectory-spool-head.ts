import { jcs } from '@agnes/protocol'
import type { TrajectoryDraft, TrajectoryHead, TrajectoryHeadOwner } from './trajectory-spool-contract.js'
import { head, same, snapshot, type TrajectoryBinding } from './trajectory-spool-values.js'
import type { UsageStorageAccount } from './usage-budget.js'
import { usageChainBytes } from './usage-chain.js'
import { USAGE_SEGMENT_BYTES, usageDigest, usageFailure } from './usage-journal.js'

/** Known journal/slot peaks before reserving a window; actual COW work still seals its own bytes. */
export function reserveTrajectoryDraft(input: {
  draft: TrajectoryDraft
  head: TrajectoryHead
  account: UsageStorageAccount
}): () => void {
  const { draft, head, account } = input,
    previous = head.catalog
  const record = usageChainBytes(
    { kind: 'transaction', changes: [{ key: `m|${draft.intentId}`, value: draft }] },
    previous.sequence + 1,
    previous.digest,
    true,
  )
  const sameSegment = previous.endOffset + record.length <= USAGE_SEGMENT_BYTES
  const next = {
    ...previous,
    sequence: previous.sequence + 1,
    digest: usageDigest(record),
    segment: previous.segment + (sameSegment ? 0 : 1),
    endOffset: sameSegment ? previous.endOffset + record.length : record.length,
  }
  const slot =
    Buffer.byteLength(jcs({ version: 1, namespace: head.namespace, previous, next, state: 'candidate' })) + 1
  const bytes = record.length + 2 * slot
  account.reserve(bytes, true)
  let released = false
  return () => {
    if (!released) {
      released = true
      account.release(bytes)
    }
  }
}

/** Original SAME-owner operations only. No other publication journal or default proof. */
export async function trajectoryHeadOwner(options: {
  owner: TrajectoryHeadOwner
  binding: TrajectoryBinding
  quota: number
  account: UsageStorageAccount
  signal: AbortSignal
}) {
  const { owner, binding, quota, account, signal } = options
  const cleanupSignal = new AbortController().signal
  const read = async (readSignal = signal) => {
    const value = await owner.read(readSignal)
    return value === undefined ? undefined : head(value, binding, quota)
  }
  let current = await read()
  if (account.used !== (current ? Buffer.byteLength(jcs(current)) + 1 : 0)) {
    account.quarantine()
    throw usageFailure('usageInventoryRequired')
  }
  return {
    get current() {
      return current
    },
    async write(next: TrajectoryHead, caller: AbortSignal) {
      const joined = AbortSignal.any([signal, caller])
      joined.throwIfAborted()
      next = head(next, binding, quota)
      const expected = current
      if (
        expected &&
        (next.generation !== expected.generation + 1 ||
          next.maxObservedAt < expected.maxObservedAt ||
          next.enrollmentId !== expected.enrollmentId)
      )
        throw usageFailure('replayWindowUnknown')
      if (!expected && next.generation !== 0) throw usageFailure('replayWindowUnknown')
      const bytes = Buffer.byteLength(jcs(next)) + 1
      account.reserve(bytes, true)
      try {
        if (expected) await owner.replaceExpected(snapshot(expected), snapshot(next), joined)
        else await owner.createExpectedAbsent(snapshot(next), joined)
        const actual = await read(cleanupSignal)
        if (!same(actual ?? null, next)) throw usageFailure('replayWindowUnknown')
        current = actual
        account.replace(bytes)
      } catch (error) {
        account.quarantine()
        // Readback decides authority only after the original promise settles; never releases bytes.
        try {
          const actual = await read(cleanupSignal)
          if (actual && (same(actual, next) || (expected && same(actual, expected)))) current = actual
        } catch {}
        throw error
      }
    },
  }
}
