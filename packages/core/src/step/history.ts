import { hasChildControl } from '@agnes/core-child-control/child/store'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { SessionLogImpl } from '@agnes/core-ledger/log/session-log'
import type { StorageAdapter } from '@agnes/core-ledger/log/storage'
import {
  type ChildTrace,
  ChildTraceCache,
  embedChildTraces,
} from '@agnes/core-ledger/project/child-trace-cache'
import { exportRlaf, type RlafRange } from '@agnes/core-ledger/project/rlaf'
import type { TraceOwners } from '@agnes/core-ledger/project/trace'
import type { UITurn } from '@agnes/protocol'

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

/** Resolve the optional child history capability at its storage boundary. */
export function createChildTraceCache(key: string, storage: StorageAdapter): ChildTraceCache | undefined {
  if (!hasChildControl(storage)) return undefined
  return new ChildTraceCache(key, {
    lookup: (childKey) => storage.lookupByKey(childKey),
    scan: (childKey, q) => storage.scan(childKey, q),
  })
}

const encoder = new TextEncoder()

/**
 * Web turns with child trees embedded under the per-turn budget, each built at most once: paging
 * measures a turn by its embedded form, and the page returns that same copy.
 */
export function webTurns(owners: TraceOwners, traces: ReadonlyMap<string, ChildTrace | undefined>) {
  const built = new Map<string, { turn: UITurn; bytes: number }>()
  const build = (turn: UITurn) => {
    let entry = built.get(turn.id)
    if (!entry) {
      const copy = structuredClone(turn)
      embedChildTraces(copy, owners, traces)
      entry = { turn: copy, bytes: encoder.encode(JSON.stringify(copy)).byteLength }
      built.set(turn.id, entry)
    }
    return entry
  }
  return {
    bytes: (turn: UITurn) => build(turn).bytes,
    take: (turn: UITurn) => build(turn).turn,
  }
}
