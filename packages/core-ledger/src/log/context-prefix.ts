import { CoreError, type Event } from '@agnes/core-common/types'
import { jcs } from '@agnes/protocol'
import { type ContextIdentity, contextFailure } from './context-storage.js'
import { ContextLedgerView } from './context-view.js'
import { pageYield } from './fork-seed.js'
import { verifyLedger } from './integrity.js'
import type { StorageAdapter } from './storage.js'

/** Observe the physical pages already used by the verifier, including its short byte-limited pages. */
export function contextReplayStorage(storage: StorageAdapter, view: ContextLedgerView): StorageAdapter {
  const scanIntegrity: StorageAdapter['scanIntegrity'] = async (key, query) => {
    const rows = await storage.scanIntegrity(key, query)
    try {
      await view.replay(rows)
    } catch (error) {
      if (error instanceof CoreError && error.code === 'E_LEDGER_INTEGRITY') throw error
      contextFailure('invalid committed context protocol batch')
    }
    return rows
  }
  // Defining own methods also works when the provider freezes its public port.
  const reader = Object.create(storage, {
    scanIntegrity: { value: scanIntegrity },
    readVerifiedHead: { value: storage.readVerifiedHead?.bind(storage) },
    integrityDigestAt: { value: storage.integrityDigestAt?.bind(storage) },
  }) as StorageAdapter
  return reader
}

/** Rebuild an immutable context view without taking a writer lease or reading past the selected cut. */
export async function readContextPrefix(
  storage: StorageAdapter,
  key: string,
  cut: number,
  signal?: AbortSignal,
) {
  return verifyContextPrefix(storage, key, cut, signal)
}

/** Internal consumers may stage the verifier's pages. The entire cut is authoritative
 * only after finish() and the closing boundary check succeed. */
export async function verifyContextPrefix(
  storage: StorageAdapter,
  key: string,
  cut: number,
  signal?: AbortSignal,
  stage?: (events: Event[]) => void,
) {
  const port = storage.contextV2
  if (!port) throw new CoreError('E_FORMAT', 'storage does not declare context v2')
  const before = await port.boundary(key, cut)
  const view = new ContextLedgerView(storage, key)
  const state = await verifyLedger(
    contextReplayStorage(storage, view),
    key,
    cut,
    pageYield,
    stage,
    signal ? { signal } : {},
    undefined,
    true,
  )
  view.finish()
  const after = await port.boundary(key, cut)
  if (state.headDigest !== before.digest || jcs(before) !== jcs(after))
    contextFailure('context prefix changed while reading')
  const identity: ContextIdentity = before.identity
  const incarnation = identity.incarnation
  return {
    identity,
    throughSeq: cut,
    digest: before.digest,
    physicalEvent: view.physical.physicalEvent.bind(view.physical),
    eventApproval: view.physical.eventApproval.bind(view.physical),
    eventDependencies: view.physical.eventDependencies.bind(view.physical),
    contextToolRetention: view.retention.bind(view),
    contextToolRetentions: view.toolRetentions.bind(view),
    ref: (lane: string, ref: string) => view.resolve(incarnation, lane, ref),
    highWater: (lane: string) => view.highWater(lane),
    replaceSeq: (lane: string, ticket: string) => view.replaceSeq(incarnation, lane, ticket),
  }
}
