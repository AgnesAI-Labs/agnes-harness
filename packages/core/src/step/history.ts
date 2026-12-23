import { hasChildControl } from '@agnes/core-child-control/child/store'
import type { Seq } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { SessionLogImpl } from '@agnes/core-ledger/log/session-log'
import type { StorageAdapter } from '@agnes/core-ledger/log/storage'
import { ChildTraceCache } from '@agnes/core-ledger/project/child-trace-cache'
import { exportRlaf, type RlafRange } from '@agnes/core-ledger/project/rlaf'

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

/** Child trace visibility is shared by every projection of this session. */
export function createChildTraceProjection(key: string, storage: StorageAdapter) {
  if (!hasChildControl(storage)) return undefined
  const cache = new ChildTraceCache(key, {
    lookup: (childKey) => storage.lookupByKey(childKey),
    scan: (childKey, q) => storage.scan(childKey, q),
  })
  // Keep only change metadata here, even when the fold cache drops an unreadable child.
  const observed = new Map<string, { visible: boolean; changedAt: Seq }>()
  return {
    async resolve(childKey: string, parentHead: Seq) {
      const trace = await cache.resolve(childKey, parentHead)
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
