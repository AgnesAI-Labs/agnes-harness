import type {
  EventEnvelope,
  ObserverGrant,
  ObserverIdentity,
  ObserverPrepared,
  ObserverRebuildBinding,
  ObserverRulesEvent,
} from '@agnes/protocol'
import { jcs, sha256Hex } from '@agnes/protocol'
import type { HostSession } from '../lifecycle/host.js'
import { createControlReader } from './observer-control-read.js'
import { observerSourceRevision } from './observer-source-revision.js'

type Fact<T> = { seq: number; data: T }
export type ObserverFactQuery = { rulesDigest?: string; batchId?: string; rebuild?: boolean }
export type ObserverFacts = Awaited<ReturnType<typeof observerFacts>>

/** Keep three channel heads/epochs and at most two requested rules snapshots plus one manifest.
 * Historical facts stay on the ledger. Every control read requests only one row, with no total cap. */
export async function observerFacts(
  session: HostSession,
  signal: AbortSignal,
  query: ObserverFactQuery = {},
  head = session.lastSeq,
) {
  const read = createControlReader(session, head, signal)
  const identityRow = await read.find(['x/observer/identity'])
  const identity = identityRow?.data as ObserverIdentity | undefined
  const boundary = await read.find(['x/observer/rules-boundary'])
  const firstRules =
    !identity && !boundary ? await read.find(['x/observer/rules'], undefined, 1, 'asc') : undefined
  const boundDigest =
    (boundary?.data as { rulesDigest: string } | undefined)?.rulesDigest ??
    identity?.rulesDigest ??
    (firstRules?.data as ObserverRulesEvent | undefined)?.rulesDigest
  const lower = (identityRow?.seq ?? 0) + 1
  const latest = new Map<string, EventEnvelope>(),
    epochs = new Map<string, number>(),
    revoked = new Set<string>()
  let sourcePolicyRevision = 0
  for await (const row of read.rows(['x/observer/grant', 'x/observer/revoke'])) {
    sourcePolicyRevision = observerSourceRevision(sourcePolicyRevision, row)
    if (row.seq < lower) continue
    const data = row.data as { channel: string; epoch: number }
    if (!latest.has(data.channel)) latest.set(data.channel, row)
    epochs.set(data.channel, Math.max(epochs.get(data.channel) ?? 0, data.epoch))
  }
  const requested = new Map<string, Fact<ObserverRulesEvent> | undefined>()
  for (const digest of new Set(
    [boundDigest, query.rulesDigest].filter((value): value is string => value !== undefined),
  )) {
    const row = await read.find(
      ['x/observer/rules'],
      (row) => (row.data as ObserverRulesEvent).rulesDigest === digest,
      1,
      'asc',
    )
    const data = row?.data as ObserverRulesEvent | undefined
    if (data && sha256Hex(jcs(data.rules)) !== digest) throw new Error('observerRulesDigestMismatch')
    requested.set(digest, row && data ? { seq: row.seq, data } : undefined)
  }
  const prepared = query.batchId
    ? await read.find(
        ['x/observer/prepared'],
        (row) => (row.data as ObserverPrepared).batchId === query.batchId,
        lower,
        'asc',
      )
    : undefined
  const rebuild = query.rebuild
    ? await read.find(['x/observer/rebuild-binding'], undefined, 1, 'asc')
    : undefined
  const [start] = await session.scan({ type: 'session/start', toSeq: head, limit: 1 })
  signal.throwIfAborted()
  const rules = (digest: string) => {
    if (!requested.has(digest)) throw new Error('observerFactsQueryNotPrefetched')
    return requested.get(digest)
  }
  const grant = (channel: string): ObserverGrant | undefined => {
    const row = latest.get(channel)
    return !revoked.has(channel) && row?.type === 'x/observer/grant' ? (row.data as ObserverGrant) : undefined
  }
  return {
    get sourcePolicyRevision() {
      return sourcePolicyRevision
    },
    committed(row: EventEnvelope) {
      sourcePolicyRevision = observerSourceRevision(sourcePolicyRevision, row)
    },
    identity,
    rules,
    grant,
    grantActor: (channel: string) => latest.get(channel)?.actor,
    boundRules: () => {
      if (!boundDigest) return undefined
      const installed = rules(boundDigest)
      if (!installed) throw new Error('projectionRulesUnavailable')
      return { digest: boundDigest, seq: installed.seq }
    },
    epoch: (channel: string) => epochs.get(channel) ?? 0,
    grants: () =>
      ['otlp', 'usage', 'trajectory'].flatMap((channel) => {
        const value = grant(channel)
        return value ? [value] : []
      }),
    markRevoked: (channel: string, epoch: number) => {
      revoked.add(channel)
      epochs.set(channel, epoch)
    },
    imported: Boolean((start?.data as { imported?: unknown } | undefined)?.imported),
    rebuild: (): Fact<ObserverRebuildBinding> | undefined => {
      if (!query.rebuild) throw new Error('observerFactsQueryNotPrefetched')
      return rebuild ? { seq: rebuild.seq, data: rebuild.data as ObserverRebuildBinding } : undefined
    },
    prepared: (batchId: string): Fact<ObserverPrepared> | undefined => {
      if (batchId !== query.batchId) throw new Error('observerFactsQueryNotPrefetched')
      return prepared ? { seq: prepared.seq, data: prepared.data as ObserverPrepared } : undefined
    },
  }
}
